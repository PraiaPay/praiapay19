/**
 * PRAIAPAY — Executor de Migrações SQL Versionadas (PostgreSQL)
 * 
 * Responsável por:
 * 1. Criar e gerenciar a tabela `schema_migrations`.
 * 2. Identificar e ordenar arquivos de migração (`.sql`).
 * 3. Aplicar cada migração pendente dentro de uma transação atômica isolada.
 * 4. Registrar a versão concluída somente após o sucesso do commit.
 * 5. Interromper imediatamente o processo sem registrar a versão em caso de falha.
 * 6. Garantir que as migrações NÃO sejam executadas indiscriminadamente por instâncias HTTP.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const MIGRATION_LOCK_ID = 982341201;

export function resolveDefaultMigrationsDirectory(): string {
  const candidates = [
    path.resolve(__dirname, 'migrations'),
    path.resolve(__dirname, 'db/migrations'),
    path.resolve(process.cwd(), 'dist-server/db/migrations'),
    path.resolve(process.cwd(), 'src/db/migrations'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export function listAvailableMigrations(migrationsDirectory?: string): string[] {
  const dir = migrationsDirectory || resolveDefaultMigrationsDirectory();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => f.replace(/\.sql$/, ''));
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
  totalAvailable: number;
}

export async function ensureMigrationsTable(client: pg.PoolClient | pg.Pool): Promise<void> {
  const regCheck = await client.query(
    "SELECT pg_catalog.to_regclass('public.schema_migrations') AS table_reg"
  );
  if (regCheck.rows[0]?.table_reg) {
    return;
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version VARCHAR(64) PRIMARY KEY,
      applied_at BIGINT NOT NULL,
      description TEXT
    );
  `);
}

export async function getAppliedMigrations(client: pg.PoolClient | pg.Pool): Promise<string[]> {
  try {
    const res = await client.query('SELECT version FROM schema_migrations ORDER BY version ASC');
    return res.rows.map((r) => r.version);
  } catch (err: any) {
    // 42P01 (undefined_table): consulta somente leitura retorna [] se schema_migrations ainda não existir
    if (
      err?.code === '42P01' ||
      /relation\s+"?schema_migrations"?\s+does not exist/i.test(String(err?.message || ''))
    ) {
      return [];
    }
    throw err;
  }
}

export async function checkSchemaReady(pool: pg.Pool, migrationsDirectory?: string): Promise<boolean> {
  try {
    const dir = migrationsDirectory || resolveDefaultMigrationsDirectory();
    if (!fs.existsSync(dir)) return false;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    if (files.length === 0) return false;

    // Verificação estritamente somente leitura em runtime: não executa CREATE, ALTER ou qualquer DDL
    const tableCheck = await pool.query("SELECT to_regclass('schema_migrations') AS table_reg");
    if (!tableCheck.rows[0]?.table_reg) {
      return false;
    }

    const applied = await getAppliedMigrations(pool);
    return files.every((f) => applied.includes(f.replace(/\.sql$/, '')));
  } catch {
    return false;
  }
}

export async function runPendingMigrations(
  pool: pg.Pool,
  migrationsDirectory?: string
): Promise<MigrationResult> {
  const dir = migrationsDirectory || resolveDefaultMigrationsDirectory();

  if (!fs.existsSync(dir)) {
    throw new Error(`Diretório de migrações não encontrado: "${dir}".`);
  }

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  if (files.length === 0) {
    return { applied: [], skipped: [], totalAvailable: 0 };
  }

  const client = await pool.connect();
  let lockAcquired = false;
  let connectionHasError = false;
  let primaryError: any = null;

  try {
    // 1. Bloqueio consultivo em conexão dedicada da sessão para impedir concorrência entre réplicas
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    lockAcquired = true;

    // 2. Garante a tabela e reconsulta as migrações aplicadas DEPOIS de obter o lock
    await ensureMigrationsTable(client);
    const appliedVersions = await getAppliedMigrations(client);

    const result: MigrationResult = {
      applied: [],
      skipped: [],
      totalAvailable: files.length,
    };

    for (const file of files) {
      const version = file.replace(/\.sql$/, '');

      if (appliedVersions.includes(version)) {
        result.skipped.push(version);
        continue;
      }

      const filePath = path.join(dir, file);
      const sqlContent = fs.readFileSync(filePath, 'utf-8');

      try {
        await client.query('BEGIN');
        // Executa os comandos DDL contidos no arquivo de migração
        await client.query(sqlContent);

        // Registra a versão somente após execução bem-sucedida do script
        const now = Date.now();
        await client.query(
          'INSERT INTO schema_migrations (version, applied_at, description) VALUES ($1, $2, $3)',
          [version, now, `Migração ${file}`]
        );

        await client.query('COMMIT');
        result.applied.push(version);
        console.log(`[MIGRATOR] Migração "${version}" aplicada com sucesso.`);
      } catch (err: any) {
        connectionHasError = true;
        primaryError = err;

        // Tenta executar ROLLBACK sem que uma falha secundária de rede mascare o erro original
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          console.error('[MIGRATOR] Falha secundária ao executar ROLLBACK na conexão:', rollbackErr);
        }

        const sanitizedErr = String(err?.message || err).replace(/postgres(ql)?:\/\/[^@]+@/gi, 'postgresql://***:***@');
        const errorMsg = `[MIGRATOR] ERRO FATAL: Falha ao aplicar migração "${version}". A transação sofreu rollback e a versão NÃO foi registrada. Detalhes: ${sanitizedErr}`;
        console.error(errorMsg);
        throw new Error(errorMsg);
      }
    }

    return result;
  } catch (outerErr: any) {
    connectionHasError = true;
    if (!primaryError) {
      primaryError = outerErr;
    }
    throw outerErr;
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
      } catch (unlockErr) {
        console.error('[MIGRATOR] Falha ao liberar pg_advisory_unlock:', unlockErr);
        connectionHasError = true;
        if (!primaryError) {
          primaryError = unlockErr;
        }
      }
    }

    // Se houve qualquer erro na conexão (DDL, ROLLBACK, lock ou unlock), descarta a conexão do pool (passando o erro ou true)
    // Se a execução foi 100% íntegra, devolve a conexão saudável para reutilização
    if (connectionHasError) {
      client.release(primaryError || true);
    } else {
      client.release();
    }
  }
}
