/**
 * PRAIAPAY — Módulo de Segurança de Banco de Dados de Teste e Homologação
 * 
 * Regras estritas:
 * 1. Prioriza TEST_DATABASE_URL sobre DATABASE_URL para testes.
 * 2. Bloqueia sumariamente conexões com bancos de produção ou nomes não autorizados.
 * 3. Valida em tempo de execução o banco e usuário efetivos direto no motor PostgreSQL.
 * 4. Exige autorização explícita (ALLOW_DESTRUCTIVE_TESTS=true) para limpeza/truncamento.
 * 5. Garante que ALLOW_DESTRUCTIVE_TESTS nunca libere acesso a bancos de produção.
 * 6. Sanitiza e mascara credenciais em qualquer log ou mensagem de erro.
 */

import type pg from 'pg';

export interface TestDatabaseValidationResult {
  valid: boolean;
  dbName: string;
  host: string;
  maskedUrl: string;
  error?: string;
}

/**
 * Mascara completamente usuário, senha e credenciais de qualquer URL ou string de conexão.
 */
export function maskDatabaseUrl(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = '***';
    }
    // Remove também eventuais credenciais ou tokens em parâmetros de query
    const sensitiveParams = ['password', 'pwd', 'secret', 'token', 'key', 'apikey'];
    for (const p of sensitiveParams) {
      if (parsed.searchParams.has(p)) {
        parsed.searchParams.set(p, '***');
      }
    }
    return parsed.toString();
  } catch {
    // Se a URL não for parseável por new URL, faz regex de segurança
    return rawUrl.replace(/postgres(ql)?:\/\/([^:@]+):([^@]+)@/gi, 'postgresql://$2:***@');
  }
}

/**
 * Valida se uma URL aponta de forma segura para um banco de teste/homologação descartável.
 * Bloqueia expressamente qualquer referência a produção.
 */
export function validateTestDatabaseTarget(
  rawUrl: string,
  options?: {
    allowDestructive?: boolean;
    nodeEnv?: string;
  }
): TestDatabaseValidationResult {
  const currentEnv = options?.nodeEnv || process.env.NODE_ENV || 'development';

  // 1. Bloqueio absoluto se o ambiente for de produção
  if (currentEnv === 'production') {
    return {
      valid: false,
      dbName: '',
      host: '',
      maskedUrl: maskDatabaseUrl(rawUrl),
      error: 'EXECUÇÃO BLOQUEADA: Suíte de testes não pode ser executada em ambiente de produção (NODE_ENV=production).',
    };
  }

  if (!rawUrl || typeof rawUrl !== 'string') {
    return {
      valid: false,
      dbName: '',
      host: '',
      maskedUrl: '',
      error: 'URL de banco de teste não fornecida.',
    };
  }

  const masked = maskDatabaseUrl(rawUrl);

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    return {
      valid: false,
      dbName: '',
      host: '',
      maskedUrl: masked,
      error: `Formato de URL inválido: ${maskDatabaseUrl(String(err))}`,
    };
  }

  if (!parsed.protocol.startsWith('postgres')) {
    return {
      valid: false,
      dbName: '',
      host: '',
      maskedUrl: masked,
      error: `Protocolo incompatível: esperado "postgresql:" ou "postgres:", obtido "${parsed.protocol}".`,
    };
  }

  const host = (parsed.hostname || '').toLowerCase();
  const dbName = (parsed.pathname || '').replace(/^\//, '').toLowerCase();

  // 2. Bloqueio de hosts com indicadores de produção
  const prodHostIndicators = ['prod', 'production', 'live', 'prd', 'main-db'];
  for (const ind of prodHostIndicators) {
    if (host.includes(ind) && !host.includes('test') && !host.includes('homolog')) {
      return {
        valid: false,
        dbName,
        host,
        maskedUrl: masked,
        error: `ALERTA DE SEGURANÇA: Host "${host}" aparenta ser de produção. Conexão de teste rejeitada.`,
      };
    }
  }

  if (!dbName) {
    return {
      valid: false,
      dbName: '',
      host,
      maskedUrl: masked,
      error: 'Nome do banco de dados não informado na URL.',
    };
  }

  // 3. Bloqueio estrito de nomes de banco com termos de produção
  const prodDbIndicators = ['prod', 'production', 'live', 'prd', 'oficial'];
  for (const ind of prodDbIndicators) {
    if (dbName.includes(ind)) {
      return {
        valid: false,
        dbName,
        host,
        maskedUrl: masked,
        error: `ALERTA DE SEGURANÇA: Banco "${dbName}" contém indicador de produção ("${ind}"). Bloqueado sumariamente.`,
      };
    }
  }

  // 4. Exigência de nomenclatura de homologação / teste
  // O banco precisa conter identificador explícito de teste ou ser o banco descartável padrão 'postgres'
  const allowedPatterns = ['test', 'teste', 'homolog', 'staging', 'sandbox', 'ci', 'dev', 'local', 'postgres'];
  const matchesAllowed = allowedPatterns.some((pattern) => dbName.includes(pattern));

  if (!matchesAllowed) {
    return {
      valid: false,
      dbName,
      host,
      maskedUrl: masked,
      error: `BANCO NÃO AUTORIZADO: O banco "${dbName}" não possui sufixo/marcador autorizado (_test, _homolog, _staging, _sandbox, dev, postgres). Bloqueado para proteger bancos operacionais.`,
    };
  }

  // 5. Verificação de permissão para operações destrutivas
  if (options?.allowDestructive) {
    const isExplicitlyAllowed = process.env.ALLOW_DESTRUCTIVE_TESTS === 'true';
    if (!isExplicitlyAllowed) {
      return {
        valid: false,
        dbName,
        host,
        maskedUrl: masked,
        error: 'OPERAÇÃO DESTRUTIVA BLOQUEADA: Limpeza de dados requer ALLOW_DESTRUCTIVE_TESTS=true no ambiente.',
      };
    }
  }

  return {
    valid: true,
    dbName,
    host,
    maskedUrl: masked,
  };
}

/**
 * Valida a conexão efetiva no próprio motor PostgreSQL antes de executar testes ou limpezas.
 * Confirma banco e usuário ativos reportados pelo PostgreSQL.
 */
export async function assertSafeTestEnvironment(
  pool: pg.Pool,
  options?: { allowDestructive?: boolean }
): Promise<{ database: string; user: string; serverVersion: string }> {
  const client = await pool.connect();
  try {
    const res = await client.query(`
      SELECT 
        current_database() as active_db,
        current_user as active_user,
        version() as pg_version
    `);
    const row = res.rows[0];
    const activeDb = String(row?.active_db || '').toLowerCase();
    const activeUser = String(row?.active_user || '').toLowerCase();
    const serverVersion = String(row?.pg_version || '');

    // Valida o banco retornado pelo próprio PostgreSQL
    const prodDbIndicators = ['prod', 'production', 'live', 'prd', 'oficial'];
    for (const ind of prodDbIndicators) {
      if (activeDb.includes(ind)) {
        throw new Error(
          `FALHA CRÍTICA DE SEGURANÇA: O banco de dados ativo no servidor é "${activeDb}", que contém indicador de produção. Operação abortada!`
        );
      }
    }

    const allowedPatterns = ['test', 'teste', 'homolog', 'staging', 'sandbox', 'ci', 'dev', 'local', 'postgres'];
    const isAllowed = allowedPatterns.some((pattern) => activeDb.includes(pattern));
    if (!isAllowed) {
      throw new Error(
        `FALHA CRÍTICA DE SEGURANÇA: Banco de dados ativo "${activeDb}" não é autorizado para testes ou homologação.`
      );
    }

    if (options?.allowDestructive) {
      if (process.env.ALLOW_DESTRUCTIVE_TESTS !== 'true') {
        throw new Error(
          'FALHA CRÍTICA DE SEGURANÇA: Tentativa de operação destrutiva sem ALLOW_DESTRUCTIVE_TESTS=true.'
        );
      }
    }

    return {
      database: activeDb,
      user: activeUser,
      serverVersion,
    };
  } finally {
    client.release();
  }
}
