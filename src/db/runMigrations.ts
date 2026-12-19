/**
 * PRAIAPAY — Script de Execução de Migrações (CLI)
 * 
 * Uso:
 *   npx tsx src/db/runMigrations.ts
 *   npm run migrate:up
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
const { Pool } = pg;
import {
  getAppliedMigrations,
  listAvailableMigrations,
  resolveDefaultMigrationsDirectory,
  runPendingMigrations,
} from './migrator.js';
import {
  hasPostgresEnvConfig,
  inspectPostgresPoolConfig,
  type PostgresConfigResolution,
} from '../server/storage/postgresConfig.js';
import { maskDatabaseUrl } from '../server/utils/testDatabaseSafety.js';

export interface MigrationPoolResolution extends PostgresConfigResolution {
  credentialScope: 'migration_admin' | 'standard';
}

/**
 * Resolve a configuração de pool exclusiva para execução de migrações DDL.
 * Quando a origem ativa for `SQL_HOST` (Cloud SQL gerenciado), aplica
 * `SQL_ADMIN_USER` e `SQL_ADMIN_PASSWORD` somente neste contexto de migração.
 */
export function resolveMigrationPoolConfig(
  env: NodeJS.ProcessEnv = process.env
): MigrationPoolResolution {
  const resolved = inspectPostgresPoolConfig(undefined, env);

  if (resolved.source !== 'sql_host') {
    return {
      ...resolved,
      credentialScope: 'standard',
    };
  }

  const adminUser = env.SQL_ADMIN_USER?.trim() || undefined;
  const rawAdminPass = env.SQL_ADMIN_PASSWORD;
  const hasAdminPass = typeof rawAdminPass === 'string' && rawAdminPass.length > 0;

  if (adminUser && !hasAdminPass) {
    throw new Error(
      'Configuração de migração incompleta: SQL_ADMIN_USER definida sem SQL_ADMIN_PASSWORD.'
    );
  }
  if (!adminUser && hasAdminPass) {
    throw new Error(
      'Configuração de migração incompleta: SQL_ADMIN_PASSWORD definida sem SQL_ADMIN_USER.'
    );
  }

  if (adminUser && hasAdminPass) {
    return {
      ...resolved,
      poolConfig: {
        ...resolved.poolConfig,
        user: adminUser,
        password: rawAdminPass,
      },
      credentialScope: 'migration_admin',
    };
  }

  return {
    ...resolved,
    credentialScope: 'standard',
  };
}

export async function main() {
  const args = new Set(process.argv.slice(2));
  const isDryRun = args.has('--dry-run');
  const isStatusOnly = args.has('--status');
  const migrationsDir = resolveDefaultMigrationsDirectory();
  const available = listAvailableMigrations(migrationsDir);

  if (isDryRun) {
    console.log(`[MIGRATOR CLI] Modo --dry-run: nenhuma conexão aberta e nenhuma alteração aplicada.`);
    console.log(`[MIGRATOR CLI] Diretório de migrações: ${migrationsDir}`);
    console.log(`[MIGRATOR CLI] Migrações disponíveis (${available.length}): ${available.join(', ')}`);
    return;
  }

  if (!hasPostgresEnvConfig() && process.env.NODE_ENV === 'production') {
    console.error(
      'ERRO FATAL: Configuração PostgreSQL (DATABASE_URL, INSTANCE_CONNECTION_NAME, DB_HOST ou SQL_HOST) é obrigatória para executar migrações em produção.'
    );
    process.exit(1);
  }

  let resolved: MigrationPoolResolution;
  try {
    resolved = resolveMigrationPoolConfig();
  } catch (err: any) {
    console.error(
      '[MIGRATOR CLI] Erro na configuração das credenciais de migração:',
      maskDatabaseUrl(String(err?.message || err))
    );
    process.exit(1);
  }

  const pool = new Pool(resolved.poolConfig);
  const scopeLabel = resolved.credentialScope === 'migration_admin' ? 'admin' : 'standard';

  try {
    if (isStatusOnly) {
      console.log(
        `[MIGRATOR CLI] Consultando status (${resolved.mode}, ssl=${resolved.sslEnabled ? 'on' : 'off'}, cred=${scopeLabel})...`
      );
      const applied = await getAppliedMigrations(pool);
      const pending = available.filter((v) => !applied.includes(v));
      console.log(
        `[MIGRATOR CLI] Status: ${applied.length} aplicadas, ${pending.length} pendentes (total ${available.length}).`
      );
      return;
    }

    console.log(
      `[MIGRATOR CLI] Conectando (${resolved.mode}, ssl=${resolved.sslEnabled ? 'on' : 'off'}, cred=${scopeLabel}) e verificando migrações pendentes...`
    );
    const result = await runPendingMigrations(pool, migrationsDir);
    console.log(
      `[MIGRATOR CLI] Concluído: ${result.applied.length} migrações aplicadas, ${result.skipped.length} já aplicadas anteriormente.`
    );
  } catch (err: any) {
    console.error(
      '[MIGRATOR CLI] Falha na execução das migrações:',
      maskDatabaseUrl(String(err?.message || err))
    );
    process.exit(1);
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main();
}

