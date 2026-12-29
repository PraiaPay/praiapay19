/**
 * PRAIAPAY — Autenticação IAM do Google Cloud SQL PostgreSQL (Exclusivo do CLI de Migrações)
 *
 * Responsável exclusivamente por:
 * 1. Validar configuração IAM do Cloud SQL Auth Proxy para execuções de migração.
 * 2. Normalizar e validar o usuário PostgreSQL IAM (sem aceitar `praiapay_app` ou `postgres`).
 * 3. Bloquear uso de chave JSON de service account ou tokens estáticos persistidos.
 * 4. Obter e renovar com segurança tokens OAuth2 efêmeros via Application Default Credentials (ADC)
 *    com escopo mínimo `https://www.googleapis.com/auth/sqlservice.login`.
 * 5. Sanitizar tokens e credenciais em qualquer mensagem de erro ou log.
 *
 * IMPORTANTE:
 * - Este módulo NÃO é importado pelo servidor HTTP nem por `postgresConfig.ts`.
 * - A autenticação normal da aplicação (`DB_USER`/`DB_PASSWORD`) permanece inalterada.
 */

import fs from 'node:fs';
import { GoogleAuth } from 'google-auth-library';
import { maskDatabaseUrl } from '../server/utils/testDatabaseSafety.js';

export const CLOUD_SQL_IAM_SCOPE = 'https://www.googleapis.com/auth/sqlservice.login';
export const DEFAULT_CLOUD_SQL_SOCKET_DIR = '/cloudsql';
export const DEFAULT_TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
export const DEFAULT_FALLBACK_TOKEN_TTL_MS = 50 * 60 * 1000;

export type IamAuthTransportMode = 'token' | 'proxy_auto';

export interface IamTokenResult {
  token: string;
  expiresAtMs?: number;
}

export interface IamTokenFetchOptions {
  forceRefresh?: boolean;
}

export type IamTokenFetcher = (
  scopes: readonly string[],
  options?: IamTokenFetchOptions
) => Promise<IamTokenResult>;

export interface IamTokenProviderOptions {
  fetcher?: IamTokenFetcher;
  now?: () => number;
  refreshSkewMs?: number;
  fallbackTtlMs?: number;
  scopes?: readonly string[];
}

export interface IamTokenProviderStatus {
  hasCachedToken: boolean;
  expiresAtMs: number | null;
  fetchCount: number;
}

export interface CloudSqlProxyEndpoint {
  mode: 'cloud_sql_socket' | 'tcp_host';
  source: 'instance_connection_name' | 'db_host';
  host: string;
  port: number;
  database: string;
  isUnixSocket: boolean;
  hostDescription: string;
}

const INSTANCE_CONNECTION_NAME_RE =
  /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/i;
const SAFE_IAM_USER_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+$/;
const SAFE_DB_NAME_RE = /^[a-zA-Z0-9_.-]+$/;
const PROHIBITED_STATIC_ENV_VARS = [
  'GCP_SA_KEY',
  'GOOGLE_CLOUD_KEYFILE_JSON',
  'MIGRATION_IAM_TOKEN',
  'MIGRATION_DB_IAM_TOKEN',
  'DB_IAM_STATIC_TOKEN',
] as const;

function cleanEnvValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function isSafeAbsoluteSocketPath(rawPath: string): boolean {
  if (!rawPath.startsWith('/')) return false;
  if (/[\s\0]/.test(rawPath)) return false;
  if (rawPath.split('/').some((segment) => segment === '..')) return false;
  return rawPath.length > 1;
}

/**
 * Mascara URLs de banco, tokens OAuth2 do Google (`ya29.*`), headers `Bearer` e parâmetros sensíveis.
 */
export function redactSensitiveMigrationOutput(message: string): string {
  if (!message || typeof message !== 'string') return '';
  return maskDatabaseUrl(message)
    .replace(/ya29\.[A-Za-z0-9._-]+/g, 'ya29.[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /((?:access_token|refresh_token|id_token|client_secret|private_key|password|pwd|token)\s*[:=]\s*)['"]?[^\s'",;&}]+['"]?/gi,
      '$1[REDACTED]'
    );
}

/**
 * Indica se o modo IAM foi explicitamente solicitado para o CLI de migrações.
 * Valores inválidos falham de forma explícita (nunca fazem fallback silencioso para senha).
 */
export function isMigrationIamAuthRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = cleanEnvValue(env.MIGRATION_DB_IAM_AUTH);
  if (!raw) return false;
  const normalized = raw.toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(
    `Valor inválido para MIGRATION_DB_IAM_AUTH: "${raw}". Use "true" ou "false".`
  );
}

/**
 * Define como o token IAM é transportado para o Cloud SQL Auth Proxy:
 * - `token` (padrão): obtém/renova token OAuth2 efêmero via ADC (`sqlservice.login`) e envia via callback `password` do `pg`.
 * - `proxy_auto`: delega a injeção do token ao Cloud SQL Auth Proxy v2 iniciado com `--auto-iam-authn`.
 */
export function resolveIamAuthTransportMode(
  env: NodeJS.ProcessEnv = process.env
): IamAuthTransportMode {
  const raw = cleanEnvValue(env.MIGRATION_DB_IAM_AUTH_MODE);
  if (!raw) return 'token';
  const normalized = raw.toLowerCase();
  if (normalized === 'token' || normalized === 'proxy_auto') {
    return normalized;
  }
  throw new Error(
    `Valor inválido para MIGRATION_DB_IAM_AUTH_MODE: "${raw}". Use "token" ou "proxy_auto".`
  );
}

/**
 * Normaliza e valida o usuário PostgreSQL IAM para migrações.
 * - Converte `<sa>@<proj>.iam.gserviceaccount.com` para `<sa>@<proj>.iam`.
 * - Bloqueia explicitamente `praiapay_app`, `postgres` e formatos inválidos.
 */
export function normalizeAndValidateIamDbUser(rawUser: string | undefined): string {
  const trimmed = cleanEnvValue(rawUser);
  if (!trimmed) {
    throw new Error(
      'MIGRATION_DB_USER é obrigatório quando MIGRATION_DB_IAM_AUTH=true (ex.: praiapay-migrator@gen-lang-client-0181329874.iam).'
    );
  }

  if (/[\s\0]/.test(trimmed)) {
    throw new Error('MIGRATION_DB_USER contém espaços ou caracteres de controle inválidos.');
  }

  const lower = trimmed.toLowerCase();
  if (lower === 'praiapay_app') {
    throw new Error(
      'Execução bloqueada: MIGRATION_DB_USER não pode ser praiapay_app. Utilize o usuário IAM migrador dedicado.'
    );
  }

  if (lower === 'postgres') {
    throw new Error(
      'Configuração inválida: MIGRATION_DB_USER não pode ser "postgres" em modo IAM. Informe o usuário IAM PostgreSQL (ex.: conta@projeto.iam).'
    );
  }

  // No Cloud SQL PostgreSQL, usuários IAM de service account omitem `.gserviceaccount.com`
  const normalized = trimmed.replace(/\.iam\.gserviceaccount\.com$/i, '.iam');

  if (normalized.length > 63) {
    throw new Error(
      `MIGRATION_DB_USER excede o limite de 63 bytes de identificador PostgreSQL (${normalized.length} caracteres).`
    );
  }

  if (!SAFE_IAM_USER_RE.test(normalized)) {
    throw new Error(
      `MIGRATION_DB_USER inválido para autenticação IAM do Cloud SQL: "${redactSensitiveMigrationOutput(normalized)}". Esperado formato usuario@dominio ou service-account@projeto.iam.`
    );
  }

  return normalized;
}

/**
 * Impede o uso acidental de chave JSON de service account ou tokens estáticos no modo IAM.
 * Permite ADC via servidor de metadados (Cloud Run / GCE), Workload Identity Federation ou
 * `gcloud auth application-default login` em desenvolvimento local.
 */
export function assertNoStaticServiceAccountKey(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of PROHIBITED_STATIC_ENV_VARS) {
    if (cleanEnvValue(env[key])) {
      throw new Error(
        `Configuração IAM rejeitada: a variável ${key} não é permitida. Utilize exclusivamente Application Default Credentials (ADC) sem chave JSON ou token estático.`
      );
    }
  }

  const gacPath = cleanEnvValue(env.GOOGLE_APPLICATION_CREDENTIALS);
  if (!gacPath) return;

  if (!fs.existsSync(gacPath)) {
    throw new Error(
      'GOOGLE_APPLICATION_CREDENTIALS aponta para um arquivo inexistente. Remova a variável em Cloud Run/GCE para usar Application Default Credentials (ADC) via servidor de metadados.'
    );
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = fs.readFileSync(gacPath, 'utf-8');
    const json = JSON.parse(raw);
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      parsed = json as Record<string, unknown>;
    }
  } catch {
    throw new Error(
      'Não foi possível validar o arquivo referenciado por GOOGLE_APPLICATION_CREDENTIALS como ADC seguro.'
    );
  }

  if (!parsed) {
    throw new Error(
      'Arquivo em GOOGLE_APPLICATION_CREDENTIALS possui formato inválido para ADC.'
    );
  }

  const credType = typeof parsed.type === 'string' ? parsed.type.toLowerCase() : '';
  const hasPrivateKey =
    typeof parsed.private_key === 'string' && parsed.private_key.trim().length > 0;

  if (credType === 'service_account' || hasPrivateKey) {
    throw new Error(
      'Uso de chave JSON de service account bloqueado em modo IAM de migração. Utilize Application Default Credentials (ADC) via conta de serviço anexada ao Cloud Run/GCE ou Workload Identity.'
    );
  }
}

/**
 * Resolve o endpoint do Cloud SQL Auth Proxy exclusivamente via socket Unix ou TCP de loopback.
 * Rejeita hosts TCP remotos para evitar exposição de token IAM fora do túnel do Proxy.
 */
export function resolveCloudSqlProxyEndpoint(
  env: NodeJS.ProcessEnv = process.env
): CloudSqlProxyEndpoint {
  const rawPort = cleanEnvValue(env.MIGRATION_DB_PORT) || cleanEnvValue(env.DB_PORT) || '5432';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Porta PostgreSQL inválida para migração IAM: "${rawPort}".`);
  }

  const database =
    cleanEnvValue(env.MIGRATION_DB_NAME) || cleanEnvValue(env.DB_NAME) || 'praiapay';
  if (!SAFE_DB_NAME_RE.test(database)) {
    throw new Error(`Nome de banco inválido para migração IAM: "${database}".`);
  }

  const rawInstanceConn =
    cleanEnvValue(env.MIGRATION_INSTANCE_CONNECTION_NAME) ||
    cleanEnvValue(env.INSTANCE_CONNECTION_NAME);

  if (rawInstanceConn) {
    if (rawInstanceConn.startsWith('/')) {
      if (!isSafeAbsoluteSocketPath(rawInstanceConn)) {
        throw new Error(
          `Caminho de socket Unix inválido para Cloud SQL Auth Proxy: "${rawInstanceConn}".`
        );
      }
      return {
        mode: 'cloud_sql_socket',
        source: 'instance_connection_name',
        host: rawInstanceConn,
        port,
        database,
        isUnixSocket: true,
        hostDescription: rawInstanceConn,
      };
    }

    if (!INSTANCE_CONNECTION_NAME_RE.test(rawInstanceConn)) {
      throw new Error(
        `INSTANCE_CONNECTION_NAME inválido para Cloud SQL Auth Proxy: "${rawInstanceConn}". Esperado "projeto:regiao:instancia".`
      );
    }

    const socketDir = (
      cleanEnvValue(env.MIGRATION_CLOUD_SQL_SOCKET_DIR) ||
      cleanEnvValue(env.CLOUD_SQL_SOCKET_DIR) ||
      DEFAULT_CLOUD_SQL_SOCKET_DIR
    ).replace(/\/+$/, '');

    if (!isSafeAbsoluteSocketPath(socketDir)) {
      throw new Error(
        `Diretório de socket inválido para Cloud SQL Auth Proxy: "${socketDir}".`
      );
    }

    const socketHost = `${socketDir}/${rawInstanceConn}`;
    return {
      mode: 'cloud_sql_socket',
      source: 'instance_connection_name',
      host: socketHost,
      port,
      database,
      isUnixSocket: true,
      hostDescription: socketHost,
    };
  }

  const rawHost = cleanEnvValue(env.MIGRATION_DB_HOST) || cleanEnvValue(env.DB_HOST);
  if (rawHost) {
    if (rawHost.startsWith('/')) {
      if (!isSafeAbsoluteSocketPath(rawHost)) {
        throw new Error(
          `Caminho de socket Unix inválido para Cloud SQL Auth Proxy: "${rawHost}".`
        );
      }
      return {
        mode: 'cloud_sql_socket',
        source: 'db_host',
        host: rawHost,
        port,
        database,
        isUnixSocket: true,
        hostDescription: rawHost,
      };
    }

    if (!isLoopbackHost(rawHost)) {
      throw new Error(
        `Autenticação IAM de migração exige conexão via Cloud SQL Auth Proxy (socket Unix /cloudsql/... ou host loopback 127.0.0.1/localhost/::1). Host remoto "${rawHost}" rejeitado.`
      );
    }

    return {
      mode: 'tcp_host',
      source: 'db_host',
      host: rawHost,
      port,
      database,
      isUnixSocket: false,
      hostDescription: `${rawHost}:${port}`,
    };
  }

  throw new Error(
    'Configuração de Cloud SQL Auth Proxy ausente para migração IAM. Defina MIGRATION_INSTANCE_CONNECTION_NAME (ou INSTANCE_CONNECTION_NAME) ou MIGRATION_DB_HOST apontando para o Proxy local.'
  );
}

/**
 * Cria um fetcher real baseado em Application Default Credentials (ADC) do Google Cloud.
 */
export function createGoogleAdcTokenFetcher(): IamTokenFetcher {
  let authInstance: GoogleAuth | null = null;

  return async (
    scopes: readonly string[],
    options?: IamTokenFetchOptions
  ): Promise<IamTokenResult> => {
    try {
      if (options?.forceRefresh) {
        authInstance = null;
      }
      if (!authInstance) {
        authInstance = new GoogleAuth({
          scopes: [...scopes],
        });
      }
      const client = await authInstance.getClient();
      const response = await client.getAccessToken();
      const token =
        typeof response === 'string'
          ? response
          : typeof response?.token === 'string'
            ? response.token
            : undefined;

      if (!token || token.trim().length === 0) {
        throw new Error(
          'Application Default Credentials não retornou um token de acesso IAM válido.'
        );
      }

      const credExpiry =
        typeof client.credentials?.expiry_date === 'number' &&
        Number.isFinite(client.credentials.expiry_date) &&
        client.credentials.expiry_date > 0
          ? client.credentials.expiry_date
          : undefined;

      const responseData = (response as { res?: { data?: Record<string, unknown> } | null })?.res
        ?.data;
      const expiresInSeconds =
        typeof responseData?.expires_in === 'number' &&
        Number.isFinite(responseData.expires_in) &&
        responseData.expires_in > 0
          ? responseData.expires_in
          : undefined;

      const expiresAtMs =
        credExpiry ?? (expiresInSeconds ? Date.now() + expiresInSeconds * 1000 : undefined);

      return { token, expiresAtMs };
    } catch (err: any) {
      throw new Error(
        `Falha ao obter token IAM via Application Default Credentials (ADC): ${redactSensitiveMigrationOutput(String(err?.message || err))}`
      );
    }
  };
}

/**
 * Cache em memória com renovação proativa e deduplicação single-flight de tokens IAM.
 * Nunca grava tokens em disco, variáveis de ambiente ou logs.
 */
export class CloudSqlIamTokenProvider {
  private readonly fetcher: IamTokenFetcher;
  private readonly now: () => number;
  private readonly refreshSkewMs: number;
  private readonly fallbackTtlMs: number;
  private readonly scopes: readonly string[];

  private cachedToken: string | null = null;
  private expiresAtMs: number | null = null;
  private inFlight: Promise<string> | null = null;
  private fetchCount = 0;
  private forceRefreshNext = false;

  constructor(options: IamTokenProviderOptions = {}) {
    this.fetcher = options.fetcher ?? createGoogleAdcTokenFetcher();
    this.now = options.now ?? (() => Date.now());
    this.refreshSkewMs = options.refreshSkewMs ?? DEFAULT_TOKEN_REFRESH_SKEW_MS;
    this.fallbackTtlMs = options.fallbackTtlMs ?? DEFAULT_FALLBACK_TOKEN_TTL_MS;
    this.scopes = options.scopes ?? [CLOUD_SQL_IAM_SCOPE];
  }

  private isCachedTokenFresh(): boolean {
    if (!this.cachedToken || this.expiresAtMs === null) return false;
    return this.now() < this.expiresAtMs - this.refreshSkewMs;
  }

  async getToken(): Promise<string> {
    if (this.isCachedTokenFresh() && this.cachedToken) {
      return this.cachedToken;
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const forceRefresh = this.forceRefreshNext;
    this.forceRefreshNext = false;

    this.inFlight = (async () => {
      try {
        this.fetchCount += 1;
        const result = await this.fetcher(this.scopes, { forceRefresh });
        const token = typeof result?.token === 'string' ? result.token.trim() : '';

        if (!token || /[\s\0]/.test(token)) {
          throw new Error('Token IAM retornado pelo provedor ADC está vazio ou malformado.');
        }

        const currentTime = this.now();
        const candidateExpiry =
          typeof result.expiresAtMs === 'number' &&
          Number.isFinite(result.expiresAtMs) &&
          result.expiresAtMs > currentTime
            ? result.expiresAtMs
            : currentTime + this.fallbackTtlMs;

        this.cachedToken = token;
        this.expiresAtMs = candidateExpiry;
        return token;
      } catch (err: any) {
        this.invalidate();
        throw new Error(
          `Falha na autenticação IAM do Cloud SQL: ${redactSensitiveMigrationOutput(String(err?.message || err))}`
        );
      } finally {
        this.inFlight = null;
      }
    })();

    return this.inFlight;
  }

  /**
   * Descarta imediatamente o token mantido em memória (ex.: erro 28P01/28000 ou encerramento do CLI)
   * e sinaliza renovação forçada no próximo acesso ao provedor ADC.
   */
  invalidate(): void {
    this.cachedToken = null;
    this.expiresAtMs = null;
    this.forceRefreshNext = true;
  }

  /**
   * Metadados não sensíveis para diagnóstico e testes (nunca expõe o token).
   */
  getStatus(): IamTokenProviderStatus {
    return {
      hasCachedToken: this.cachedToken !== null,
      expiresAtMs: this.expiresAtMs,
      fetchCount: this.fetchCount,
    };
  }
}

/**
 * Identifica erros de autenticação PostgreSQL/IAM elegíveis para invalidação e 1 nova tentativa com token renovado.
 */
export function isPostgresAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '28P01' || code === '28000') return true;
  const message = String((err as { message?: unknown }).message || '');
  return /IAM authentication failed|password authentication failed|invalid_grant|access token.*expired/i.test(
    message
  );
}
