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
import {
  CLOUD_SQL_IAM_SCOPE,
  CloudSqlIamTokenProvider,
  assertNoStaticServiceAccountKey,
  createGoogleAdcTokenFetcher,
  isMigrationIamAuthRequested,
  isPostgresAuthError,
  normalizeAndValidateIamDbUser,
  redactSensitiveMigrationOutput,
  resolveCloudSqlProxyEndpoint,
  resolveIamAuthTransportMode,
  type IamAuthTransportMode,
  type IamTokenFetcher,
} from './cloudSqlIamAuth.js';

export type MigrationAuthMethod = 'cloud_sql_iam_token' | 'cloud_sql_iam_proxy_auto' | 'password';

export interface MigrationPoolResolution extends PostgresConfigResolution {
  credentialScope: 'migration_iam' | 'migration_admin' | 'standard';
  authMethod: MigrationAuthMethod;
  iamAuth?: {
    user: string;
    transportMode: IamAuthTransportMode;
    tokenProvider?: CloudSqlIamTokenProvider;
  };
}

export interface ResolveMigrationPoolOptions {
  iamTokenFetcher?: IamTokenFetcher;
  now?: () => number;
}

/**
 * Resolve a configuração de pool exclusiva para execução de migrações DDL.
 *
 * Modos suportados (nesta ordem):
 * 1. IAM do Cloud SQL Auth Proxy (`MIGRATION_DB_IAM_AUTH=true`):
 *    - Exclusivo do CLI de migrações (nunca afeta o runtime HTTP).
 *    - Sem senha estática, sem chave JSON de service account e sem token persistido.
 *    - Usa Application Default Credentials (ADC) com renovação em memória (`token`, padrão)
 *      ou delegação ao Proxy v2 com `--auto-iam-authn` (`proxy_auto`).
 * 2. Cloud SQL gerenciado (`SQL_HOST` + `SQL_ADMIN_USER`/`SQL_ADMIN_PASSWORD`).
 * 3. Configuração convencional de produção (`DATABASE_URL`, `INSTANCE_CONNECTION_NAME` ou
 *    `DB_HOST` com `DB_USER` e `DB_PASSWORD`).
 */
export function resolveMigrationPoolConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveMigrationPoolOptions = {}
): MigrationPoolResolution {
  if (isMigrationIamAuthRequested(env)) {
    assertNoStaticServiceAccountKey(env);
    const iamUser = normalizeAndValidateIamDbUser(env.MIGRATION_DB_USER);
    const endpoint = resolveCloudSqlProxyEndpoint(env);
    const transportMode = resolveIamAuthTransportMode(env);

    const tokenProvider =
      transportMode === 'token'
        ? new CloudSqlIamTokenProvider({
            fetcher: options.iamTokenFetcher ?? createGoogleAdcTokenFetcher(),
            now: options.now,
            scopes: [CLOUD_SQL_IAM_SCOPE],
          })
        : undefined;

    return {
      mode: endpoint.mode,
      source: endpoint.source,
      isUnixSocket: endpoint.isUnixSocket,
      // Túnel do Cloud SQL Auth Proxy (socket Unix ou TCP loopback) já é cifrado ponta a ponta
      sslEnabled: false,
      hostDescription: endpoint.hostDescription,
      credentialScope: 'migration_iam',
      authMethod: transportMode === 'token' ? 'cloud_sql_iam_token' : 'cloud_sql_iam_proxy_auto',
      iamAuth: {
        user: iamUser,
        transportMode,
        tokenProvider,
      },
      poolConfig: {
        max: 2,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: endpoint.isUnixSocket ? 15000 : 10000,
        host: endpoint.host,
        port: endpoint.port,
        database: endpoint.database,
        user: iamUser,
        // Nunca reutiliza DB_PASSWORD, DB_PASS, SQL_PASSWORD, SQL_ADMIN_PASSWORD ou DATABASE_URL
        password: tokenProvider ? () => tokenProvider.getToken() : '',
        ssl: false,
      },
    };
  }

  const resolved = inspectPostgresPoolConfig(undefined, env);

  if (resolved.source !== 'sql_host') {
    return {
      ...resolved,
      credentialScope: 'standard',
      authMethod: 'password',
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
      authMethod: 'password',
    };
  }

  return {
    ...resolved,
    credentialScope: 'standard',
    authMethod: 'password',
  };
}

/**
 * Executa uma operação de migração com invalidação automática e no máximo 1 nova tentativa
 * caso o token IAM em memória expire ou seja rejeitado (28P01/28000).
 * Erros de DDL, conexão ou bloqueio `praiapay_app` NÃO sofrem retry.
 */
export async function runWithIamTokenRetry<T>(
  resolution: MigrationPoolResolution,
  operation: (pool: pg.Pool) => Promise<T>,
  createPool: (config: pg.PoolConfig) => pg.Pool = (cfg) => new Pool(cfg)
): Promise<T> {
  const canRetryIam =
    resolution.credentialScope === 'migration_iam' &&
    resolution.authMethod === 'cloud_sql_iam_token' &&
    Boolean(resolution.iamAuth?.tokenProvider);

  const maxAttempts = canRetryIam ? 2 : 1;
  let lastError: unknown;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const pool = createPool(resolution.poolConfig);
      try {
        return await operation(pool);
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts && canRetryIam && isPostgresAuthError(err)) {
          resolution.iamAuth?.tokenProvider?.invalidate();
          console.warn(
            '[MIGRATOR CLI] Token IAM rejeitado ou expirado; renovando via ADC e realizando nova tentativa única...'
          );
          continue;
        }
        throw err;
      } finally {
        await pool.end().catch(() => {});
      }
    }
    throw lastError;
  } finally {
    resolution.iamAuth?.tokenProvider?.invalidate();
  }
}

export async function main() {
  const args = new Set(process.argv.slice(2));
  const isDryRun = args.has('--dry-run');
  const isStatusOnly = args.has('--status');
  const migrationsDir = resolveDefaultMigrationsDirectory();
  const available = listAvailableMigrations(migrationsDir);

  if (isDryRun) {
    let dryRunAuthSummary = 'password';
    try {
      if (isMigrationIamAuthRequested()) {
        const transportMode = resolveIamAuthTransportMode();
        dryRunAuthSummary = transportMode === 'token' ? 'iam_token' : 'iam_proxy_auto';
      }
    } catch (err: any) {
      console.error(
        '[MIGRATOR CLI] Erro na configuração IAM (--dry-run):',
        redactSensitiveMigrationOutput(String(err?.message || err))
      );
      process.exit(1);
    }
    console.log(`[MIGRATOR CLI] Modo --dry-run: nenhuma conexão aberta e nenhuma alteração aplicada.`);
    console.log(`[MIGRATOR CLI] Autenticação configurada: ${dryRunAuthSummary}`);
    console.log(`[MIGRATOR CLI] Diretório de migrações: ${migrationsDir}`);
    console.log(`[MIGRATOR CLI] Migrações disponíveis (${available.length}): ${available.join(', ')}`);
    return;
  }

  let iamRequested = false;
  try {
    iamRequested = isMigrationIamAuthRequested();
  } catch (err: any) {
    console.error(
      '[MIGRATOR CLI] Erro na configuração das credenciais de migração:',
      redactSensitiveMigrationOutput(String(err?.message || err))
    );
    process.exit(1);
  }

  if (!iamRequested && !hasPostgresEnvConfig() && process.env.NODE_ENV === 'production') {
    console.error(
      'ERRO FATAL: Configuração PostgreSQL (DATABASE_URL, INSTANCE_CONNECTION_NAME, DB_HOST, SQL_HOST ou MIGRATION_DB_IAM_AUTH=true) é obrigatória para executar migrações em produção.'
    );
    process.exit(1);
  }

  let resolved: MigrationPoolResolution;
  try {
    resolved = resolveMigrationPoolConfig();
  } catch (err: any) {
    console.error(
      '[MIGRATOR CLI] Erro na configuração das credenciais de migração:',
      redactSensitiveMigrationOutput(String(err?.message || err))
    );
    process.exit(1);
  }

  const scopeLabel =
    resolved.credentialScope === 'migration_iam'
      ? 'iam'
      : resolved.credentialScope === 'migration_admin'
        ? 'admin'
        : 'standard';
  const authLabel =
    resolved.authMethod === 'cloud_sql_iam_token'
      ? 'iam_token'
      : resolved.authMethod === 'cloud_sql_iam_proxy_auto'
        ? 'iam_proxy_auto'
        : 'password';
  const iamIdentitySuffix = resolved.iamAuth ? `, iamUser=${resolved.iamAuth.user}` : '';

  try {
    if (isStatusOnly) {
      console.log(
        `[MIGRATOR CLI] Consultando status (${resolved.mode}, ssl=${resolved.sslEnabled ? 'on' : 'off'}, cred=${scopeLabel}, auth=${authLabel}${iamIdentitySuffix})...`
      );
      const applied = await runWithIamTokenRetry(resolved, (pool) => getAppliedMigrations(pool));
      const pending = available.filter((v) => !applied.includes(v));
      console.log(
        `[MIGRATOR CLI] Status: ${applied.length} aplicadas, ${pending.length} pendentes (total ${available.length}).`
      );
      return;
    }

    console.log(
      `[MIGRATOR CLI] Conectando (${resolved.mode}, ssl=${resolved.sslEnabled ? 'on' : 'off'}, cred=${scopeLabel}, auth=${authLabel}${iamIdentitySuffix}) e verificando migrações pendentes...`
    );
    const result = await runWithIamTokenRetry(resolved, (pool) =>
      runPendingMigrations(pool, migrationsDir)
    );
    console.log(
      `[MIGRATOR CLI] Concluído: ${result.applied.length} migrações aplicadas, ${result.skipped.length} já aplicadas anteriormente.`
    );
  } catch (err: any) {
    console.error(
      '[MIGRATOR CLI] Falha na execução das migrações:',
      redactSensitiveMigrationOutput(String(err?.message || err))
    );
    process.exit(1);
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main();
}

