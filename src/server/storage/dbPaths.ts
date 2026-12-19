/**
 * PRAIAPAY — Resolução Canônica de Caminhos SQLite
 *
 * Garante que o banco oficial seja sempre ancorado à raiz real do projeto
 * (via import.meta.url), impedindo que diferenças em process.cwd() criem
 * bancos alternativos silenciosamente em outros diretórios.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Raiz do projeto (/app/applet) independente do diretório de execução (process.cwd) ou bundle dist-server/
function resolveProjectRoot(): string {
  const candidates = [
    path.resolve(__dirname, '../../..'), // src/server/storage/dbPaths.ts
    path.resolve(__dirname, '..'), // dist-server/server.js
    path.resolve(__dirname, '../..'), // dist-server/db/...
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
  }
  return path.resolve(__dirname, '../../..');
}

export const PRAIAPAY_PROJECT_ROOT = resolveProjectRoot();

export const OFFICIAL_OPERATIONS_DB_PATH = path.resolve(
  PRAIAPAY_PROJECT_ROOT,
  '.data/praiapay_operations.sqlite'
);

export const OFFICIAL_VERIFICATION_DB_PATH = path.resolve(
  PRAIAPAY_PROJECT_ROOT,
  '.data/praiapay_verification.sqlite'
);

export type SqlitePathSource = 'custom' | 'env' | 'official';

export interface ResolvedSqlitePath {
  dbPath: string;
  source: SqlitePathSource;
}

export function resolveSqliteDbPath(params: {
  customPath?: string;
  envVarName: 'OPERATIONS_DB_PATH' | 'VERIFICATION_DB_PATH';
  defaultPath: string;
}): ResolvedSqlitePath {
  const custom = params.customPath?.trim();
  if (custom) {
    if (custom === ':memory:') {
      return { dbPath: ':memory:', source: 'custom' };
    }
    const resolved = path.isAbsolute(custom)
      ? path.normalize(custom)
      : path.resolve(PRAIAPAY_PROJECT_ROOT, custom);
    return { dbPath: resolved, source: 'custom' };
  }

  const fromEnv = process.env[params.envVarName]?.trim();
  if (fromEnv) {
    if (fromEnv === ':memory:') {
      return { dbPath: ':memory:', source: 'env' };
    }
    const resolved = path.isAbsolute(fromEnv)
      ? path.normalize(fromEnv)
      : path.resolve(PRAIAPAY_PROJECT_ROOT, fromEnv);
    return { dbPath: resolved, source: 'env' };
  }

  return { dbPath: params.defaultPath, source: 'official' };
}

/**
 * Detecta se o processo atual está executando uma suíte ou script de teste.
 * Não depende apenas de NODE_ENV=test, cobrindo também execuções diretas via `npx tsx tests/...`.
 */
export function isTestExecutionContext(): boolean {
  if (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    process.env.JEST_WORKER_ID !== undefined ||
    process.env.PRAIAPAY_TEST_MODE === 'true'
  ) {
    return true;
  }

  return process.argv.some((arg) =>
    /(^|[\\/])tests[\\/]|(\.test\.|\.spec\.)(ts|tsx|js|mjs|cjs)$/i.test(String(arg || ''))
  );
}

/**
 * Proteção obrigatória contra contaminação do banco oficial durante testes.
 * Interrompe imediatamente a execução antes de abrir qualquer conexão SQLite
 * caso o caminho resolvido em contexto de teste aponte para o banco oficial.
 */
export function assertTestDbIsolation(params: {
  resolvedPath: string;
  officialPath: string;
  envVarName: 'OPERATIONS_DB_PATH' | 'VERIFICATION_DB_PATH';
}): void {
  if (params.resolvedPath === ':memory:') {
    return;
  }

  if (!isTestExecutionContext()) {
    return;
  }

  const normalizedResolved = path.resolve(params.resolvedPath);
  const normalizedTarget = path.resolve(params.officialPath);
  const normalizedOfficialOps = path.resolve(OFFICIAL_OPERATIONS_DB_PATH);
  const normalizedOfficialVerif = path.resolve(OFFICIAL_VERIFICATION_DB_PATH);

  if (
    normalizedResolved === normalizedTarget ||
    normalizedResolved === normalizedOfficialOps ||
    normalizedResolved === normalizedOfficialVerif
  ) {
    throw new Error(
      `[TEST_DB_ISOLATION_ERROR] Execução de teste bloqueada: o caminho resolvido (${normalizedResolved}) ` +
        `aponta para o banco oficial do PraiaPay (${params.envVarName}). ` +
        `Todos os testes devem utilizar obrigatoriamente um banco SQLite temporário e isolado.`
    );
  }
}

/**
 * Valida o caminho SQLite antes da inicialização do servidor HTTP,
 * evitando a criação silenciosa de um banco alternativo quando um caminho
 * incorreto for configurado via variável de ambiente.
 */
export function validateSqlitePathForServerStartup(params: {
  resolved: ResolvedSqlitePath;
  officialPath: string;
  envVarName: 'OPERATIONS_DB_PATH' | 'VERIFICATION_DB_PATH';
}): void {
  const { dbPath, source } = params.resolved;

  if (dbPath === ':memory:') {
    return;
  }

  if (fs.existsSync(dbPath)) {
    const stat = fs.statSync(dbPath);
    if (stat.isDirectory()) {
      throw new Error(
        `Caminho configurado (${params.envVarName}) aponta para um diretório em vez de um arquivo SQLite: "${dbPath}".`
      );
    }
    try {
      fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
    } catch {
      throw new Error(
        `Sem permissão de leitura/escrita no banco SQLite configurado: "${dbPath}".`
      );
    }
    return;
  }

  const parentDir = path.dirname(dbPath);

  // Se o operador configurou explicitamente um caminho alternativo via variável de ambiente
  // e esse caminho não existe (nem diretório ou arquivo), interrompe em vez de criar silenciosamente.
  if (source === 'env' && dbPath !== params.officialPath && process.env.ALLOW_NEW_SQLITE_DB !== 'true') {
    if (!fs.existsSync(parentDir)) {
      throw new Error(
        `Caminho configurado em ${params.envVarName} possui diretório inexistente: "${dbPath}". ` +
          `Inicialização interrompida para evitar criação silenciosa de banco alternativo.`
      );
    }
    throw new Error(
      `Banco configurado em ${params.envVarName} não encontrado em "${dbPath}" (banco oficial esperado: "${params.officialPath}"). ` +
        `Inicialização interrompida para evitar criação silenciosa de banco alternativo.`
    );
  }

  // Mesmo no caminho oficial, se SQLITE_REQUIRE_EXISTING=true estiver ativo, não cria banco vazio.
  if (process.env.SQLITE_REQUIRE_EXISTING === 'true') {
    throw new Error(
      `Banco SQLite obrigatório não encontrado em "${dbPath}" (SQLITE_REQUIRE_EXISTING=true).`
    );
  }

  // Se o diretório pai existe, verifica permissão de escrita
  if (fs.existsSync(parentDir)) {
    try {
      fs.accessSync(parentDir, fs.constants.R_OK | fs.constants.W_OK);
    } catch {
      throw new Error(
        `Sem permissão de escrita no diretório do banco SQLite: "${parentDir}".`
      );
    }
  }
}
