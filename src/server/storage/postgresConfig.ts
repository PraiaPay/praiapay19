/**
 * PRAIAPAY — Resolução Segura de Configuração PostgreSQL
 *
 * Suporta de forma unificada:
 * 1. Cloud SQL Auth Proxy / Cloud Run Unix Socket via `INSTANCE_CONNECTION_NAME`
 *    (ex.: `/cloudsql/projeto:regiao:instancia`) + `DB_USER`, `DB_PASSWORD`/`DB_PASS`, `DB_NAME`.
 * 2. Conexão TCP direta via `DB_HOST` (+ `DB_PORT`, `DB_USER`, `DB_PASSWORD`/`DB_PASS`, `DB_NAME`)
 *    com suporte configurável a TLS/SSL (`DB_SSL`, `PGSSLMODE`, `DB_SSL_CA`, `DB_SSL_CA_FILE`, `DB_SSL_REJECT_UNAUTHORIZED`).
 * 3. `DATABASE_URL` padrão PostgreSQL (com `sslmode` ou `?host=/cloudsql/...`).
 * 4. Cloud SQL gerenciado do Google AI Studio via `SQL_HOST`, `SQL_DB_NAME`, `SQL_USER`, `SQL_PASSWORD`.
 *
 * Nunca expõe senhas em logs ou mensagens de erro.
 * Credenciais administrativas (`SQL_ADMIN_USER`, `SQL_ADMIN_PASSWORD`) não são
 * carregadas na configuração padrão de runtime, ficando restritas às migrações.
 */

import fs from 'node:fs';
import type pg from 'pg';
import type tls from 'node:tls';

export type PostgresConfigSource =
  | 'pool_config'
  | 'connection_string'
  | 'instance_connection_name'
  | 'db_host'
  | 'sql_host'
  | 'local_fallback';

export interface PostgresConfigResolution {
  mode: 'connection_string' | 'cloud_sql_socket' | 'tcp_host' | 'local_fallback';
  source?: PostgresConfigSource;
  poolConfig: pg.PoolConfig;
  isUnixSocket: boolean;
  sslEnabled: boolean;
  hostDescription: string;
}

function cleanEnvValue(val: string | undefined): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const normalized = host.trim().toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function isUnixSocketHost(host: string | undefined): boolean {
  if (!host) return false;
  return host.trim().startsWith('/');
}

function resolveSslOptions(params: {
  host?: string;
  urlSslMode?: string | null;
  env: NodeJS.ProcessEnv;
}): boolean | tls.ConnectionOptions {
  const { host, urlSslMode, env } = params;
  const rawMode = (urlSslMode || cleanEnvValue(env.PGSSLMODE) || '').toLowerCase();
  const dbSslFlag = cleanEnvValue(env.DB_SSL)?.toLowerCase();
  const unixSocket = isUnixSocketHost(host);
  const loopback = isLoopbackHost(host);

  // Desativa explicitamente SSL se solicitado ou em Unix socket do Cloud SQL Auth Proxy (túnel já criptografado)
  if (rawMode === 'disable' || dbSslFlag === 'false') {
    return false;
  }

  if (unixSocket && dbSslFlag !== 'true' && rawMode !== 'require' && rawMode !== 'verify-ca' && rawMode !== 'verify-full') {
    return false;
  }

  const explicitlyRequested =
    dbSslFlag === 'true' ||
    rawMode === 'require' ||
    rawMode === 'verify-ca' ||
    rawMode === 'verify-full' ||
    rawMode === 'prefer' ||
    rawMode === 'no-verify';

  // Localhost sem exigência explícita de SSL não força TLS
  if (loopback && !explicitlyRequested) {
    return false;
  }

  // Em produção TCP remoto (não-loopback e não-socket), ativa SSL por padrão se não desabilitado
  const isProductionRemoteTcp =
    env.NODE_ENV === 'production' && !unixSocket && !loopback && Boolean(host);

  if (!explicitlyRequested && !isProductionRemoteTcp) {
    return false;
  }

  const sslOpts: tls.ConnectionOptions = {};

  const inlineCa = cleanEnvValue(env.DB_SSL_CA);
  const caFilePath = cleanEnvValue(env.DB_SSL_CA_FILE);
  if (inlineCa) {
    sslOpts.ca = inlineCa.replace(/\\n/g, '\n');
  } else if (caFilePath && fs.existsSync(caFilePath)) {
    sslOpts.ca = fs.readFileSync(caFilePath, 'utf-8');
  }

  const rejectEnv = cleanEnvValue(env.DB_SSL_REJECT_UNAUTHORIZED)?.toLowerCase();
  if (rejectEnv === 'false' || rawMode === 'no-verify') {
    sslOpts.rejectUnauthorized = false;
  } else if (rejectEnv === 'true' || rawMode === 'verify-ca' || rawMode === 'verify-full' || sslOpts.ca) {
    sslOpts.rejectUnauthorized = true;
  } else {
    // Segurança por padrão quando TLS é ativado
    sslOpts.rejectUnauthorized = true;
  }

  return sslOpts;
}

export function hasPostgresEnvConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    cleanEnvValue(env.DATABASE_URL) ||
    cleanEnvValue(env.DB_HOST) ||
    cleanEnvValue(env.INSTANCE_CONNECTION_NAME) ||
    cleanEnvValue(env.SQL_HOST)
  );
}

export function inspectPostgresPoolConfig(
  input?: string | pg.PoolConfig,
  env: NodeJS.ProcessEnv = process.env,
  defaults: { max?: number; idleTimeoutMillis?: number; connectionTimeoutMillis?: number } = {}
): PostgresConfigResolution {
  const resolveConnectionTimeout = (isSocket: boolean): number =>
    defaults.connectionTimeoutMillis ?? (isSocket ? 15000 : 5000);

  const baseDefaults: pg.PoolConfig = {
    max: defaults.max ?? 10,
    idleTimeoutMillis: defaults.idleTimeoutMillis ?? 30000,
    connectionTimeoutMillis: resolveConnectionTimeout(false),
  };

  // 1. Configuração direta como objeto PoolConfig
  if (input && typeof input === 'object') {
    const isSocket = isUnixSocketHost(input.host);
    const merged: pg.PoolConfig = {
      ...baseDefaults,
      connectionTimeoutMillis: resolveConnectionTimeout(isSocket),
      ...input,
    };
    const host = merged.host;
    const hasSsl = Boolean(merged.ssl);
    return {
      mode: isSocket ? 'cloud_sql_socket' : 'tcp_host',
      source: 'pool_config',
      poolConfig: merged,
      isUnixSocket: isSocket,
      sslEnabled: hasSsl,
      hostDescription: host || 'custom-pool-config',
    };
  }

  // 2. String de conexão explícita ou env DATABASE_URL
  const explicitConnStr = typeof input === 'string' ? cleanEnvValue(input) : undefined;
  const envConnStr = cleanEnvValue(env.DATABASE_URL);
  const connStr = explicitConnStr || envConnStr;

  // Se foi passada uma connectionString explícita OU existe DATABASE_URL (sem socket explícito sobrepondo)
  if (connStr) {
    let parsedHost: string | undefined;
    let parsedPort: number | undefined;
    let parsedUser: string | undefined;
    let parsedPassword: string | undefined;
    let parsedDatabase: string | undefined;
    let urlSslMode: string | null = null;
    let queryHost: string | null = null;

    try {
      // Suporta URI oficial libpq/Cloud SQL com host vazio: postgresql://user:pass@/db?host=/cloudsql/...
      const hasEmptyHostBeforeSlash = /^[a-z0-9+.-]+:\/\/(?:[^@/?#]*@)?\//i.test(connStr);
      const parseTarget = hasEmptyHostBeforeSlash
        ? connStr.replace(/^([a-z0-9+.-]+:\/\/(?:[^@/?#]*@)?)\//i, '$1placeholder.local/')
        : connStr;
      const url = new URL(parseTarget);
      queryHost = url.searchParams.get('host');
      urlSslMode = url.searchParams.get('sslmode');
      parsedHost =
        queryHost ||
        (!hasEmptyHostBeforeSlash && url.hostname ? decodeURIComponent(url.hostname) : undefined);
      parsedPort = url.port ? Number(url.port) : 5432;
      parsedUser = url.username ? decodeURIComponent(url.username) : undefined;
      parsedPassword = url.password ? decodeURIComponent(url.password) : undefined;
      const dbPath = url.pathname.replace(/^\/+/, '');
      parsedDatabase = dbPath ? decodeURIComponent(dbPath) : undefined;

      // Remove sslmode da URL apenas para evitar conflito com nosso objeto ssl explícito
      if (url.searchParams.has('sslmode')) {
        url.searchParams.delete('sslmode');
      }

      const ssl = resolveSslOptions({
        host: parsedHost,
        urlSslMode,
        env,
      });

      const isSocket = isUnixSocketHost(parsedHost);

      if (queryHost) {
        const cfg: pg.PoolConfig = {
          ...baseDefaults,
          connectionTimeoutMillis: resolveConnectionTimeout(isSocket),
          host: queryHost,
          port: parsedPort,
          user: parsedUser,
          password: parsedPassword,
          database: parsedDatabase,
          ssl,
        };
        return {
          mode: isSocket ? 'cloud_sql_socket' : 'connection_string',
          source: 'connection_string',
          poolConfig: cfg,
          isUnixSocket: isSocket,
          sslEnabled: Boolean(ssl),
          hostDescription: queryHost,
        };
      }

      const cfg: pg.PoolConfig = {
        ...baseDefaults,
        connectionString: url.toString(),
        ssl,
      };
      return {
        mode: 'connection_string',
        source: 'connection_string',
        poolConfig: cfg,
        isUnixSocket: isSocket,
        sslEnabled: Boolean(ssl),
        hostDescription: `${parsedHost || 'localhost'}:${parsedPort || 5432}`,
      };
    } catch {
      const ssl = resolveSslOptions({ env });
      return {
        mode: 'connection_string',
        source: 'connection_string',
        poolConfig: {
          ...baseDefaults,
          connectionString: connStr,
          ssl,
        },
        isUnixSocket: false,
        sslEnabled: Boolean(ssl),
        hostDescription: 'connection-string',
      };
    }
  }

  // 3. Cloud SQL Unix Socket via INSTANCE_CONNECTION_NAME (ex.: Cloud Run + Cloud SQL Proxy)
  const instanceConnName = cleanEnvValue(env.INSTANCE_CONNECTION_NAME);
  if (instanceConnName) {
    const socketDir = (cleanEnvValue(env.CLOUD_SQL_SOCKET_DIR) || '/cloudsql').replace(/\/+$/, '');
    const socketHost = instanceConnName.startsWith('/')
      ? instanceConnName
      : `${socketDir}/${instanceConnName}`;
    const port = Number(cleanEnvValue(env.DB_PORT) || 5432);
    const user = cleanEnvValue(env.DB_USER) || 'postgres';
    const password = env.DB_PASSWORD ?? env.DB_PASS ?? '';
    const database = cleanEnvValue(env.DB_NAME) || 'praiapay';
    const ssl = resolveSslOptions({ host: socketHost, env });

    return {
      mode: 'cloud_sql_socket',
      source: 'instance_connection_name',
      poolConfig: {
        ...baseDefaults,
        connectionTimeoutMillis: resolveConnectionTimeout(true),
        host: socketHost,
        port,
        user,
        password,
        database,
        ssl,
      },
      isUnixSocket: true,
      sslEnabled: Boolean(ssl),
      hostDescription: socketHost,
    };
  }

  // 4. Conexão TCP direta via variáveis discretas DB_HOST / DB_USER / DB_PASSWORD / DB_NAME
  const dbHost = cleanEnvValue(env.DB_HOST);
  if (dbHost) {
    const port = Number(cleanEnvValue(env.DB_PORT) || 5432);
    const user = cleanEnvValue(env.DB_USER) || 'postgres';
    const password = env.DB_PASSWORD ?? env.DB_PASS ?? '';
    const database = cleanEnvValue(env.DB_NAME) || 'praiapay';
    const ssl = resolveSslOptions({ host: dbHost, env });
    const isSocket = isUnixSocketHost(dbHost);

    return {
      mode: isSocket ? 'cloud_sql_socket' : 'tcp_host',
      source: 'db_host',
      poolConfig: {
        ...baseDefaults,
        connectionTimeoutMillis: resolveConnectionTimeout(isSocket),
        host: dbHost,
        port,
        user,
        password,
        database,
        ssl,
      },
      isUnixSocket: isSocket,
      sslEnabled: Boolean(ssl),
      hostDescription: isSocket ? dbHost : `${dbHost}:${port}`,
    };
  }

  // 5. Cloud SQL gerenciado pelo Google AI Studio via SQL_HOST / SQL_DB_NAME / SQL_USER / SQL_PASSWORD
  //    (não utiliza SQL_ADMIN_USER / SQL_ADMIN_PASSWORD no runtime da aplicação)
  const sqlHost = cleanEnvValue(env.SQL_HOST);
  if (sqlHost) {
    const port = Number(cleanEnvValue(env.DB_PORT) || 5432);
    const user = cleanEnvValue(env.SQL_USER) || 'postgres';
    const password = env.SQL_PASSWORD ?? '';
    const database = cleanEnvValue(env.SQL_DB_NAME) || 'postgres';
    const ssl = resolveSslOptions({ host: sqlHost, env });
    const isSocket = isUnixSocketHost(sqlHost);

    return {
      mode: isSocket ? 'cloud_sql_socket' : 'tcp_host',
      source: 'sql_host',
      poolConfig: {
        ...baseDefaults,
        connectionTimeoutMillis: resolveConnectionTimeout(isSocket),
        host: sqlHost,
        port,
        user,
        password,
        database,
        ssl,
      },
      isUnixSocket: isSocket,
      sslEnabled: Boolean(ssl),
      hostDescription: isSocket ? sqlHost : `${sqlHost}:${port}`,
    };
  }

  // 6. Fallback de desenvolvimento local (proibido em produção pelas factories e construtores)
  return {
    mode: 'local_fallback',
    source: 'local_fallback',
    poolConfig: {
      ...baseDefaults,
      connectionString: 'postgresql://localhost:5432/praiapay_test',
      ssl: false,
    },
    isUnixSocket: false,
    sslEnabled: false,
    hostDescription: 'localhost:5432',
  };
}

export function resolvePostgresPoolConfig(
  input?: string | pg.PoolConfig,
  env: NodeJS.ProcessEnv = process.env,
  defaults?: { max?: number; idleTimeoutMillis?: number; connectionTimeoutMillis?: number }
): pg.PoolConfig {
  return inspectPostgresPoolConfig(input, env, defaults).poolConfig;
}
