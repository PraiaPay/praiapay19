/**
 * PRAIAPAY — Suíte Automatizada de Autenticação IAM do Cloud SQL (CLI de Migrações)
 *
 * Cobre:
 * 1. Autenticação IAM via Cloud SQL Auth Proxy (socket Unix e TCP loopback).
 * 2. Normalização e validação do usuário IAM (incluindo conta migradora real do projeto).
 * 3. Geração, cache em memória, deduplicação single-flight e renovação proativa do token via ADC.
 * 4. Retry único em erro de autenticação (28P01/28000) com invalidação prévia do token.
 * 5. Falhas de configuração/autenticação (chave JSON de service account, tokens estáticos, host remoto, valores inválidos).
 * 6. Compatibilidade integral com configuração convencional (DB_USER/DB_PASSWORD, DATABASE_URL, SQL_ADMIN_*).
 * 7. Isolamento estrito entre runtime da aplicação (`praiapay_app`) e CLI migrador (incluindo guarda da migração 019 em PGlite).
 *
 * IMPORTANTE: NÃO executa migrações nem acessa o banco de produção.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import { inspectPostgresPoolConfig } from '../src/server/storage/postgresConfig.js';
import {
  resolveMigrationPoolConfig,
  runWithIamTokenRetry,
} from '../src/db/runMigrations.js';
import {
  CLOUD_SQL_IAM_SCOPE,
  CloudSqlIamTokenProvider,
  assertNoStaticServiceAccountKey,
  normalizeAndValidateIamDbUser,
  redactSensitiveMigrationOutput,
} from '../src/db/cloudSqlIamAuth.js';
import { runPendingMigrations } from '../src/db/migrator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'src', 'db', 'migrations');

const EXPECTED_PROJECT = 'gen-lang-client-0181329874';
const EXPECTED_REGION = 'us-east1';
const EXPECTED_INSTANCE = 'free-trial-first-project';
const EXPECTED_CONN_NAME = `${EXPECTED_PROJECT}:${EXPECTED_REGION}:${EXPECTED_INSTANCE}`;
const EXPECTED_SA_EMAIL = `praiapay-migrator@${EXPECTED_PROJECT}.iam.gserviceaccount.com`;
const EXPECTED_PG_IAM_USER = `praiapay-migrator@${EXPECTED_PROJECT}.iam`;

let passed = 0;

function assert(condition: boolean, label: string) {
  if (!condition) {
    console.error(`❌ FALHA: ${label}`);
    throw new Error(`Test failed: ${label}`);
  }
  passed += 1;
  console.log(`✅ [${passed}] ${label}`);
}

async function expectReject(fn: () => unknown | Promise<unknown>, pattern: RegExp, label: string) {
  let caught: unknown = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  if (!caught) {
    console.error(`❌ FALHA: ${label} (não lançou erro)`);
    throw new Error(`Expected rejection: ${label}`);
  }
  const msg = String((caught as any)?.message || caught);
  if (!pattern.test(msg)) {
    console.error(`❌ FALHA: ${label} (mensagem inesperada: "${msg}")`);
    throw new Error(`Unexpected error for "${label}": ${msg}`);
  }
  passed += 1;
  console.log(`✅ [${passed}] ${label}`);
}

async function runTests() {
  console.log('==================================================================');
  console.log('PRAIAPAY — TESTES DE AUTENTICAÇÃO IAM (CLOUD SQL AUTH PROXY / CLI)');
  console.log('==================================================================\n');

  // ==========================================================================
  // BLOCO 1: RESOLUÇÃO IAM COM CLOUD SQL AUTH PROXY
  // ==========================================================================
  console.log('--- Bloco 1: Configuração IAM e Cloud SQL Auth Proxy ---');

  {
    const capturedScopes: string[][] = [];
    let currentTime = 1_700_000_000_000;
    const mockFetcher = async (scopes: readonly string[]) => {
      capturedScopes.push([...scopes]);
      return {
        token: 'ya29.mock_ephemeral_token_001',
        expiresAtMs: currentTime + 3_600_000,
      };
    };

    const resolved = resolveMigrationPoolConfig(
      {
        NODE_ENV: 'production',
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
        DB_NAME: 'praiapay_prod',
        DB_USER: 'praiapay_app',
        DB_PASSWORD: 'STATIC_APP_PASSWORD_MUST_BE_IGNORED',
      },
      { iamTokenFetcher: mockFetcher, now: () => currentTime }
    );

    assert(resolved.credentialScope === 'migration_iam', 'IAM Socket: credentialScope = migration_iam');
    assert(resolved.authMethod === 'cloud_sql_iam_token', 'IAM Socket: authMethod = cloud_sql_iam_token');
    assert(resolved.mode === 'cloud_sql_socket', 'IAM Socket: mode = cloud_sql_socket');
    assert(resolved.isUnixSocket === true, 'IAM Socket: isUnixSocket = true');
    assert(resolved.sslEnabled === false, 'IAM Socket: SSL desativado (túnel já cifrado pelo Proxy)');
    assert(
      resolved.poolConfig.host === `/cloudsql/${EXPECTED_CONN_NAME}`,
      'IAM Socket: usa /cloudsql/gen-lang-client-0181329874:us-east1:free-trial-first-project'
    );
    assert(resolved.poolConfig.user === EXPECTED_PG_IAM_USER, 'IAM Socket: usa usuário IAM migrador');
    assert(resolved.poolConfig.database === 'praiapay_prod', 'IAM Socket: preserva DB_NAME');
    assert(typeof resolved.poolConfig.password === 'function', 'IAM Socket: password é callback dinâmico assíncrono (sem senha estática)');
    assert(
      resolved.poolConfig.password !== 'STATIC_APP_PASSWORD_MUST_BE_IGNORED',
      'IAM Socket: ignora completamente DB_PASSWORD'
    );

    const token = await (resolved.poolConfig.password as () => Promise<string>)();
    assert(token === 'ya29.mock_ephemeral_token_001', 'IAM Socket: callback obtém token efêmero via ADC');
    assert(
      capturedScopes.length === 1 &&
        capturedScopes[0].length === 1 &&
        capturedScopes[0][0] === CLOUD_SQL_IAM_SCOPE,
      'IAM Socket: solicita exclusivamente o escopo sqlservice.login'
    );
  }

  // Normalização automática de email completo .iam.gserviceaccount.com -> .iam
  {
    const normalized = normalizeAndValidateIamDbUser(EXPECTED_SA_EMAIL);
    assert(
      normalized === EXPECTED_PG_IAM_USER,
      'IAM User: normaliza praiapay-migrator@...iam.gserviceaccount.com para .iam'
    );

    const resolvedOverride = resolveMigrationPoolConfig(
      {
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: EXPECTED_SA_EMAIL,
        MIGRATION_INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
        MIGRATION_CLOUD_SQL_SOCKET_DIR: '/var/run/cloudsql/',
        MIGRATION_DB_NAME: 'praiapay',
        INSTANCE_CONNECTION_NAME: 'outro-proj:us-central1:outra-inst',
      },
      {
        iamTokenFetcher: async () => ({ token: 'ya29.override_tok', expiresAtMs: Date.now() + 600_000 }),
      }
    );
    assert(
      resolvedOverride.poolConfig.host === `/var/run/cloudsql/${EXPECTED_CONN_NAME}`,
      'IAM Override: MIGRATION_INSTANCE_CONNECTION_NAME e MIGRATION_CLOUD_SQL_SOCKET_DIR têm prioridade'
    );
    assert(
      resolvedOverride.poolConfig.user === EXPECTED_PG_IAM_USER,
      'IAM Override: usuário normalizado aplicado no poolConfig'
    );
  }

  // Proxy local/sidecar via TCP loopback (127.0.0.1) e modo proxy_auto (--auto-iam-authn)
  {
    const resolvedLoopback = resolveMigrationPoolConfig(
      {
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        MIGRATION_DB_HOST: '127.0.0.1',
        MIGRATION_DB_PORT: '5433',
        MIGRATION_DB_NAME: 'praiapay',
      },
      {
        iamTokenFetcher: async () => ({ token: 'ya29.loopback_tok', expiresAtMs: Date.now() + 600_000 }),
      }
    );
    assert(resolvedLoopback.mode === 'tcp_host', 'IAM Loopback: aceita Proxy local em 127.0.0.1');
    assert(resolvedLoopback.poolConfig.port === 5433, 'IAM Loopback: respeita MIGRATION_DB_PORT');
    assert(resolvedLoopback.poolConfig.ssl === false, 'IAM Loopback: SSL desabilitado no túnel local do Proxy');

    const resolvedProxyAuto = resolveMigrationPoolConfig({
      MIGRATION_DB_IAM_AUTH: 'true',
      MIGRATION_DB_IAM_AUTH_MODE: 'proxy_auto',
      MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
      MIGRATION_INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
    });
    assert(
      resolvedProxyAuto.authMethod === 'cloud_sql_iam_proxy_auto' &&
        resolvedProxyAuto.poolConfig.password === '' &&
        resolvedProxyAuto.iamAuth?.tokenProvider === undefined,
      'IAM proxy_auto: suporta Proxy v2 com --auto-iam-authn sem senha estática'
    );
  }

  // ==========================================================================
  // BLOCO 2: CACHE, DEDUPLICAÇÃO, RENOVAÇÃO PROATIVA E RETRY ÚNICO
  // ==========================================================================
  console.log('\n--- Bloco 2: Cache, Renovação Proativa e Retry de Token IAM ---');

  {
    let now = 1_700_000_000_000;
    let calls = 0;
    const forceRefreshFlags: boolean[] = [];
    const provider = new CloudSqlIamTokenProvider({
      now: () => now,
      refreshSkewMs: 5 * 60 * 1000,
      fallbackTtlMs: 50 * 60 * 1000,
      fetcher: async (_scopes, opts) => {
        calls += 1;
        forceRefreshFlags.push(Boolean(opts?.forceRefresh));
        await new Promise((resolve) => setTimeout(resolve, 15));
        return {
          token: `ya29.token_v${calls}`,
          expiresAtMs: calls === 2 ? undefined : now + 60 * 60 * 1000,
        };
      },
    });

    // Single-flight: 3 chamadas simultâneas geram apenas 1 chamada ADC
    const [t1, t2, t3] = await Promise.all([
      provider.getToken(),
      provider.getToken(),
      provider.getToken(),
    ]);
    assert(
      t1 === 'ya29.token_v1' && t2 === 'ya29.token_v1' && t3 === 'ya29.token_v1' && calls === 1,
      'Token Cache: deduplica chamadas simultâneas em memória (single-flight)'
    );

    // Ainda válido 54 min depois (skew = 5 min antes dos 60 min)
    now += 54 * 60 * 1000;
    const tStillFresh = await provider.getToken();
    assert(tStillFresh === 'ya29.token_v1' && calls === 1, 'Token Cache: reutiliza token ainda válido');

    // Dentro da janela de renovação proativa (56 min >= 60 - 5)
    now += 2 * 60 * 1000;
    const tRenewed = await provider.getToken();
    assert(
      tRenewed === 'ya29.token_v2' && calls === 2,
      'Token Cache: renova proativamente antes da expiração'
    );

    // Sem expiry_date usa TTL conservador de 50 min
    const statusAfterFallback = provider.getStatus();
    assert(
      statusAfterFallback.hasCachedToken &&
        statusAfterFallback.expiresAtMs === now + 50 * 60 * 1000 &&
        !('token' in statusAfterFallback),
      'Token Cache: aplica TTL conservador de 50 min sem expor token em getStatus()'
    );

    // Invalidação explícita descarta token da memória e sinaliza forceRefresh ao ADC
    provider.invalidate();
    assert(provider.getStatus().hasCachedToken === false, 'Token Cache: invalidate() limpa token da memória');

    const tAfterInvalidate = await provider.getToken();
    assert(
      tAfterInvalidate === 'ya29.token_v3' && calls === 3 && forceRefreshFlags[2] === true,
      'Token Cache: gera novo token com forceRefresh=true após invalidate()'
    );
  }

  // Retry único em erro 28P01 com invalidação + não retry em erro de DDL / guarda praiapay_app
  {
    let fetchCalls = 0;
    const resolution = resolveMigrationPoolConfig(
      {
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
      },
      {
        iamTokenFetcher: async () => {
          fetchCalls += 1;
          return { token: `ya29.retry_tok_${fetchCalls}`, expiresAtMs: Date.now() + 3_600_000 };
        },
      }
    );

    const seenTokens: string[] = [];
    let attempts = 0;
    const retriedResult = await runWithIamTokenRetry(
      resolution,
      async (fakePool: any) => {
        attempts += 1;
        const tok = await fakePool.passwordFn();
        seenTokens.push(tok);
        if (attempts === 1) {
          const err: any = new Error('password authentication failed for user');
          err.code = '28P01';
          throw err;
        }
        return 'OK_AFTER_REFRESH';
      },
      (cfg) =>
        ({
          passwordFn: cfg.password,
          end: async () => {},
        }) as any
    );
    assert(
      retriedResult === 'OK_AFTER_REFRESH' &&
        attempts === 2 &&
        seenTokens[0] === 'ya29.retry_tok_1' &&
        seenTokens[1] === 'ya29.retry_tok_2',
      'IAM Retry: invalida token rejeitado (28P01) e realiza 1 nova tentativa com token renovado'
    );
    assert(
      resolution.iamAuth?.tokenProvider?.getStatus().hasCachedToken === false,
      'IAM Cleanup: descarta token da memória ao finalizar execução'
    );

    // Erro não relacionado à autenticação (ex.: DDL / guarda 019) NÃO sofre retry
    let nonAuthAttempts = 0;
    await expectReject(
      () =>
        runWithIamTokenRetry(
          resolution,
          async () => {
            nonAuthAttempts += 1;
            throw new Error('Migração 019 não pode ser executada por praiapay_app');
          },
          () => ({ end: async () => {} }) as any
        ),
      /praiapay_app/,
      'IAM Retry: propaga erro não-auth sem retry'
    );
    assert(nonAuthAttempts === 1, 'IAM Retry: executou exatamente 1 tentativa para erro não-auth');

    // Duas falhas 28P01 consecutivas abortam na 2ª tentativa
    let doubleFailAttempts = 0;
    await expectReject(
      () =>
        runWithIamTokenRetry(
          resolution,
          async () => {
            doubleFailAttempts += 1;
            const err: any = new Error('IAM authentication failed');
            err.code = '28000';
            throw err;
          },
          () => ({ end: async () => {} }) as any
        ),
      /IAM authentication failed/,
      'IAM Retry: encerra após segunda falha 28000 consecutiva'
    );
    assert(doubleFailAttempts === 2, 'IAM Retry: respeita teto máximo de 2 tentativas');
  }

  // ==========================================================================
  // BLOCO 3: FALHAS DE AUTENTICAÇÃO, CHAVE JSON E SANITIZAÇÃO
  // ==========================================================================
  console.log('\n--- Bloco 3: Falhas de Autenticação e Bloqueio de Credenciais Estáticas ---');

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'true',
        INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
        DB_USER: 'praiapay_app',
      }),
    /MIGRATION_DB_USER é obrigatório/,
    'IAM Fail: exige MIGRATION_DB_USER explícito (nunca faz fallback para DB_USER)'
  );

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: 'praiapay_app',
        INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
      }),
    /não pode ser praiapay_app/,
    'IAM Fail: bloqueia MIGRATION_DB_USER=praiapay_app antes de abrir conexão'
  );

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: 'postgres',
        INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
      }),
    /não pode ser "postgres"/,
    'IAM Fail: bloqueia usuário estático postgres em modo IAM'
  );

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'maybe',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
      }),
    /Valor inválido para MIGRATION_DB_IAM_AUTH/,
    'IAM Fail: rejeita valor inválido de MIGRATION_DB_IAM_AUTH (fail-closed)'
  );

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_IAM_AUTH_MODE: 'invalid',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
      }),
    /Valor inválido para MIGRATION_DB_IAM_AUTH_MODE/,
    'IAM Fail: rejeita valor inválido de MIGRATION_DB_IAM_AUTH_MODE'
  );

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        MIGRATION_DB_HOST: '34.120.10.20',
      }),
    /Host remoto "34\.120\.10\.20" rejeitado/,
    'IAM Fail: bloqueia conexão TCP remota fora do Cloud SQL Auth Proxy'
  );

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        MIGRATION_INSTANCE_CONNECTION_NAME: 'formato-invalido',
      }),
    /INSTANCE_CONNECTION_NAME inválido/,
    'IAM Fail: rejeita INSTANCE_CONNECTION_NAME malformado'
  );

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        MIGRATION_INSTANCE_CONNECTION_NAME: '/cloudsql/../tmp/socket',
      }),
    /socket Unix inválido/,
    'IAM Fail: rejeita path traversal (..) no caminho do socket'
  );

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
        GCP_SA_KEY: 'dummy-value',
      }),
    /GCP_SA_KEY não é permitida/,
    'IAM Fail: bloqueia variável de chave estática GCP_SA_KEY'
  );

  await expectReject(
    () =>
      resolveMigrationPoolConfig({
        MIGRATION_DB_IAM_AUTH: 'true',
        MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
        INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
        MIGRATION_IAM_TOKEN: 'ya29.static_should_fail',
      }),
    /MIGRATION_IAM_TOKEN não é permitida/,
    'IAM Fail: bloqueia token IAM estático via ambiente'
  );

  // Bloqueio real de arquivo JSON de service account em GOOGLE_APPLICATION_CREDENTIALS
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-iam-test-'));
  try {
    const saKeyFile = path.join(tmpDir, 'fake-sa.json');
    fs.writeFileSync(
      saKeyFile,
      JSON.stringify({
        type: 'service_account',
        project_id: EXPECTED_PROJECT,
        client_email: EXPECTED_SA_EMAIL,
      }),
      'utf-8'
    );
    await expectReject(
      () => assertNoStaticServiceAccountKey({ GOOGLE_APPLICATION_CREDENTIALS: saKeyFile }),
      /chave JSON de service account bloqueado/,
      'IAM Fail: bloqueia GOOGLE_APPLICATION_CREDENTIALS com type=service_account'
    );

    const wifFile = path.join(tmpDir, 'fake-wif.json');
    fs.writeFileSync(
      wifFile,
      JSON.stringify({
        type: 'external_account',
        audience: '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/p/providers/r',
      }),
      'utf-8'
    );
    assertNoStaticServiceAccountKey({ GOOGLE_APPLICATION_CREDENTIALS: wifFile });
    assert(true, 'IAM ADC: permite arquivo external_account (Workload Identity Federation sem chave JSON)');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Sanitização de erro com token OAuth2 vazado
  {
    const providerFail = new CloudSqlIamTokenProvider({
      fetcher: async () => {
        throw new Error('upstream rejected Bearer ya29.SECRET_RAW_TOKEN_XYZ access_token=ya29.ANOTHER');
      },
    });
    let errText = '';
    try {
      await providerFail.getToken();
    } catch (err: any) {
      errText = String(err?.message || err);
    }
    assert(
      errText.includes('Falha na autenticação IAM') &&
        !errText.includes('SECRET_RAW_TOKEN_XYZ') &&
        !errText.includes('ya29.ANOTHER'),
      'Sanitização: mascara tokens ya29.* e Bearer em erros de falha ADC'
    );
    const redacted = redactSensitiveMigrationOutput(
      'postgresql://u:SUPER_SECRET@127.0.0.1:5432/db token=abc123 client_secret=CS_XYZ refresh_token=RT_999 private_key=PK_111'
    );
    assert(
      !redacted.includes('SUPER_SECRET') &&
        !redacted.includes('abc123') &&
        !redacted.includes('CS_XYZ') &&
        !redacted.includes('RT_999') &&
        !redacted.includes('PK_111'),
      'Sanitização: mascara senha de URL PostgreSQL, token=, client_secret=, refresh_token= e private_key='
    );
  }

  // ==========================================================================
  // BLOCO 4: COMPATIBILIDADE CONVENCIONAL E ISOLAMENTO APP vs. MIGRADOR
  // ==========================================================================
  console.log('\n--- Bloco 4: Compatibilidade DB_USER/DB_PASSWORD e Isolamento App vs. Migrador ---');

  {
    const prodStandardEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      INSTANCE_CONNECTION_NAME: EXPECTED_CONN_NAME,
      DB_USER: 'praiapay_app',
      DB_PASSWORD: 'prod_app_password_test',
      DB_NAME: 'praiapay',
    };

    const convMig = resolveMigrationPoolConfig(prodStandardEnv);
    assert(
      convMig.credentialScope === 'standard' &&
        convMig.authMethod === 'password' &&
        convMig.poolConfig.user === 'praiapay_app' &&
        convMig.poolConfig.password === 'prod_app_password_test' &&
        convMig.poolConfig.host === `/cloudsql/${EXPECTED_CONN_NAME}`,
      'Compatibilidade: DB_USER/DB_PASSWORD funciona normalmente sem MIGRATION_DB_IAM_AUTH'
    );

    const convMigFalse = resolveMigrationPoolConfig({
      ...prodStandardEnv,
      MIGRATION_DB_IAM_AUTH: 'false',
      MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
    });
    assert(
      convMigFalse.credentialScope === 'standard' &&
        convMigFalse.authMethod === 'password' &&
        convMigFalse.poolConfig.user === 'praiapay_app',
      'Compatibilidade: MIGRATION_DB_IAM_AUTH=false mantém fluxo convencional'
    );

    const convDbUrl = resolveMigrationPoolConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://legacy_admin:legacy_pass@127.0.0.1:5432/praiapay',
    });
    assert(
      convDbUrl.credentialScope === 'standard' &&
        convDbUrl.authMethod === 'password' &&
        String(convDbUrl.poolConfig.connectionString).includes('legacy_admin'),
      'Compatibilidade: DATABASE_URL preservada'
    );

    // Runtime HTTP (inspectPostgresPoolConfig) IGNORA totalmente variáveis MIGRATION_*
    const appRuntimeResolved = inspectPostgresPoolConfig(undefined, {
      ...prodStandardEnv,
      MIGRATION_DB_IAM_AUTH: 'true',
      MIGRATION_DB_USER: EXPECTED_PG_IAM_USER,
      MIGRATION_INSTANCE_CONNECTION_NAME: 'outro:us-east1:outro',
    });
    assert(
      appRuntimeResolved.poolConfig.user === 'praiapay_app' &&
        appRuntimeResolved.poolConfig.password === 'prod_app_password_test' &&
        appRuntimeResolved.poolConfig.host === `/cloudsql/${EXPECTED_CONN_NAME}`,
      'Isolamento: autenticação normal da aplicação HTTP ignora completamente variáveis MIGRATION_DB_IAM_*'
    );
  }

  // ==========================================================================
  // BLOCO 5: PROTEÇÃO DA MIGRATION 019 EM POSTGRESQL ISOLADO (PGLITE 18.6 WASM)
  // ==========================================================================
  console.log('\n--- Bloco 5: Isolamento PostgreSQL (praiapay_app bloqueado vs. IAM migrador aceito na 019) ---');

  const pgHandle = await createIsolatedTempPostgresPool();
  const baseMigrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-mig001-018-'));
  const mig019OnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-mig019-only-'));
  try {
    const allSqlFiles = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const file of allSqlFiles) {
      if (file.startsWith('019_')) {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(mig019OnlyDir, file));
      } else {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(baseMigrationsDir, file));
      }
    }

    // Aplica migrações 001..018 como postgres
    await runPendingMigrations(pgHandle.pool, baseMigrationsDir);

    // Topologia real de produção (PostgreSQL 18):
    // - `public` pertence a `pg_database_owner` (não alteramos privilégios globais de PUBLIC).
    // - `praiapay_app` é dona de `schema_migrations`, `comanda_payment_entries`, `kiosks`, `closed_comanda_receipts`
    //   e atualmente possui CREATEROLE e CREATEDB.
    // - `praiapay-migrator@...iam` NÃO possui SUPERUSER, CREATEROLE, CREATEDB nem CREATE permanente em `public`.
    // - `praiapay_audit_owner` é pré-criada por `postgres` (NOLOGIN) e vinculada ao migrador apenas com
    //   ADMIN OPTION, INHERIT FALSE, SET FALSE.
    // - Janela temporária de migração:
    //   1) `GRANT praiapay_app TO migrador WITH INHERIT TRUE, SET FALSE` (sem transferir ownership e sem SET ROLE)
    //   2) `GRANT CREATE ON SCHEMA public TO migrador WITH GRANT OPTION`
    await pgHandle.pool.query(`
      CREATE ROLE praiapay_app LOGIN NOSUPERUSER CREATEDB CREATEROLE;
      CREATE ROLE praiapay_audit_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
      CREATE ROLE "${EXPECTED_PG_IAM_USER}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      GRANT USAGE ON SCHEMA public TO praiapay_audit_owner;
      GRANT USAGE ON SCHEMA public TO praiapay_app;
      GRANT USAGE ON SCHEMA public TO "${EXPECTED_PG_IAM_USER}";
      ALTER TABLE public.schema_migrations OWNER TO praiapay_app;
      ALTER TABLE public.comanda_payment_entries OWNER TO praiapay_app;
      ALTER TABLE public.kiosks OWNER TO praiapay_app;
      ALTER TABLE public.closed_comanda_receipts OWNER TO praiapay_app;
      GRANT praiapay_audit_owner TO "${EXPECTED_PG_IAM_USER}" WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
      GRANT praiapay_app TO "${EXPECTED_PG_IAM_USER}" WITH INHERIT TRUE, SET FALSE;
      GRANT CREATE ON SCHEMA public TO "${EXPECTED_PG_IAM_USER}" WITH GRANT OPTION;
    `);

    const migration019Sql = fs.readFileSync(
      path.join(MIGRATIONS_DIR, '019_financial_module_and_cash_modality.sql'),
      'utf-8'
    );

    // 5.1 praiapay_app continua bloqueado pela seção 0 da migração 019
    await pgHandle.pool.query(`SET SESSION AUTHORIZATION praiapay_app;`);
    let appBlocked = false;
    let appBlockedMsg = '';
    try {
      await pgHandle.pool.query(migration019Sql);
    } catch (err: any) {
      appBlockedMsg = String(err?.message || err);
      appBlocked =
        /não pode ser executada pelo usuário restrito/i.test(appBlockedMsg) &&
        appBlockedMsg.includes('praiapay_app');
    } finally {
      await pgHandle.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }
    assert(
      appBlocked,
      `Guarda 019 (PGlite): current_user/session_user = praiapay_app permanece bloqueado`
    );

    // 5.1b Migrador IAM NÃO pode executar SET ROLE praiapay_app e NÃO herda CREATEROLE/CREATEDB
    await pgHandle.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    let setRoleAppBlocked = false;
    let createRoleInheritedBlocked = false;
    try {
      try {
        await pgHandle.pool.query(`SET ROLE praiapay_app;`);
      } catch {
        setRoleAppBlocked = true;
      }
      try {
        await pgHandle.pool.query(`CREATE ROLE unauthorized_probe_role NOLOGIN;`);
      } catch {
        createRoleInheritedBlocked = true;
      }
    } finally {
      await pgHandle.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }
    assert(
      setRoleAppBlocked && createRoleInheritedBlocked,
      'Isolamento PG18 (PGlite): migrador IAM com INHERIT TRUE, SET FALSE não assume praiapay_app nem herda CREATEROLE'
    );

    // 5.2 Rollback seguro em falha: se CREATE em public for concedido por outra role (pg_database_owner/postgres),
    //     a migração aborta explicitamente identificando o grantor e não deixa objetos/registro/privilégios parciais.
    await pgHandle.pool.query(`GRANT CREATE ON SCHEMA public TO praiapay_audit_owner;`);
    await pgHandle.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    let grantorRollbackErr = '';
    try {
      await runPendingMigrations(pgHandle.pool, mig019OnlyDir);
    } catch (err: any) {
      grantorRollbackErr = String(err?.message || err);
    } finally {
      await pgHandle.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }
    assert(
      (grantorRollbackErr.includes('grantor=pg_database_owner') ||
        grantorRollbackErr.includes('grantor=postgres')) &&
        !grantorRollbackErr.includes(`grantor=${EXPECTED_PG_IAM_USER}`),
      'Rollback 019 (PGlite): aborta com diagnóstico explícito quando CREATE direto pertence a outro grantor (pg_database_owner/postgres)'
    );

    const partialStateCheck = await pgHandle.pool.query(`
      SELECT
        pg_catalog.to_regclass('public.financial_rate_change_history') AS hist_tbl,
        pg_catalog.to_regclass('public.kiosk_payment_modality_rates') AS rates_tbl,
        EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '019_financial_module_and_cash_modality') AS mig_recorded,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_audit_owner', 'USAGE') AS mig_inherit,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_audit_owner', 'SET') AS mig_set
    `);
    const partialRow = partialStateCheck.rows[0];
    assert(
      partialRow.hist_tbl === null &&
        partialRow.rates_tbl === null &&
        partialRow.mig_recorded === false &&
        partialRow.mig_inherit === false &&
        partialRow.mig_set === false,
      'Rollback 019 (PGlite): falha não deixa tabelas parciais, registro em schema_migrations nem privilégios INHERIT/SET residuais'
    );

    // DBA remove o CREATE direto antes da execução normal com privilégios mínimos
    await pgHandle.pool.query(`REVOKE CREATE ON SCHEMA public FROM praiapay_audit_owner;`);

    // 5.3 Usuário IAM migrador (SEM SUPERUSER/CREATEROLE/CREATEDB e SEM transferir ownership de tabelas existentes) aplica 019
    await pgHandle.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    try {
      const iamRun = await runPendingMigrations(pgHandle.pool, mig019OnlyDir);
      assert(
        iamRun.applied.includes('019_financial_module_and_cash_modality'),
        `Migração 019 (PGlite): usuário IAM "${EXPECTED_PG_IAM_USER}" aplica 019 sem CREATEROLE e sem transferir ownership de tabelas legadas`
      );
    } finally {
      await pgHandle.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    // 5.4 Verifica ownership preservado, privilégios exatos de kiosk_payment_modality_rates e ZERO linhas residuais
    const ownerAndPrivsCheck = await pgHandle.pool.query(`
      SELECT
        (SELECT r.rolname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
          WHERE c.oid = 'public.schema_migrations'::regclass) AS mig_tbl_owner,
        (SELECT r.rolname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
          WHERE c.oid = 'public.comanda_payment_entries'::regclass) AS pay_tbl_owner,
        (SELECT r.rolname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
          WHERE c.oid = 'public.financial_rate_change_history'::regclass) AS hist_owner,
        (SELECT r.rolname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
          WHERE n.nspname = 'public' AND p.proname = 'prevent_financial_rate_history_mutation') AS fn_owner,
        (SELECT r.rolname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
          WHERE c.oid = 'public.kiosk_payment_modality_rates'::regclass) AS rates_owner,
        EXISTS (
          SELECT 1 FROM pg_catalog.pg_class c
          CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
          WHERE c.oid = 'public.kiosk_payment_modality_rates'::regclass AND acl.grantee = 0
        ) AS rates_public_privs,
        has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'SELECT') AS app_rates_sel,
        has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'INSERT') AS app_rates_ins,
        has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'UPDATE') AS app_rates_upd,
        has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'DELETE') AS app_rates_del,
        has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'TRUNCATE') AS app_rates_trunc,
        has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') AS audit_create,
        has_schema_privilege('praiapay_audit_owner', 'public', 'USAGE') AS audit_usage,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_audit_owner', 'USAGE') AS mig_inherit,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_audit_owner', 'SET') AS mig_set,
        (SELECT COUNT(*)::int FROM pg_catalog.pg_auth_members am
          JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
          JOIN pg_catalog.pg_roles m ON m.oid = am.member
          JOIN pg_catalog.pg_roles g ON g.oid = am.grantor
          WHERE r.rolname = 'praiapay_audit_owner'
            AND m.rolname = '${EXPECTED_PG_IAM_USER}'
            AND g.rolname = '${EXPECTED_PG_IAM_USER}') AS residual_self_grants
    `);
    const postRow = ownerAndPrivsCheck.rows[0];
    assert(
      postRow.mig_tbl_owner === 'praiapay_app' && postRow.pay_tbl_owner === 'praiapay_app',
      'Ownership Preservado (PGlite): schema_migrations e comanda_payment_entries continuam pertencendo a praiapay_app'
    );
    assert(
      postRow.hist_owner === 'praiapay_audit_owner' && postRow.fn_owner === 'praiapay_audit_owner',
      'Migração 019 (PGlite): tabela e função de auditoria pertencem a praiapay_audit_owner'
    );
    assert(
      postRow.rates_owner === EXPECTED_PG_IAM_USER &&
        postRow.rates_public_privs === false &&
        postRow.app_rates_sel === true &&
        postRow.app_rates_ins === true &&
        postRow.app_rates_upd === true &&
        postRow.app_rates_del === false &&
        postRow.app_rates_trunc === false,
      'Taxas (PGlite): kiosk_payment_modality_rates concede apenas SELECT/INSERT/UPDATE a praiapay_app e zero a PUBLIC'
    );
    assert(
      postRow.audit_create === false && postRow.audit_usage === true,
      'Privilégios Temporários (PGlite): praiapay_audit_owner mantém apenas USAGE (CREATE revogado)'
    );
    assert(
      postRow.mig_inherit === false && postRow.mig_set === false && postRow.residual_self_grants === 0,
      'Privilégios Temporários (PGlite): migrador IAM volta a inherit=false/set=false com ZERO linhas residuais em pg_auth_members'
    );

    // 5.5 Limpeza pós-migração executada pelo DBA: revoga CREATE e vínculo temporário em praiapay_app
    await pgHandle.pool.query(`
      REVOKE CREATE ON SCHEMA public FROM "${EXPECTED_PG_IAM_USER}";
      REVOKE praiapay_app FROM "${EXPECTED_PG_IAM_USER}";
    `);
    const cleanupCheck = await pgHandle.pool.query(`
      SELECT
        has_schema_privilege('${EXPECTED_PG_IAM_USER}', 'public', 'CREATE') AS mig_create,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_app', 'MEMBER') AS mig_in_app
    `);
    assert(
      cleanupCheck.rows[0].mig_create === false && cleanupCheck.rows[0].mig_in_app === false,
      'Limpeza DBA (PGlite): migrador IAM fica sem CREATE em public e sem vínculo com praiapay_app após a janela'
    );

    // 5.6 Verifica runtime real de praiapay_app (com CREATEROLE+CREATEDB) em ambas as novas tabelas
    await pgHandle.pool.query(`
      INSERT INTO public.kiosks (id, code, name, beach, city, state, phone, region, total_umbrellas, manager_name, created_at, updated_at)
      VALUES ('k_iam_test', 'KIAM01', 'Quiosque IAM', 'Praia Teste', 'Rio', 'RJ', '21999990000', 'Sudeste', 10, 'Gestor', 1735000000000, 1735000000000);
    `);
    await pgHandle.pool.query(`SET SESSION AUTHORIZATION praiapay_app;`);
    try {
      // Taxas: SELECT ... FOR UPDATE e INSERT ... ON CONFLICT DO UPDATE funcionam; DELETE/TRUNCATE são bloqueados
      await pgHandle.pool.query(`
        INSERT INTO public.kiosk_payment_modality_rates
          (kiosk_id, modality, fee_percentage, updated_by_operator_id, updated_by_name, created_at, updated_at)
        VALUES ('k_iam_test', 'credito', 2.50, 'op_1', 'Admin', 1735000000000, 1735000000000)
        ON CONFLICT (kiosk_id, modality)
        DO UPDATE SET fee_percentage = EXCLUDED.fee_percentage, updated_at = EXCLUDED.updated_at;
      `);
      const forUpdateRes = await pgHandle.pool.query(
        `SELECT fee_percentage FROM public.kiosk_payment_modality_rates WHERE kiosk_id = 'k_iam_test' FOR UPDATE`
      );
      assert(
        forUpdateRes.rows.length === 1 && Number(forUpdateRes.rows[0].fee_percentage) === 2.5,
        'Runtime (PGlite): praiapay_app executa INSERT ON CONFLICT UPDATE e SELECT FOR UPDATE em kiosk_payment_modality_rates'
      );

      let ratesDelDenied = false;
      try {
        await pgHandle.pool.query(`DELETE FROM public.kiosk_payment_modality_rates WHERE kiosk_id = 'k_iam_test'`);
      } catch {
        ratesDelDenied = true;
      }
      let ratesTruncDenied = false;
      try {
        await pgHandle.pool.query(`TRUNCATE TABLE public.kiosk_payment_modality_rates`);
      } catch {
        ratesTruncDenied = true;
      }
      assert(
        ratesDelDenied && ratesTruncDenied,
        'Runtime (PGlite): praiapay_app bloqueado em DELETE e TRUNCATE de kiosk_payment_modality_rates'
      );

      // Histórico financeiro: INSERT/SELECT ok; UPDATE/DELETE/TRUNCATE e ALTER ROLE praiapay_audit_owner bloqueados
      await pgHandle.pool.query(`
        INSERT INTO public.financial_rate_change_history
          (id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage, changed_by_operator_id, changed_by_name, created_at)
        VALUES ('hist_iam_1', 'k_iam_test', 'credito', 2.50, 2.99, 'op_1', 'Admin', 1735000000000);
      `);
      const readRes = await pgHandle.pool.query(`SELECT id FROM public.financial_rate_change_history WHERE id = 'hist_iam_1'`);
      assert(readRes.rows.length === 1, 'Auditoria (PGlite): praiapay_app consegue INSERT e SELECT no histórico financeiro');

      let updDenied = false;
      try {
        await pgHandle.pool.query(`UPDATE public.financial_rate_change_history SET new_fee_percentage = 0 WHERE id = 'hist_iam_1'`);
      } catch {
        updDenied = true;
      }
      let delDenied = false;
      try {
        await pgHandle.pool.query(`DELETE FROM public.financial_rate_change_history WHERE id = 'hist_iam_1'`);
      } catch {
        delDenied = true;
      }
      let truncDenied = false;
      try {
        await pgHandle.pool.query(`TRUNCATE TABLE public.financial_rate_change_history`);
      } catch {
        truncDenied = true;
      }
      let alterOwnerDenied = false;
      try {
        await pgHandle.pool.query(`ALTER ROLE praiapay_audit_owner LOGIN`);
      } catch {
        alterOwnerDenied = true;
      }
      assert(updDenied && delDenied && truncDenied, 'Auditoria (PGlite): praiapay_app bloqueado em UPDATE, DELETE e TRUNCATE');
      assert(alterOwnerDenied, 'Auditoria PG18 (PGlite): praiapay_app mesmo com CREATEROLE não consegue ALTER ROLE praiapay_audit_owner LOGIN');
    } finally {
      await pgHandle.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    // 5.7 Mesmo postgres/DBA sem manutenção explícita é bloqueado pelo trigger
    let dbaDelBlocked = false;
    try {
      await pgHandle.pool.query(`DELETE FROM public.financial_rate_change_history WHERE id = 'hist_iam_1'`);
    } catch (err: any) {
      dbaDelBlocked = String(err?.message || err).includes('imutável');
    }
    assert(dbaDelBlocked, 'Auditoria (PGlite): DELETE sem praiapay.allow_audit_maintenance=on é bloqueado mesmo para postgres');

    // 5.8 Reexecução repetida após limpeza (SEM CREATE em public e SEM vínculo em praiapay_app)
    //     Concede apenas SELECT em schema_migrations (privilégio mínimo permanente para --status / no-op)
    await pgHandle.pool.query(`GRANT SELECT ON public.schema_migrations TO "${EXPECTED_PG_IAM_USER}";`);
    await pgHandle.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    try {
      const rerunNoCreate = await runPendingMigrations(pgHandle.pool, mig019OnlyDir);
      assert(
        rerunNoCreate.applied.length === 0 && rerunNoCreate.skipped.includes('019_financial_module_and_cash_modality'),
        'Idempotência (PGlite): runPendingMigrations repetido passa SEM CREATE em public e SEM membership em praiapay_app'
      );
    } finally {
      await pgHandle.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    // Reexecução SQL direta (fora do migrador) executa backfill UPDATE em comanda_payment_entries;
    // exige apenas membership temporária em praiapay_app (INHERIT TRUE, SET FALSE), ainda SEM CREATE em public.
    await pgHandle.pool.query(`GRANT praiapay_app TO "${EXPECTED_PG_IAM_USER}" WITH INHERIT TRUE, SET FALSE;`);
    await pgHandle.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    try {
      await pgHandle.pool.query(migration019Sql);
      assert(true, 'Idempotência (PGlite): reexecução SQL direta da 019 passa SEM CREATE em public e sem inconsistências');
    } finally {
      await pgHandle.pool.query(`SET SESSION AUTHORIZATION postgres;`);
      await pgHandle.pool.query(`REVOKE praiapay_app FROM "${EXPECTED_PG_IAM_USER}";`);
    }
    const postRerunCheck = await pgHandle.pool.query(`
      SELECT
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_app', 'MEMBER') AS mig_in_app,
        has_schema_privilege('${EXPECTED_PG_IAM_USER}', 'public', 'CREATE') AS mig_create,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_audit_owner', 'USAGE') AS mig_inherit,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_audit_owner', 'SET') AS mig_set,
        (SELECT COUNT(*)::int FROM pg_catalog.pg_auth_members am
          JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
          JOIN pg_catalog.pg_roles m ON m.oid = am.member
          JOIN pg_catalog.pg_roles g ON g.oid = am.grantor
          WHERE r.rolname = 'praiapay_audit_owner'
            AND m.rolname = '${EXPECTED_PG_IAM_USER}'
            AND g.rolname = '${EXPECTED_PG_IAM_USER}') AS residual_self_grants
    `);
    const pr = postRerunCheck.rows[0];
    assert(
      pr.mig_in_app === false &&
        pr.mig_create === false &&
        pr.mig_inherit === false &&
        pr.mig_set === false &&
        pr.residual_self_grants === 0,
      'Idempotência (PGlite): zero privilégios temporários ou linhas residuais após reexecução'
    );
  } finally {
    await pgHandle.cleanup();
    fs.rmSync(baseMigrationsDir, { recursive: true, force: true });
    fs.rmSync(mig019OnlyDir, { recursive: true, force: true });
  }

  console.log('\n--- Bloco 6: Opção A Cloud SQL PG 18 (Runbooks DBA + Migrador ZERO CREATE/WITH GRANT OPTION/ADMIN OPTION) ---');

  const optABaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-opta-base-'));
  const optA019Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-opta-019-'));
  const optAPg = await createIsolatedTempPostgresPool();
  try {
    const allSqlFiles = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const f of allSqlFiles) {
      if (f === '019_financial_module_and_cash_modality.sql') {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(optA019Dir, f));
      } else {
        fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(optABaseDir, f));
      }
    }

    await runPendingMigrations(optAPg.pool, optABaseDir);

    const runbookPrepareSql = fs.readFileSync(
      path.resolve(process.cwd(), 'src/db/runbooks/019_dba_prepare_cloudsql_pg18.sql'),
      'utf-8'
    );
    const runbookCleanupSql = fs.readFileSync(
      path.resolve(process.cwd(), 'src/db/runbooks/019_dba_cleanup_cloudsql_pg18.sql'),
      'utf-8'
    );
    const migration019Sql = fs.readFileSync(
      path.join(MIGRATIONS_DIR, '019_financial_module_and_cash_modality.sql'),
      'utf-8'
    );

    // Simula exatamente o Cloud SQL PostgreSQL 18 confirmado:
    // - `cs_postgres` NÃO é SUPERUSER, possui CREATEROLE e é membro de `pg_database_owner` (via ownership do banco).
    // - `praiapay_app` possui CREATEROLE + CREATEDB e é dona de schema_migrations, comanda_payment_entries, kiosks, closed_comanda_receipts.
    // - `praiapay-migrator@...iam` não tem SUPERUSER, CREATEROLE, CREATEDB, CREATE, WITH GRANT OPTION nem ADMIN OPTION.
    const currentDbRes = await optAPg.pool.query('SELECT current_database() AS db');
    const currentDbName = String(currentDbRes.rows[0].db);
    await optAPg.pool.query(`
      CREATE ROLE cloudsqlsuperuser NOLOGIN NOSUPERUSER CREATEDB CREATEROLE;
      CREATE ROLE cs_postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE IN ROLE cloudsqlsuperuser;
      CREATE ROLE praiapay_app LOGIN NOSUPERUSER CREATEDB CREATEROLE;
      CREATE ROLE "${EXPECTED_PG_IAM_USER}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      GRANT USAGE ON SCHEMA public TO praiapay_app;
      GRANT USAGE ON SCHEMA public TO "${EXPECTED_PG_IAM_USER}";
      GRANT CREATE ON SCHEMA public TO cloudsqlsuperuser;
      ALTER DATABASE "${currentDbName}" OWNER TO cloudsqlsuperuser;
      ALTER TABLE public.schema_migrations OWNER TO praiapay_app;
      ALTER TABLE public.comanda_payment_entries OWNER TO praiapay_app;
      ALTER TABLE public.kiosks OWNER TO praiapay_app;
      ALTER TABLE public.closed_comanda_receipts OWNER TO praiapay_app;
      GRANT praiapay_app TO cs_postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
    `);

    // 6.0 Cenário real Cloud SQL PG 18: cs_postgres NÃO possui REFERENCES em kiosks nem em closed_comanda_receipts
    const noRefRes = await optAPg.pool.query(`
      SELECT
        has_any_column_privilege('cs_postgres', 'public.kiosks', 'REFERENCES') AS cs_kiosks_ref,
        has_any_column_privilege('cs_postgres', 'public.closed_comanda_receipts', 'REFERENCES') AS cs_receipts_ref
    `);
    assert(
      noRefRes.rows[0].cs_kiosks_ref === false && noRefRes.rows[0].cs_receipts_ref === false,
      'Opção A Cenário Real (PGlite): cs_postgres inicia sem REFERENCES em public.kiosks e public.closed_comanda_receipts'
    );

    let missingRefErr = '';
    await optAPg.pool.query(`SET SESSION AUTHORIZATION cs_postgres;`);
    try {
      await optAPg.pool.query(runbookPrepareSql);
    } catch (err: any) {
      missingRefErr = String(err?.message || err);
      await optAPg.pool.query(`ROLLBACK;`);
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }
    assert(
      /REFERENCES em public\.kiosks\(id\)/i.test(missingRefErr),
      'Opção A Fail-Fast (PGlite): runbook DBA falha explicitamente quando cs_postgres não possui REFERENCES (id) em public.kiosks'
    );

    // 6.1 Etapa 1A (praiapay_app concede APENAS REFERENCES (id) em kiosks) -> Etapa 1B (cs_postgres executa runbook) -> Etapa 1C (revogação IMEDIATA)
    await optAPg.pool.query(`SET SESSION AUTHORIZATION praiapay_app;`);
    try {
      await optAPg.pool.query(`GRANT REFERENCES (id) ON TABLE public.kiosks TO cs_postgres;`);
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    const colOnlyRefRes = await optAPg.pool.query(`
      SELECT
        has_table_privilege('cs_postgres', 'public.kiosks', 'REFERENCES') AS tbl_ref,
        has_column_privilege('cs_postgres', 'public.kiosks', 'id', 'REFERENCES') AS id_ref,
        has_table_privilege('cs_postgres', 'public.kiosks', 'SELECT') AS tbl_sel,
        has_any_column_privilege('cs_postgres', 'public.closed_comanda_receipts', 'REFERENCES') AS receipts_ref
    `);
    assert(
      colOnlyRefRes.rows[0].tbl_ref === false &&
        colOnlyRefRes.rows[0].id_ref === true &&
        colOnlyRefRes.rows[0].tbl_sel === false &&
        colOnlyRefRes.rows[0].receipts_ref === false,
      'Opção A Etapa 1A (PGlite): apenas REFERENCES (id) em public.kiosks concedido (sem table-level, sem SELECT, sem closed_comanda_receipts)'
    );

    await optAPg.pool.query(`SET SESSION AUTHORIZATION cs_postgres;`);
    try {
      await optAPg.pool.query(runbookPrepareSql);
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    // Etapa 1C: revogação IMEDIATA de REFERENCES (id) ANTES da Etapa 2
    await optAPg.pool.query(`SET SESSION AUTHORIZATION praiapay_app;`);
    try {
      await optAPg.pool.query(`REVOKE REFERENCES (id) ON TABLE public.kiosks FROM cs_postgres;`);
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    const afterPrepRes = await optAPg.pool.query(`
      SELECT
        pg_has_role('cs_postgres', 'pg_database_owner', 'MEMBER') AS cs_is_db_owner,
        has_any_column_privilege('cs_postgres', 'public.kiosks', 'REFERENCES') AS cs_kiosks_ref,
        has_any_column_privilege('cs_postgres', 'public.closed_comanda_receipts', 'REFERENCES') AS cs_receipts_ref,
        has_any_column_privilege('praiapay_audit_owner', 'public.kiosks', 'REFERENCES') AS audit_kiosks_ref,
        EXISTS (
          SELECT 1
          FROM pg_catalog.pg_class c
          CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) racl
          JOIN pg_catalog.pg_roles r ON r.rolname = '${EXPECTED_PG_IAM_USER}'
          WHERE c.oid = 'public.kiosks'::regclass
            AND racl.grantee = r.oid
            AND racl.privilege_type = 'REFERENCES'
        ) OR EXISTS (
          SELECT 1
          FROM pg_catalog.pg_attribute a
          CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) aacl
          JOIN pg_catalog.pg_roles r ON r.rolname = '${EXPECTED_PG_IAM_USER}'
          WHERE a.attrelid = 'public.kiosks'::regclass
            AND a.attnum > 0 AND NOT a.attisdropped
            AND aacl.grantee = r.oid
            AND aacl.privilege_type = 'REFERENCES'
        ) AS mig_direct_kiosks_ref,
        has_schema_privilege('${EXPECTED_PG_IAM_USER}', 'public', 'CREATE') AS mig_create,
        COALESCE((
          SELECT bool_or(acl.is_grantable)
          FROM pg_catalog.pg_namespace n
          CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) acl
          JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
          WHERE n.nspname = 'public'
            AND r.rolname = '${EXPECTED_PG_IAM_USER}'
            AND acl.privilege_type = 'CREATE'
        ), false) AS mig_create_grantable,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_audit_owner', 'MEMBER') AS mig_in_audit,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_app', 'USAGE') AS mig_inh_app,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_app', 'SET') AS mig_set_app,
        has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') AS audit_create,
        has_schema_privilege('praiapay_audit_owner', 'public', 'USAGE') AS audit_usage,
        pg_has_role('cs_postgres', 'praiapay_audit_owner', 'USAGE') AS cs_inh_audit,
        pg_has_role('cs_postgres', 'praiapay_audit_owner', 'SET') AS cs_set_audit,
        (SELECT COUNT(*)::int FROM pg_catalog.pg_auth_members am
          JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
          JOIN pg_catalog.pg_roles m ON m.oid = am.member
          JOIN pg_catalog.pg_roles g ON g.oid = am.grantor
          WHERE r.rolname = 'praiapay_audit_owner'
            AND m.rolname = 'cs_postgres'
            AND g.rolname = 'cs_postgres') AS cs_residual_self_grants
    `);
    const ap = afterPrepRes.rows[0];
    assert(
      ap.cs_is_db_owner === true &&
        ap.cs_kiosks_ref === false &&
        ap.cs_receipts_ref === false &&
        ap.audit_kiosks_ref === false &&
        ap.mig_direct_kiosks_ref === false &&
        ap.mig_create === true &&
        ap.mig_create_grantable === false &&
        ap.mig_in_audit === false &&
        ap.mig_inh_app === true &&
        ap.mig_set_app === false &&
        ap.audit_create === false &&
        ap.audit_usage === true &&
        ap.cs_inh_audit === false &&
        ap.cs_set_audit === false &&
        ap.cs_residual_self_grants === 0,
      'Opção A Etapa 1B+1C (PGlite): runbook DBA não-SUPERUSER executa com REFERENCES (id) temporário, zero resíduos após 1C (zero direto no migrador) e apenas CREATE simples sem WITH GRANT OPTION'
    );

    // 6.2 Etapa 2 — Executa migration 019 como migrador IAM (ZERO REFERENCES em cs_postgres/audit_owner, CREATE simples temporário, ZERO WITH GRANT OPTION, ZERO ADMIN OPTION)
    await optAPg.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    try {
      const optARun = await runPendingMigrations(optAPg.pool, optA019Dir);
      assert(
        optARun.applied.includes('019_financial_module_and_cash_modality'),
        'Opção A Etapa 2 (PGlite): migrador IAM aplica 019 sem REFERENCES residual, com CREATE simples temporário, SEM WITH GRANT OPTION e SEM ADMIN OPTION'
      );
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    // 6.2b Valida TODAS as 4 FKs financeiras (RESTRICT, validadas e apontando para tabelas/colunas exatas) e enforcement runtime após revogação
    const fksRes = await optAPg.pool.query(`
      SELECT
        cl.relname AS tbl,
        c.conname,
        c.confdeltype,
        c.convalidated,
        rcl.relname AS ref_tbl,
        ARRAY(
          SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
          ORDER BY u.ord
        ) AS cols,
        ARRAY(
          SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum
          ORDER BY u.ord
        ) AS ref_cols
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class cl ON cl.oid = c.conrelid
      JOIN pg_catalog.pg_class rcl ON rcl.oid = c.confrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = 'public'
        AND c.contype = 'f'
        AND c.conname IN (
          'fk_comanda_payment_entries_kiosk_restrict',
          'fk_comanda_payment_entries_receipt_restrict',
          'fk_kiosk_payment_modality_rates_kiosk_restrict',
          'fk_financial_rate_hist_kiosk_restrict'
        )
      ORDER BY c.conname
    `);
    assert(
      fksRes.rows.length === 4 &&
        fksRes.rows.every((r: any) => r.confdeltype === 'r' && r.convalidated === true),
      'Opção A FKs (PGlite): todas as 4 FKs financeiras estão criadas, validadas e com ON DELETE RESTRICT'
    );

    await optAPg.pool.query(`SET SESSION AUTHORIZATION praiapay_app;`);
    try {
      await optAPg.pool.query(
        `INSERT INTO public.kiosks (id, code, name, beach, city, state, phone, region, total_umbrellas, manager_name, created_at, updated_at) VALUES ('k_opta_fk', 'KOPTA', 'Quiosque FK', 'Praia Teste', 'Rio', 'RJ', '21999990001', 'Sudeste', 10, 'Gestor', 1000, 1000)`
      );
      await optAPg.pool.query(
        `INSERT INTO public.financial_rate_change_history (id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage, created_at) VALUES ('h_opta_fk', 'k_opta_fk', 'credito', 0, 2.50, 1000)`
      );
      let orphanCode = '';
      try {
        await optAPg.pool.query(
          `INSERT INTO public.financial_rate_change_history (id, kiosk_id, modality, previous_fee_percentage, new_fee_percentage, created_at) VALUES ('h_opta_orphan', 'k_missing', 'credito', 0, 2.50, 1000)`
        );
      } catch (err: any) {
        orphanCode = String(err?.code || '');
      }
      let deleteCode = '';
      try {
        await optAPg.pool.query(`DELETE FROM public.kiosks WHERE id = 'k_opta_fk'`);
      } catch (err: any) {
        deleteCode = String(err?.code || '');
      }
      assert(
        orphanCode === '23503' && (deleteCode === '23001' || deleteCode === '23503'),
        `Opção A Runtime FK (PGlite): mesmo após revogar REFERENCES (id), FK bloqueia órfão (${orphanCode}) e impede DELETE de quiosque com histórico (${deleteCode})`
      );
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    // 6.3 Etapa 3 — Executa o runbook REAL de limpeza DBA como `cs_postgres`
    await optAPg.pool.query(`SET SESSION AUTHORIZATION cs_postgres;`);
    try {
      await optAPg.pool.query(runbookCleanupSql);
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    const afterCleanupRes = await optAPg.pool.query(`
      SELECT
        (SELECT r.rolname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
          WHERE c.oid = 'public.schema_migrations'::regclass) AS mig_tbl_owner,
        (SELECT r.rolname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
          WHERE c.oid = 'public.comanda_payment_entries'::regclass) AS pay_tbl_owner,
        (SELECT r.rolname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
          WHERE c.oid = 'public.financial_rate_change_history'::regclass) AS hist_owner,
        has_schema_privilege('${EXPECTED_PG_IAM_USER}', 'public', 'CREATE') AS mig_create,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_app', 'MEMBER') AS mig_in_app,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_audit_owner', 'MEMBER') AS mig_in_audit,
        has_any_column_privilege('cs_postgres', 'public.kiosks', 'REFERENCES') AS cs_kiosks_ref,
        has_any_column_privilege('cs_postgres', 'public.closed_comanda_receipts', 'REFERENCES') AS cs_receipts_ref,
        has_any_column_privilege('praiapay_audit_owner', 'public.kiosks', 'REFERENCES') AS audit_kiosks_ref,
        has_any_column_privilege('${EXPECTED_PG_IAM_USER}', 'public.kiosks', 'REFERENCES') AS mig_kiosks_ref,
        has_any_column_privilege('${EXPECTED_PG_IAM_USER}', 'public.closed_comanda_receipts', 'REFERENCES') AS mig_receipts_ref,
        has_schema_privilege('praiapay_audit_owner', 'public', 'CREATE') AS audit_create,
        has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'SELECT') AS app_rates_sel,
        has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'INSERT') AS app_rates_ins,
        has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'UPDATE') AS app_rates_upd,
        has_table_privilege('praiapay_app', 'public.kiosk_payment_modality_rates', 'DELETE') AS app_rates_del,
        has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'SELECT') AS app_hist_sel,
        has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'INSERT') AS app_hist_ins,
        has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'UPDATE') AS app_hist_upd,
        has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'DELETE') AS app_hist_del,
        has_table_privilege('praiapay_app', 'public.financial_rate_change_history', 'TRUNCATE') AS app_hist_trunc
    `);
    const ac = afterCleanupRes.rows[0];
    assert(
      ac.mig_tbl_owner === 'praiapay_app' &&
        ac.pay_tbl_owner === 'praiapay_app' &&
        ac.hist_owner === 'praiapay_audit_owner' &&
        ac.mig_create === false &&
        ac.mig_in_app === false &&
        ac.mig_in_audit === false &&
        ac.cs_kiosks_ref === false &&
        ac.cs_receipts_ref === false &&
        ac.audit_kiosks_ref === false &&
        ac.mig_kiosks_ref === false &&
        ac.mig_receipts_ref === false &&
        ac.audit_create === false &&
        ac.app_rates_sel === true &&
        ac.app_rates_ins === true &&
        ac.app_rates_upd === true &&
        ac.app_rates_del === false &&
        ac.app_hist_sel === true &&
        ac.app_hist_ins === true &&
        ac.app_hist_upd === false &&
        ac.app_hist_del === false &&
        ac.app_hist_trunc === false,
      'Opção A Etapa 3 (PGlite): limpeza DBA deixa ownership preservado, ACLs mínimas e zero privilégios temporários (incluindo REFERENCES)'
    );

    // 6.4 Fail-closed: se houver violação de privilégio em auditoria, migrador sem ADMIN OPTION bloqueia e faz rollback
    await optAPg.pool.query(`GRANT UPDATE ON TABLE public.financial_rate_change_history TO praiapay_app;`);
    await optAPg.pool.query(`GRANT praiapay_app TO "${EXPECTED_PG_IAM_USER}" WITH INHERIT TRUE, SET FALSE;`);
    let tamperedBlocked = false;
    await optAPg.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    try {
      await optAPg.pool.query(migration019Sql);
    } catch (err: any) {
      tamperedBlocked = /não possui ADMIN OPTION sobre praiapay_audit_owner/i.test(String(err?.message || err));
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
      await optAPg.pool.query(`REVOKE praiapay_app FROM "${EXPECTED_PG_IAM_USER}";`);
      await optAPg.pool.query(`REVOKE UPDATE ON TABLE public.financial_rate_change_history FROM praiapay_app;`);
    }
    assert(
      tamperedBlocked,
      'Opção A Fail-Closed (PGlite): migrador sem ADMIN OPTION rejeita estado de auditoria adulterado (UPDATE concedido a praiapay_app)'
    );

    // 6.5 Idempotência: reexecução direta da 019 com ZERO CREATE e runPendingMigrations após limpeza
    await optAPg.pool.query(`GRANT praiapay_app TO "${EXPECTED_PG_IAM_USER}" WITH INHERIT TRUE, SET FALSE;`);
    await optAPg.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    try {
      await optAPg.pool.query(migration019Sql);
      assert(
        true,
        'Opção A Idempotência (PGlite): 2ª execução direta da 019 passa com ZERO CREATE, ZERO WITH GRANT OPTION e ZERO ADMIN OPTION'
      );
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
      await optAPg.pool.query(`REVOKE praiapay_app FROM "${EXPECTED_PG_IAM_USER}";`);
    }

    await optAPg.pool.query(`GRANT SELECT ON public.schema_migrations TO "${EXPECTED_PG_IAM_USER}";`);
    await optAPg.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    try {
      const optARerun = await runPendingMigrations(optAPg.pool, optA019Dir);
      assert(
        optARerun.applied.length === 0 && optARerun.skipped.includes('019_financial_module_and_cash_modality'),
        'Opção A Idempotência (PGlite): runPendingMigrations repetido passa sem CREATE, sem praiapay_app e sem ADMIN OPTION (apenas SELECT em schema_migrations)'
      );
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    // 6.6 Idempotência dos runbooks DBA SEM REFERENCES (id) + detecção fail-closed de resíduo da Etapa 1C
    await optAPg.pool.query(`SET SESSION AUTHORIZATION cs_postgres;`);
    try {
      await optAPg.pool.query(runbookPrepareSql);
      await optAPg.pool.query(runbookCleanupSql);
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }
    assert(true, 'Opção A Idempotência (PGlite): reexecução dos runbooks DBA funciona sem REFERENCES (id) em public.kiosks');

    // Simula esquecimento da Etapa 1C e confirma que cleanup detecta o resíduo e revoga migrador IAM mesmo assim
    await optAPg.pool.query(`SET SESSION AUTHORIZATION praiapay_app;`);
    await optAPg.pool.query(`GRANT REFERENCES (id) ON TABLE public.kiosks TO cs_postgres;`);
    await optAPg.pool.query(`SET SESSION AUTHORIZATION cs_postgres;`);
    await optAPg.pool.query(`GRANT praiapay_app TO "${EXPECTED_PG_IAM_USER}" WITH INHERIT TRUE, SET FALSE;`);
    await optAPg.pool.query(`GRANT CREATE ON SCHEMA public TO "${EXPECTED_PG_IAM_USER}";`);
    let cleanupDetectedRef = false;
    try {
      await optAPg.pool.query(runbookCleanupSql);
    } catch (err: any) {
      cleanupDetectedRef = /Resíduo detectado \(Etapa 1C pendente\)/i.test(String(err?.message || err));
    } finally {
      await optAPg.pool.query(`SET SESSION AUTHORIZATION praiapay_app;`);
      await optAPg.pool.query(`REVOKE REFERENCES (id) ON TABLE public.kiosks FROM cs_postgres;`);
      await optAPg.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }
    const postPartialCleanup = await optAPg.pool.query(`
      SELECT
        has_schema_privilege('${EXPECTED_PG_IAM_USER}', 'public', 'CREATE') AS mig_create,
        pg_has_role('${EXPECTED_PG_IAM_USER}', 'praiapay_app', 'MEMBER') AS mig_in_app,
        has_any_column_privilege('cs_postgres', 'public.kiosks', 'REFERENCES') AS cs_kiosks_ref
    `);
    assert(
      cleanupDetectedRef &&
        postPartialCleanup.rows[0].mig_create === false &&
        postPartialCleanup.rows[0].mig_in_app === false &&
        postPartialCleanup.rows[0].cs_kiosks_ref === false,
      'Opção A Cleanup Fail-Closed (PGlite): detecta REFERENCES (id) pendente da Etapa 1C e revoga temporários do migrador IAM mesmo assim'
    );
  } finally {
    await optAPg.cleanup();
    fs.rmSync(optABaseDir, { recursive: true, force: true });
    fs.rmSync(optA019Dir, { recursive: true, force: true });
  }

  console.log(`\n🎉 TODOS OS ${passed} TESTES DE AUTENTICAÇÃO IAM PASSARAM COM SUCESSO!`);
}

runTests().catch((err) => {
  console.error('\n💥 FALHA NA SUÍTE IAM:', err);
  process.exit(1);
});
