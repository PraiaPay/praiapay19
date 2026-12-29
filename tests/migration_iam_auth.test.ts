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
    const provider = new CloudSqlIamTokenProvider({
      now: () => now,
      refreshSkewMs: 5 * 60 * 1000,
      fallbackTtlMs: 50 * 60 * 1000,
      fetcher: async () => {
        calls += 1;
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

    // Invalidação explícita descarta token da memória
    provider.invalidate();
    assert(provider.getStatus().hasCachedToken === false, 'Token Cache: invalidate() limpa token da memória');

    const tAfterInvalidate = await provider.getToken();
    assert(
      tAfterInvalidate === 'ya29.token_v3' && calls === 3,
      'Token Cache: gera novo token após invalidate()'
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
    const redacted = redactSensitiveMigrationOutput('postgresql://u:SUPER_SECRET@127.0.0.1:5432/db token=abc123');
    assert(
      !redacted.includes('SUPER_SECRET') && !redacted.includes('abc123'),
      'Sanitização: mascara senha de URL PostgreSQL e token='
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

    // Cria roles simulando produção: praiapay_app (restrita) e usuário IAM migrador exato
    await pgHandle.pool.query(`
      CREATE ROLE praiapay_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      CREATE ROLE "${EXPECTED_PG_IAM_USER}" LOGIN NOSUPERUSER NOCREATEDB CREATEROLE;
      GRANT USAGE, CREATE ON SCHEMA public TO "${EXPECTED_PG_IAM_USER}" WITH GRANT OPTION;
      ALTER TABLE public.kiosks OWNER TO "${EXPECTED_PG_IAM_USER}";
      ALTER TABLE public.closed_comanda_receipts OWNER TO "${EXPECTED_PG_IAM_USER}";
      ALTER TABLE public.comanda_payment_entries OWNER TO "${EXPECTED_PG_IAM_USER}";
      GRANT SELECT, INSERT, UPDATE ON public.schema_migrations TO "${EXPECTED_PG_IAM_USER}";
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
      appBlocked = /não pode ser executada pelo usuário restrito/i.test(appBlockedMsg) &&
        appBlockedMsg.includes('praiapay_app');
    } finally {
      await pgHandle.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }
    assert(
      appBlocked,
      `Guarda 019 (PGlite): current_user/session_user = praiapay_app permanece bloqueado`
    );

    // 5.2 Usuário IAM migrador exato (com hífen, @ e .iam) aplica 019 com sucesso
    await pgHandle.pool.query(`
      ALTER TABLE public.schema_migrations OWNER TO "${EXPECTED_PG_IAM_USER}";
    `);
    await pgHandle.pool.query(`SET SESSION AUTHORIZATION "${EXPECTED_PG_IAM_USER}";`);
    try {
      const iamRun = await runPendingMigrations(pgHandle.pool, mig019OnlyDir);
      assert(
        iamRun.applied.includes('019_financial_module_and_cash_modality'),
        `Migração 019 (PGlite): usuário IAM "${EXPECTED_PG_IAM_USER}" aplica 019 com sucesso`
      );
    } finally {
      await pgHandle.pool.query(`SET SESSION AUTHORIZATION postgres;`);
    }

    const ownerCheck = await pgHandle.pool.query(`
      SELECT r.rolname
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.financial_rate_change_history'::regclass
    `);
    assert(
      ownerCheck.rows[0]?.rolname === 'praiapay_audit_owner',
      'Migração 019 (PGlite): financial_rate_change_history pertence a praiapay_audit_owner após execução pelo usuário IAM'
    );
  } finally {
    await pgHandle.cleanup();
    fs.rmSync(baseMigrationsDir, { recursive: true, force: true });
    fs.rmSync(mig019OnlyDir, { recursive: true, force: true });
  }

  console.log(`\n🎉 TODOS OS ${passed} TESTES DE AUTENTICAÇÃO IAM PASSARAM COM SUCESSO!`);
}

runTests().catch((err) => {
  console.error('\n💥 FALHA NA SUÍTE IAM:', err);
  process.exit(1);
});
