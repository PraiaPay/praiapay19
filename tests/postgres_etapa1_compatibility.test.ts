/**
 * PRAIAPAY — Suíte Completa de Testes de Compatibilidade PostgreSQL (Etapa 1)
 *
 * Executa em motor PostgreSQL temporário e isolado (@electric-sql/pglite em diretório tmp),
 * sem alterar o banco oficial SQLite (.data/praiapay_operations.sqlite).
 *
 * Cobre:
 * 1. Configuração PostgreSQL (Cloud SQL Unix socket, TCP com SSL, DATABASE_URL, fail-fast)
 * 2. Migrações SQL 001–009, idempotência e validação das 14 novas tabelas e colunas estendidas
 * 3. Integridade referencial (chaves estrangeiras), índice parcial único e rollback transacional
 * 4. Todos os 18 novos métodos de PostgresOperationsStorage + paridade completa com SQLite
 * 5. Isolamento rigoroso entre quiosques (multi-tenant)
 */

import './helpers/isolatedTestDb.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedTempPostgresPool } from './helpers/pglitePool.js';
import {
  PostgresOperationsStorage,
} from '../src/server/storage/PostgresOperationsStorage.js';
import { PostgresVerificationStorage } from '../src/server/storage/PostgresVerificationStorage.js';
import { OperationsStorageFactory } from '../src/server/storage/storageFactory.js';
import { VerificationStorageFactory } from '../src/server/storage/verificationStorageFactory.js';
import {
  hasPostgresEnvConfig,
  inspectPostgresPoolConfig,
  resolvePostgresPoolConfig,
} from '../src/server/storage/postgresConfig.js';
import { checkSchemaReady, runPendingMigrations } from '../src/db/migrator.js';
import { resolveMigrationPoolConfig } from '../src/db/runMigrations.js';
import { applyManagedPostgresBootstrapDefault } from '../server.js';
import type { KioskProfile } from '../src/data/kiosksData.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let passedCount = 0;

function assert(condition: boolean, testName: string) {
  if (!condition) {
    console.error(`❌ FALHA: ${testName}`);
    throw new Error(`Test failed: ${testName}`);
  }
  passedCount++;
  console.log(`✅ SUCESSO: ${testName}`);
}

async function runTests() {
  console.log('==================================================================');
  console.log('PRAIAPAY — TESTES DE COMPATIBILIDADE POSTGRESQL (ETAPA 1)');
  console.log('==================================================================\n');

  // ==========================================================================
  // BLOCO 1: CONFIGURAÇÃO POSTGRESQL (CLOUD SQL SOCKET, TCP+SSL, FACTORIES)
  // ==========================================================================
  console.log('--- Bloco 1: Configuração PostgreSQL (Cloud SQL Socket, TCP + SSL, Factories) ---');

  // 1.1 Cloud SQL Unix Socket via INSTANCE_CONNECTION_NAME
  {
    const envSocket: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      INSTANCE_CONNECTION_NAME: 'praiapay-prod:southamerica-east1:praiapay-pg',
      DB_USER: 'praiapay_app',
      DB_PASSWORD: 'secret_pg_password',
      DB_NAME: 'praiapay_db',
    };
    assert(hasPostgresEnvConfig(envSocket), 'Config Socket: hasPostgresEnvConfig reconhece INSTANCE_CONNECTION_NAME');
    const resolved = inspectPostgresPoolConfig(undefined, envSocket);
    assert(resolved.mode === 'cloud_sql_socket', 'Config Socket: Modo cloud_sql_socket selecionado');
    assert(resolved.isUnixSocket === true, 'Config Socket: Identifica socket Unix');
    assert(
      resolved.poolConfig.host === '/cloudsql/praiapay-prod:southamerica-east1:praiapay-pg',
      'Config Socket: Define host /cloudsql/projeto:regiao:instancia'
    );
    assert(resolved.poolConfig.ssl === false, 'Config Socket: SSL desabilitado no túnel Unix socket (já cifrado pelo Proxy)');
    assert(resolved.poolConfig.database === 'praiapay_db', 'Config Socket: Preserva DB_NAME');
  }

  // 1.2 Socket customizado com CLOUD_SQL_SOCKET_DIR
  {
    const envCustomSocket: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      INSTANCE_CONNECTION_NAME: 'proj:reg:inst',
      CLOUD_SQL_SOCKET_DIR: '/var/run/cloudsql/',
      DB_USER: 'u',
      DB_PASS: 'p',
      DB_NAME: 'db',
    };
    const resolved = inspectPostgresPoolConfig(undefined, envCustomSocket);
    assert(
      resolved.poolConfig.host === '/var/run/cloudsql/proj:reg:inst',
      'Config Socket Custom: Suporta CLOUD_SQL_SOCKET_DIR e DB_PASS'
    );
  }

  // 1.3 DATABASE_URL com ?host=/cloudsql/...
  {
    const urlSocket = 'postgresql://user:pass@/praiapay?host=/cloudsql/proj:southamerica-east1:inst';
    const resolved = inspectPostgresPoolConfig(urlSocket, { NODE_ENV: 'production' });
    assert(resolved.mode === 'cloud_sql_socket', 'Config URL Socket: Reconhece ?host=/cloudsql/...');
    assert(resolved.isUnixSocket === true, 'Config URL Socket: Marca isUnixSocket=true');
    assert(resolved.poolConfig.host === '/cloudsql/proj:southamerica-east1:inst', 'Config URL Socket: Extrai caminho do socket');
    assert(resolved.poolConfig.database === 'praiapay', 'Config URL Socket: Extrai nome do banco');
    assert(resolved.poolConfig.ssl === false, 'Config URL Socket: SSL desativado para socket Unix');
  }

  // 1.4 TCP remoto via DB_HOST em produção (SSL ativado automaticamente) e com DB_SSL_REJECT_UNAUTHORIZED=false
  {
    const envTcpProd: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      DB_HOST: '10.120.0.15',
      DB_PORT: '5433',
      DB_USER: 'app',
      DB_PASSWORD: 'pw',
      DB_NAME: 'praiapay',
    };
    const resolvedDefaultSsl = inspectPostgresPoolConfig(undefined, envTcpProd);
    assert(resolvedDefaultSsl.mode === 'tcp_host', 'Config TCP Prod: Seleciona tcp_host');
    assert(resolvedDefaultSsl.sslEnabled === true, 'Config TCP Prod: Ativa SSL automaticamente para host remoto em produção');
    assert(
      typeof resolvedDefaultSsl.poolConfig.ssl === 'object' &&
        (resolvedDefaultSsl.poolConfig.ssl as any).rejectUnauthorized === true,
      'Config TCP Prod: SSL exige verificação de certificado por padrão'
    );

    const envTcpNoVerify: NodeJS.ProcessEnv = {
      ...envTcpProd,
      DB_SSL: 'true',
      DB_SSL_REJECT_UNAUTHORIZED: 'false',
      DB_SSL_CA: '-----BEGIN CERTIFICATE-----\\nTESTCA\\n-----END CERTIFICATE-----',
    };
    const resolvedCustomSsl = resolvePostgresPoolConfig(undefined, envTcpNoVerify);
    assert(
      typeof resolvedCustomSsl.ssl === 'object' &&
        (resolvedCustomSsl.ssl as any).rejectUnauthorized === false &&
        String((resolvedCustomSsl.ssl as any).ca).includes('\nTESTCA\n'),
      'Config TCP SSL: Suporta DB_SSL_REJECT_UNAUTHORIZED=false e DB_SSL_CA com \\n expandido'
    );
  }

  // 1.5 DATABASE_URL com sslmode=require e loopback sem SSL automático
  {
    const resolvedSslUrl = inspectPostgresPoolConfig('postgresql://u:p@db.example.com:5432/app?sslmode=require', {
      NODE_ENV: 'development',
    });
    assert(resolvedSslUrl.sslEnabled === true, 'Config DATABASE_URL: sslmode=require ativa SSL mesmo em dev');
    assert(
      !String(resolvedSslUrl.poolConfig.connectionString).includes('sslmode='),
      'Config DATABASE_URL: Remove sslmode da query string para não conflitar com objeto ssl do pg'
    );

    const resolvedLocal = inspectPostgresPoolConfig('postgresql://u:p@127.0.0.1:5432/praiapay_test', {
      NODE_ENV: 'production',
    });
    assert(resolvedLocal.sslEnabled === false, 'Config Loopback: Não força SSL em localhost/127.0.0.1 sem solicitação explícita');
  }

  // 1.6 StorageFactory e VerificationStorageFactory em produção aceitando INSTANCE_CONNECTION_NAME e DB_HOST
  {
    const backupEnv = { ...process.env };
    try {
      delete process.env.DATABASE_URL;
      delete process.env.DB_HOST;
      delete process.env.INSTANCE_CONNECTION_NAME;
      delete process.env.SQL_HOST;
      delete process.env.SQL_DB_NAME;
      delete process.env.SQL_USER;
      delete process.env.SQL_PASSWORD;
      delete process.env.SQL_ADMIN_USER;
      delete process.env.SQL_ADMIN_PASSWORD;
      process.env.NODE_ENV = 'production';
      process.env.INSTANCE_CONNECTION_NAME = 'proj:southamerica-east1:inst';
      process.env.DB_USER = 'app';
      process.env.DB_PASSWORD = 'pw';
      process.env.DB_NAME = 'praiapay';

      OperationsStorageFactory.resetInstance();
      VerificationStorageFactory.resetInstance();

      const ops = OperationsStorageFactory.getStorage();
      const verif = VerificationStorageFactory.getStorage();
      assert(ops instanceof PostgresOperationsStorage, 'Factory Socket Prod: OperationsStorageFactory instancia Postgres com INSTANCE_CONNECTION_NAME');
      assert(verif instanceof PostgresVerificationStorage, 'Factory Socket Prod: VerificationStorageFactory instancia Postgres com INSTANCE_CONNECTION_NAME');

      await ops.close();
      if (verif instanceof PostgresVerificationStorage) {
        await verif.close();
      }
    } finally {
      OperationsStorageFactory.resetInstance();
      VerificationStorageFactory.resetInstance();
      process.env = backupEnv;
    }
  }

  // 1.7 Suporte às variáveis SQL_* do Cloud SQL do Google AI Studio, precedência e isolamento de SQL_ADMIN_*
  {
    const envSqlSocket: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      SQL_HOST: '/app/cloudsql/gen-lang-client-0851285273:us-west2:ai-studio-257f5a0c',
      SQL_DB_NAME: 'praiapay_managed',
      SQL_USER: 'app_user',
      SQL_PASSWORD: 'app_password_test',
      SQL_ADMIN_USER: 'postgres_admin',
      SQL_ADMIN_PASSWORD: 'admin_password_test',
    };
    assert(hasPostgresEnvConfig(envSqlSocket), 'Config SQL_*: hasPostgresEnvConfig reconhece SQL_HOST');

    const resolvedSqlSocket = inspectPostgresPoolConfig(undefined, envSqlSocket);
    assert(resolvedSqlSocket.mode === 'cloud_sql_socket', 'Config SQL_* Socket: Modo cloud_sql_socket selecionado');
    assert(resolvedSqlSocket.source === 'sql_host', 'Config SQL_* Socket: Source identifica sql_host');
    assert(resolvedSqlSocket.isUnixSocket === true, 'Config SQL_* Socket: Identifica socket Unix');
    assert(resolvedSqlSocket.sslEnabled === false, 'Config SQL_* Socket: SSL desabilitado no socket Unix');
    assert(
      resolvedSqlSocket.poolConfig.connectionTimeoutMillis === 15000,
      'Config SQL_* Socket: Define connectionTimeoutMillis=15000 ms para tolerar cold start do Cloud SQL'
    );
    assert(resolvedSqlSocket.poolConfig.host === envSqlSocket.SQL_HOST, 'Config SQL_* Socket: Preserva SQL_HOST');
    assert(resolvedSqlSocket.poolConfig.database === 'praiapay_managed', 'Config SQL_* Socket: Preserva SQL_DB_NAME');
    assert(resolvedSqlSocket.poolConfig.user === 'app_user', 'Config SQL_* Socket: Runtime usa SQL_USER');
    assert(resolvedSqlSocket.poolConfig.password === 'app_password_test', 'Config SQL_* Socket: Runtime usa SQL_PASSWORD');
    assert(
      resolvedSqlSocket.poolConfig.user !== 'postgres_admin' &&
        resolvedSqlSocket.poolConfig.password !== 'admin_password_test',
      'Config SQL_* Socket: Runtime NUNCA utiliza SQL_ADMIN_USER nem SQL_ADMIN_PASSWORD'
    );

    const envSqlTcpProd: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      SQL_HOST: '10.200.0.5',
      SQL_DB_NAME: 'praiapay_tcp',
      SQL_USER: 'tcp_app',
      SQL_PASSWORD: 'tcp_password_test',
    };
    const resolvedSqlTcp = inspectPostgresPoolConfig(undefined, envSqlTcpProd);
    assert(resolvedSqlTcp.mode === 'tcp_host', 'Config SQL_* TCP: Seleciona tcp_host para host não-socket');
    assert(resolvedSqlTcp.source === 'sql_host', 'Config SQL_* TCP: Source identifica sql_host');
    assert(resolvedSqlTcp.sslEnabled === true, 'Config SQL_* TCP: Ativa SSL automaticamente para host remoto em produção');
    assert(
      resolvedSqlTcp.poolConfig.connectionTimeoutMillis === 5000,
      'Config SQL_* TCP: Mantém connectionTimeoutMillis=5000 ms no modo TCP'
    );

    // Precedência preservada: DATABASE_URL > INSTANCE_CONNECTION_NAME > DB_HOST > SQL_HOST
    const resolvedDbUrlWins = inspectPostgresPoolConfig(undefined, {
      ...envSqlSocket,
      DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/custom_db',
      INSTANCE_CONNECTION_NAME: 'proj:reg:inst',
      DB_HOST: '10.0.0.2',
    });
    assert(resolvedDbUrlWins.source === 'connection_string', 'Precedência SQL_*: DATABASE_URL tem prioridade sobre SQL_HOST');

    const resolvedInstanceWins = inspectPostgresPoolConfig(undefined, {
      ...envSqlSocket,
      INSTANCE_CONNECTION_NAME: 'proj:reg:inst',
      DB_HOST: '10.0.0.2',
      DB_USER: 'legacy_user',
      DB_NAME: 'legacy_db',
    });
    assert(resolvedInstanceWins.source === 'instance_connection_name', 'Precedência SQL_*: INSTANCE_CONNECTION_NAME tem prioridade sobre SQL_HOST');

    const resolvedDbHostWins = inspectPostgresPoolConfig(undefined, {
      ...envSqlSocket,
      DB_HOST: '10.0.0.2',
      DB_USER: 'legacy_user',
      DB_NAME: 'legacy_db',
    });
    assert(resolvedDbHostWins.source === 'db_host', 'Precedência SQL_*: DB_HOST tem prioridade sobre SQL_HOST');

    // Factories em produção e desenvolvimento com FORCE_STORAGE_ADAPTER=postgres
    const backupFactorySqlEnv = { ...process.env };
    try {
      delete process.env.DATABASE_URL;
      delete process.env.DB_HOST;
      delete process.env.INSTANCE_CONNECTION_NAME;
      process.env.SQL_HOST = envSqlSocket.SQL_HOST;
      process.env.SQL_DB_NAME = envSqlSocket.SQL_DB_NAME;
      process.env.SQL_USER = envSqlSocket.SQL_USER;
      process.env.SQL_PASSWORD = envSqlSocket.SQL_PASSWORD;
      process.env.SQL_ADMIN_USER = envSqlSocket.SQL_ADMIN_USER;
      process.env.SQL_ADMIN_PASSWORD = envSqlSocket.SQL_ADMIN_PASSWORD;

      process.env.NODE_ENV = 'production';
      delete process.env.FORCE_STORAGE_ADAPTER;
      OperationsStorageFactory.resetInstance();
      VerificationStorageFactory.resetInstance();
      const prodOpsSql = OperationsStorageFactory.getStorage();
      const prodVerifSql = VerificationStorageFactory.getStorage();
      assert(prodOpsSql instanceof PostgresOperationsStorage, 'Factory SQL_* Prod: OperationsStorageFactory instancia Postgres via SQL_*');
      assert(prodVerifSql instanceof PostgresVerificationStorage, 'Factory SQL_* Prod: VerificationStorageFactory instancia Postgres via SQL_*');
      await prodOpsSql.close();
      if (prodVerifSql instanceof PostgresVerificationStorage) await prodVerifSql.close();

      process.env.NODE_ENV = 'development';
      process.env.FORCE_STORAGE_ADAPTER = 'postgres';
      OperationsStorageFactory.resetInstance();
      VerificationStorageFactory.resetInstance();
      const devForcedOpsSql = OperationsStorageFactory.getStorage();
      const devForcedVerifSql = VerificationStorageFactory.getStorage();
      assert(devForcedOpsSql instanceof PostgresOperationsStorage, 'Factory SQL_* Dev Forced: OperationsStorageFactory instancia Postgres com FORCE_STORAGE_ADAPTER=postgres');
      assert(devForcedVerifSql instanceof PostgresVerificationStorage, 'Factory SQL_* Dev Forced: VerificationStorageFactory instancia Postgres com FORCE_STORAGE_ADAPTER=postgres');
      await devForcedOpsSql.close();
      if (devForcedVerifSql instanceof PostgresVerificationStorage) await devForcedVerifSql.close();
    } finally {
      OperationsStorageFactory.resetInstance();
      VerificationStorageFactory.resetInstance();
      process.env = backupFactorySqlEnv;
    }

    // resolveMigrationPoolConfig: usa SQL_ADMIN_* apenas em migrações quando source === 'sql_host'
    const migAdminResolved = resolveMigrationPoolConfig(envSqlSocket);
    assert(migAdminResolved.credentialScope === 'migration_admin', 'Migrator SQL_*: Ativa escopo migration_admin com SQL_ADMIN_USER/PASSWORD');
    assert(migAdminResolved.poolConfig.user === 'postgres_admin', 'Migrator SQL_*: Usa SQL_ADMIN_USER nas migrações');
    assert(migAdminResolved.poolConfig.password === 'admin_password_test', 'Migrator SQL_*: Usa SQL_ADMIN_PASSWORD nas migrações');

    const migStandardFallback = resolveMigrationPoolConfig({
      NODE_ENV: 'production',
      SQL_HOST: envSqlSocket.SQL_HOST,
      SQL_DB_NAME: envSqlSocket.SQL_DB_NAME,
      SQL_USER: envSqlSocket.SQL_USER,
      SQL_PASSWORD: envSqlSocket.SQL_PASSWORD,
    });
    assert(migStandardFallback.credentialScope === 'standard', 'Migrator SQL_*: Faz fallback para SQL_USER/SQL_PASSWORD se SQL_ADMIN_* estiverem ausentes');
    assert(migStandardFallback.poolConfig.user === 'app_user', 'Migrator SQL_*: Mantém SQL_USER no fallback');

    const migDbUrlPreserved = resolveMigrationPoolConfig({
      ...envSqlSocket,
      DATABASE_URL: 'postgresql://dburl_user:dburl_pass@127.0.0.1:5432/custom_db',
    });
    assert(migDbUrlPreserved.credentialScope === 'standard', 'Migrator Precedência: Não sobrescreve DATABASE_URL com SQL_ADMIN_*');
    assert(
      String(migDbUrlPreserved.poolConfig.connectionString).includes('dburl_user'),
      'Migrator Precedência: Preserva credenciais de DATABASE_URL'
    );

    let incompleteAdminThrew = false;
    try {
      resolveMigrationPoolConfig({
        ...envSqlSocket,
        SQL_ADMIN_PASSWORD: '',
      });
    } catch (err: any) {
      incompleteAdminThrew = String(err?.message || '').includes('SQL_ADMIN_USER');
    }
    assert(incompleteAdminThrew, 'Migrator SQL_*: Rejeita configuração parcial (SQL_ADMIN_USER sem SQL_ADMIN_PASSWORD)');

    // Ativação condicional no bootstrap de server.ts (applyManagedPostgresBootstrapDefault)
    const bootstrapExplicitSqlite: NodeJS.ProcessEnv = {
      FORCE_STORAGE_ADAPTER: 'sqlite',
      SQL_HOST: '/app/cloudsql/proj:reg:inst',
    };
    assert(
      applyManagedPostgresBootstrapDefault(bootstrapExplicitSqlite) === 'explicit' &&
        bootstrapExplicitSqlite.FORCE_STORAGE_ADAPTER === 'sqlite',
      'Bootstrap server.ts: Respeita FORCE_STORAGE_ADAPTER=sqlite explícito mesmo com SQL_HOST'
    );

    const bootstrapExplicitPostgres: NodeJS.ProcessEnv = {
      FORCE_STORAGE_ADAPTER: 'postgres',
    };
    assert(
      applyManagedPostgresBootstrapDefault(bootstrapExplicitPostgres) === 'explicit' &&
        bootstrapExplicitPostgres.FORCE_STORAGE_ADAPTER === 'postgres',
      'Bootstrap server.ts: Respeita FORCE_STORAGE_ADAPTER=postgres explícito'
    );

    const bootstrapAutoSqlHost: NodeJS.ProcessEnv = {
      SQL_HOST: '/app/cloudsql/proj:reg:inst',
    };
    assert(
      applyManagedPostgresBootstrapDefault(bootstrapAutoSqlHost) === 'auto_postgres' &&
        bootstrapAutoSqlHost.FORCE_STORAGE_ADAPTER === 'postgres',
      'Bootstrap server.ts: Define FORCE_STORAGE_ADAPTER=postgres em memória quando ausente e SQL_HOST presente'
    );

    const bootstrapNoSqlHost: NodeJS.ProcessEnv = {};
    assert(
      applyManagedPostgresBootstrapDefault(bootstrapNoSqlHost) === 'default' &&
        bootstrapNoSqlHost.FORCE_STORAGE_ADAPTER === undefined,
      'Bootstrap server.ts: Preserva comportamento padrão quando SQL_HOST está ausente'
    );
  }

  // ==========================================================================
  // BLOCO 2: BANCO POSTGRESQL TEMPORÁRIO ISOLADO — MIGRAÇÕES 001 A 009
  // ==========================================================================
  console.log('\n--- Bloco 2: Migrações SQL 001–009 e Esquema Completo em PostgreSQL Temporário ---');

  const pgHandle = await createIsolatedTempPostgresPool();
  const storage = new PostgresOperationsStorage(pgHandle.pool);
  const verifStorage = new PostgresVerificationStorage(pgHandle.pool);

  try {
    const createReadOnlyEnforcedPool = (basePool: any) => {
      const ddlOrWriteAttempted: string[] = [];
      const checkSql = async (textOrConfig: any, values?: any[]) => {
        const sql = typeof textOrConfig === 'string' ? textOrConfig : String(textOrConfig?.text || '');
        if (/^\s*(CREATE|ALTER|DROP|TRUNCATE|INSERT|UPDATE|DELETE|GRANT|REVOKE)\b/i.test(sql)) {
          ddlOrWriteAttempted.push(sql.trim().slice(0, 80));
          const err: any = new Error('permission denied for schema public');
          err.code = '42501';
          throw err;
        }
        return basePool.query(textOrConfig, values);
      };
      const enforcedPool = {
        query: checkSql,
        connect: async () => {
          const client = await basePool.connect();
          return {
            query: async (textOrConfig: any, values?: any[]) => {
              const sql = typeof textOrConfig === 'string' ? textOrConfig : String(textOrConfig?.text || '');
              if (/^\s*(CREATE|ALTER|DROP|TRUNCATE|INSERT|UPDATE|DELETE|GRANT|REVOKE)\b/i.test(sql)) {
                ddlOrWriteAttempted.push(sql.trim().slice(0, 80));
                const err: any = new Error('permission denied for schema public');
                err.code = '42501';
                throw err;
              }
              return client.query(textOrConfig, values);
            },
            release: (arg?: any) => client.release(arg),
          };
        },
        on: () => enforcedPool,
        end: async () => {},
      } as any;
      return { enforcedPool, ddlOrWriteAttempted };
    };

    // 2.1 Banco vazio (tabela schema_migrations inexistente) deve acusar esquema pendente SEM executar DDL
    const emptyReadOnly = createReadOnlyEnforcedPool(pgHandle.pool);
    const readyBefore = await checkSchemaReady(emptyReadOnly.enforcedPool);
    assert(readyBefore === false, 'Migrator: checkSchemaReady retorna false em banco recém-criado sem schema_migrations');
    assert(
      emptyReadOnly.ddlOrWriteAttempted.length === 0,
      'Migrator Read-Only: checkSchemaReady não executa CREATE/ALTER quando schema_migrations não existe'
    );

    const regAfterEmptyCheck = await pgHandle.pool.query("SELECT to_regclass('schema_migrations') AS reg");
    assert(
      regAfterEmptyCheck.rows[0]?.reg === null,
      'Migrator Read-Only: schema_migrations continua inexistente após checkSchemaReady em banco vazio'
    );

    const readOnlyOpsBefore = new PostgresOperationsStorage(emptyReadOnly.enforcedPool);
    let assertFailedBefore = false;
    try {
      await readOnlyOpsBefore.assertSchemaReady();
    } catch {
      assertFailedBefore = true;
    }
    assert(assertFailedBefore, 'Migrator: assertSchemaReady bloqueia boot antes das migrações');
    assert(
      emptyReadOnly.ddlOrWriteAttempted.length === 0,
      'Migrator Read-Only: assertSchemaReady nunca tenta criar schema_migrations com usuário de runtime'
    );

    // 2.1b Esquema incompleto (apenas parte das migrações registradas) retorna false sem DDL
    const partialPgHandle = await createIsolatedTempPostgresPool();
    try {
      await partialPgHandle.pool.query(`
        CREATE TABLE schema_migrations (
          version VARCHAR(64) PRIMARY KEY,
          applied_at BIGINT NOT NULL,
          description TEXT
        );
        INSERT INTO schema_migrations (version, applied_at, description)
        VALUES ('001_initial_schema', 1700000000000, 'parcial');
      `);
      const partialReadOnly = createReadOnlyEnforcedPool(partialPgHandle.pool);
      const readyPartial = await checkSchemaReady(partialReadOnly.enforcedPool);
      assert(readyPartial === false, 'Migrator Read-Only: Schema incompleto retorna false');
      assert(
        partialReadOnly.ddlOrWriteAttempted.length === 0,
        'Migrator Read-Only: Schema incompleto não dispara DDL em runtime'
      );
    } finally {
      await partialPgHandle.cleanup();
    }

    // 2.2 Aplica todas as migrações disponíveis com usuário administrativo
    const firstRun = await runPendingMigrations(pgHandle.pool);
    assert(firstRun.totalAvailable >= 10, `Migrator: Detectou todas as migrações (${firstRun.totalAvailable} arquivos)`);
    assert(firstRun.applied.includes('009_complete_operations_tables'), 'Migrator: Aplicou 009_complete_operations_tables');
    assert(firstRun.applied.length === firstRun.totalAvailable, 'Migrator: Aplicou todas as migrações na primeira execução');

    // 2.3 Idempotência na segunda execução
    const secondRun = await runPendingMigrations(pgHandle.pool);
    assert(secondRun.applied.length === 0, 'Migrator Idempotente: 0 migrações reaplicadas na segunda execução');
    assert(secondRun.skipped.length === firstRun.totalAvailable, 'Migrator Idempotente: Todas as migrações ignoradas por já estarem registradas');

    // 2.4 Validação do esquema pronto (estritamente somente leitura e sem permissão CREATE)
    const fullReadOnly = createReadOnlyEnforcedPool(pgHandle.pool);
    const readyAfter = await checkSchemaReady(fullReadOnly.enforcedPool);
    assert(readyAfter === true, 'Migrator: checkSchemaReady retorna true após migrações');
    assert(
      fullReadOnly.ddlOrWriteAttempted.length === 0,
      'Migrator Read-Only: checkSchemaReady com schema completo executa zero comandos DDL/escrita'
    );

    const readOnlyOpsAfter = new PostgresOperationsStorage(fullReadOnly.enforcedPool);
    await readOnlyOpsAfter.assertSchemaReady();
    assert(
      fullReadOnly.ddlOrWriteAttempted.length === 0,
      'Migrator Read-Only: PostgresOperationsStorage.assertSchemaReady() passa sem executar CREATE TABLE'
    );

    // 2.4b Validação real com role PostgreSQL sem permissão CREATE no schema public
    await pgHandle.pool.query(`
      CREATE ROLE praiapay_runtime_noadmin NOSUPERUSER NOCREATEDB NOCREATEROLE;
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA public TO praiapay_runtime_noadmin;
      GRANT SELECT ON schema_migrations, verification_records, verified_sessions TO praiapay_runtime_noadmin;
      SET ROLE praiapay_runtime_noadmin;
    `);
    try {
      const hasCreateAsRuntime = await pgHandle.pool.query(
        "SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS can_create"
      );
      assert(
        hasCreateAsRuntime.rows[0]?.can_create === false,
        'RBAC Runtime: Role simulada de runtime não possui permissão CREATE no schema public'
      );
      const readyWithRestrictedRole = await checkSchemaReady(pgHandle.pool);
      assert(
        readyWithRestrictedRole === true,
        'RBAC Runtime: checkSchemaReady passa com role sem permissão CREATE no schema public'
      );
      await storage.assertSchemaReady();
      await verifStorage.assertSchemaReady();
      assert(true, 'Migrator: storage.assertSchemaReady() e verifStorage.assertSchemaReady() passam com sucesso sem permissão CREATE');
    } finally {
      await pgHandle.pool.query('RESET ROLE;');
    }

    // 2.5 Conferência explícita das 14 novas tabelas no PostgreSQL
    const expectedNewTables = [
      'closed_comanda_receipts',
      'zero_consumption_closings',
      'attendant_members',
      'attendant_device_sessions',
      'device_pin_throttling',
      'manager_auth_lockout',
      'umbrella_assignments',
      'umbrella_assignment_history',
      'attendant_audit_log',
      'kiosk_authorized_devices',
      'device_pairing_tickets',
      'admin_action_tickets',
      'kiosk_onboarding_requests',
      'pre_register_rate_limits',
    ];
    const tablesRes = await pgHandle.pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
    );
    const presentTables = new Set(tablesRes.rows.map((r: any) => r.table_name));
    for (const tbl of expectedNewTables) {
      assert(presentTables.has(tbl), `Schema 009: Tabela "${tbl}" presente no PostgreSQL`);
    }

    // Conferência das colunas estendidas nas tabelas existentes
    const ordersColsRes = await pgHandle.pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'orders'`
    );
    const ordersCols = new Set(ordersColsRes.rows.map((r: any) => r.column_name));
    assert(ordersCols.has('delivery_pin_code') && ordersCols.has('placed_by_operator_id') && ordersCols.has('active_sale_id'),
      'Schema 009: Colunas estendidas de autoria e PIN presentes em orders');

    const kiosksColsRes = await pgHandle.pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'kiosks'`
    );
    const kiosksCols = new Set(kiosksColsRes.rows.map((r: any) => r.column_name));
    assert(kiosksCols.has('status') && kiosksCols.has('deleted_at') && kiosksCols.has('notification_target'),
      'Schema 009: Colunas estendidas de status, soft delete e notificação presentes em kiosks');

    // ========================================================================
    // BLOCO 3: INTEGRIDADE REFERENCIAL, ÍNDICE PARCIAL E ROLLBACK TRANSACIONAL
    // ========================================================================
    console.log('\n--- Bloco 3: Integridade Referencial (FKs), Índice Único e Rollback ---');

    // 3.1 Chave estrangeira: inserir em attendant_members com kiosk_id inexistente deve falhar com 23503
    let fkRejected = false;
    try {
      await pgHandle.pool.query(
        `INSERT INTO attendant_members (id, kiosk_id, name, pin_hash, role, status, created_at, updated_at)
         VALUES ('att_orphan', 'kiosk_inexistente', 'Órfão', 'hash', 'atendente', 'ativo', 1, 1)`
      );
    } catch (err: any) {
      fkRejected = err.code === '23503';
    }
    assert(fkRejected, 'FK Integrity: Rejeita attendant_members sem kiosk_id válido (PG 23503)');

    // 3.2 Chave estrangeira: inserir sessão de dispositivo para atendente inexistente deve falhar com 23503
    let fkSessionRejected = false;
    try {
      await pgHandle.pool.query(
        `INSERT INTO attendant_device_sessions (session_id, kiosk_id, attendant_id, device_id, created_at, last_active_at)
         VALUES ('sess_orphan', 'kiosk_inexistente', 'att_inexistente', 'dev_1', 1, 1)`
      );
    } catch (err: any) {
      fkSessionRejected = err.code === '23503';
    }
    assert(fkSessionRejected, 'FK Integrity: Rejeita attendant_device_sessions sem atendente válido (PG 23503)');

    // 3.3 Rollback de transação atômica em erro
    let rolledBack = false;
    try {
      await storage.runInTransaction(async (client) => {
        await client.query(
          `INSERT INTO pre_register_rate_limits (ip, requested_at) VALUES ('198.51.100.77', 123456789)`
        );
        throw new Error('FORCE_ROLLBACK_TEST');
      });
    } catch (err: any) {
      rolledBack = err.message === 'FORCE_ROLLBACK_TEST';
    }
    assert(rolledBack, 'Transação: Exceção interna propaga após ROLLBACK');
    const rbCheck = await pgHandle.pool.query(
      `SELECT COUNT(*) AS cnt FROM pre_register_rate_limits WHERE ip = '198.51.100.77'`
    );
    assert(Number(rbCheck.rows[0]?.cnt) === 0, 'Transação: Dados inseridos antes do erro foram revertidos pelo ROLLBACK');

    // ========================================================================
    // BLOCO 4: TESTES DOS 18 MÉTODOS NOVOS E REGRAS DE NEGÓCIO EM POSTGRESQL
    // ========================================================================
    console.log('\n--- Bloco 4: Testes Funcionais dos 18 Métodos e Fluxos Críticos ---');

    // 4.1 Autenticação administrativa e setAdminActive
    const admin = await storage.createAdminUser({
      id: 'adm_etapa1',
      email: 'admin.etapa1@praiapay.test',
      name: 'Auditor Etapa 1',
      password: 'Admin#Strong2026!Pass',
      role: 'superadmin',
    });
    assert(admin.active === true, 'Admin: Criado ativo no PostgreSQL');

    const authOk = await storage.authenticateAdmin('admin.etapa1@praiapay.test', 'Admin#Strong2026!Pass', '127.0.0.1');
    assert(authOk.success === true, 'Admin: Autentica com senha correta');

    const deactivated = await storage.setAdminActive(admin.id, false, admin.id, 'Teste de desativação');
    assert(deactivated === true, 'Método #7 setAdminActive: Desativa administrador');
    const authDisabled = await storage.authenticateAdmin('admin.etapa1@praiapay.test', 'Admin#Strong2026!Pass', '127.0.0.1');
    assert(authDisabled.success === false, 'Método #7 setAdminActive: Bloqueia login de administrador inativo');

    const reactivated = await storage.setAdminActive(admin.id, true, admin.id, 'Reativação para testes');
    assert(reactivated === true, 'Método #7 setAdminActive: Reativa administrador');

    // 4.2 Rate Limit de Pré-Cadastro (checkPreRegisterRateLimit)
    const testIp = '203.0.113.42';
    for (let i = 1; i <= 5; i++) {
      const blocked = await storage.checkPreRegisterRateLimit(testIp);
      assert(blocked === false, `Método #15 checkPreRegisterRateLimit: Permite tentativa ${i}/5`);
    }
    const blocked6th = await storage.checkPreRegisterRateLimit(testIp);
    assert(blocked6th === true, 'Método #15 checkPreRegisterRateLimit: Bloqueia 6ª tentativa na janela de 1 hora');

    // 4.3 Ciclo Completo de Onboarding (create, list, getById, addNote, requestInfo, reject, approve)
    const reqPending = await storage.createOnboardingRequest({
      kioskName: 'Quiosque Ondas PG',
      legalName: 'Ondas Ltda',
      documentType: 'CNPJ',
      documentNumber: '12345678000199',
      beach: 'Praia do Rosa',
      city: 'Imbituba',
      state: 'SC',
      region: 'Sul',
      phone: '48999990001',
      email: 'ondas@quiosque.test',
      managerName: 'Marina Silva',
      requestedUmbrellas: 5,
      phoneVerified: true,
      emailVerified: true,
    });
    assert(Boolean(reqPending.id) && reqPending.protocol.startsWith('PP-CAD-'), 'Método #8 createOnboardingRequest: Cria solicitação com protocolo');

    const reqToReject = await storage.createOnboardingRequest({
      kioskName: 'Quiosque Reprovado PG',
      beach: 'Copacabana',
      city: 'Rio de Janeiro',
      state: 'RJ',
      phone: '21999990002',
      email: 'reprovado@quiosque.test',
      managerName: 'Carlos Reprovado',
      requestedUmbrellas: 3,
    });

    const allReqs = await storage.getOnboardingRequests();
    assert(allReqs.length === 2, 'Método #9 getOnboardingRequests: Lista todas as solicitações');
    const filteredReqs = await storage.getOnboardingRequests({ status: 'em_analise', query: 'Ondas' });
    assert(filteredReqs.length === 1 && filteredReqs[0].id === reqPending.id, 'Método #9 getOnboardingRequests: Filtra por status e termo de busca');

    const foundById = await storage.getOnboardingRequestById(reqPending.id);
    const foundByProtocol = await storage.getOnboardingRequestById(reqPending.protocol);
    assert(foundById?.id === reqPending.id && foundByProtocol?.id === reqPending.id, 'Método #10 getOnboardingRequestById: Busca por ID e por protocolo');

    const withNote = await storage.addOnboardingInternalNote(reqPending.id, admin.id, 'Documentação conferida');
    assert(String(withNote.internalNotes).includes('Documentação conferida'), 'Método #11 addOnboardingInternalNote: Grava nota interna JSON');

    const withDocReq = await storage.requestOnboardingInfo({
      requestId: reqPending.id,
      reviewerAdminId: admin.id,
      notes: 'Enviar alvará atualizado',
      requestedItems: ['Alvará Sanitário'],
    });
    assert(withDocReq.status === 'pendente_documentos', 'Método #12 requestOnboardingInfo: Atualiza status para pendente_documentos');

    const rejected = await storage.rejectOnboardingRequest({
      requestId: reqToReject.id,
      reviewerAdminId: admin.id,
      rejectionReason: 'Documentação inválida',
    });
    assert(rejected.status === 'reprovado' && rejected.rejectionReason === 'Documentação inválida', 'Método #13 rejectOnboardingRequest: Reprova com motivo');

    const approved = await storage.approveOnboardingRequest({
      requestId: reqPending.id,
      reviewerAdminId: admin.id,
      notes: 'Aprovado na auditoria',
      managerPassword: 'Ondas#Manager2026!Pass',
    });
    assert(approved.request.status === 'aprovado', 'Método #14 approveOnboardingRequest: Atualiza onboarding para aprovado');
    assert(approved.kiosk.umbrellas.length === 5, 'Método #14 approveOnboardingRequest: Cria os 5 guarda-sóis com umbrellaId permanente');
    assert(Boolean(approved.kiosk.umbrellas[0].umbrellaId?.startsWith('umb_')), 'Método #14 approveOnboardingRequest: umbrellaId exclusivo gerado');
    assert(Boolean(approved.initialManagerPin && /^\d{6}$/.test(approved.initialManagerPin)), 'Método #14 approveOnboardingRequest: Gera PIN inicial de 6 dígitos para o gestor');
    assert(approved.managerOperator.mustChangePassword === true, 'Método #14 approveOnboardingRequest: Operador proprietário criado com mustChangePassword=true');

    const kioskAId = approved.kiosk.id;

    // 4.4 createKiosk (Quiosque B para testes multi-tenant) e softDeleteKiosk (Quiosque Temporário)
    const kioskB: KioskProfile = {
      id: 'kiosk-b-isolated',
      code: 'K-ISOB1',
      name: 'Quiosque Sol Nascente B',
      beach: 'Boa Viagem',
      city: 'Recife',
      state: 'PE',
      phone: '81988887777',
      region: 'Nordeste',
      totalUmbrellas: 3,
      occupiedUmbrellas: 0,
      activeOrdersCount: 0,
      avgWaitMinutes: 10,
      monthlyRevenue: 0,
      monthlyGrowthPercent: 0,
      targetGrowthPercent: 20,
      monetizationModel: 'percentage',
      fixedMonthlyFee: 0,
      commissionPercentage: 2.0,
      managerName: 'João Gestor B',
      managerPin: '654321',
      rating: 4.9,
      status: 'ativo',
      menu: [],
      umbrellas: [1, 2, 3].map((num) => ({
        umbrellaId: `umb_kioskb_${num}`,
        umbrellaNumber: num,
        qrCodeHash: `qr-b-${num}`,
        qrVersion: 1,
        qrActive: true,
        status: 'Livre',
        customerName: '',
        customerPhone: '',
        securityCode: '',
        locationEnabled: true,
        coordinates: '',
        peopleCount: 2,
        limitMode: 'per_person',
        spendingLimit: 150,
        checkInTime: '',
      })),
      orders: [],
      attendants: [],
    };
    const createdB = await storage.createKiosk(kioskB);
    assert(createdB.id === 'kiosk-b-isolated', 'Método #1 createKiosk: Cria quiosque B completo com guarda-sóis e PIN do gestor');
    const fetchedB = await storage.getKiosk('kiosk-b-isolated');
    assert(fetchedB !== null && fetchedB.umbrellas.length === 3, 'Método #1 createKiosk: Quiosque B e seus 3 guarda-sóis persistidos');

    // softDeleteKiosk
    const kioskTemp: KioskProfile = { ...kioskB, id: 'kiosk-temp-del', code: 'K-DEL1', name: 'Quiosque Descartável', umbrellas: [] };
    await storage.createKiosk(kioskTemp);
    const delResult = await storage.softDeleteKiosk('kiosk-temp-del');
    assert(delResult === true, 'Método #2 softDeleteKiosk: Marca deleted_at e retorna true');
    const delLookup = await storage.getKiosk('kiosk-temp-del');
    assert(delLookup === null, 'Método #2 softDeleteKiosk: Oculta quiosque removido de getKiosk');
    const publicListAfterDel = await storage.getPublicKiosks();
    assert(!publicListAfterDel.some((k) => k.id === 'kiosk-temp-del'), 'Método #2 softDeleteKiosk: Oculta quiosque removido da listagem pública');

    // 4.5 suspendKiosk & reactivateKiosk + getAdminAuditLogs
    const suspendedKiosk = await storage.suspendKiosk({
      kioskId: kioskAId,
      adminId: admin.id,
      reason: 'Auditoria preventiva',
    });
    assert(suspendedKiosk.status === 'suspenso', 'Método #16 suspendKiosk: Atualiza status do quiosque para suspenso');
    const pubSuspended = await storage.getPublicKiosk(kioskAId);
    assert(pubSuspended === null, 'Método #16 suspendKiosk: Quiosque suspenso fica inacessível em getPublicKiosk');

    const opLoginSuspended = await storage.authenticateOperator(approved.managerOperator.username, 'Ondas#Manager2026!Pass', kioskAId);
    assert(opLoginSuspended.success === false, 'Método #16 suspendKiosk: Bloqueia login de operador em quiosque suspenso');

    let clientCheckinSuspendedBlocked = false;
    try {
      await storage.openComandaAtomic({
        kioskId: kioskAId,
        umbrellaNumber: 1,
        customerName: 'Teste Bloqueio',
        customerPhone: '11999990000',
        securityCode: '1234',
        peopleCount: 2,
        limitMode: 'total',
        spendingLimit: 200,
        customerPhoneProof: { verified: true },
      });
    } catch (err: any) {
      clientCheckinSuspendedBlocked = String(err.message).toLowerCase().includes('suspenso');
    }
    assert(clientCheckinSuspendedBlocked, 'Método #16 suspendKiosk: Bloqueia abertura de comanda em quiosque suspenso');

    const reactivatedKiosk = await storage.reactivateKiosk({
      kioskId: kioskAId,
      adminId: admin.id,
      justification: 'Auditoria concluída',
    });
    assert(reactivatedKiosk.status === 'ativo', 'Método #17 reactivateKiosk: Reativa quiosque suspenso');

    const auditLogs = await storage.getAdminAuditLogs({ adminId: admin.id, targetId: kioskAId });
    assert(
      auditLogs.some((l) => l.action === 'suspend_kiosk') && auditLogs.some((l) => l.action === 'reactivate_kiosk'),
      'Método #18 getAdminAuditLogs: Lista logs filtrados por adminId e targetId'
    );
    const onboardingAudit = await storage.getAdminAuditLogs({ targetType: 'onboarding_request', targetId: reqPending.id });
    assert(onboardingAudit.length >= 3, 'Método #18 getAdminAuditLogs: Registra todas as etapas do onboarding com redação segura');

    // 4.6 Troca de PIN obrigatória (changeAttendantPin), validateManagerPinAction e getManagerLockoutStatus
    const attendantsA = await storage.getAttendants(kioskAId);
    const managerAtt = attendantsA.find((a) => a.role === 'gerente');
    assert(Boolean(managerAtt) && managerAtt?.mustChangePin === true, 'Paridade Attendant: Gerente criado no onboarding tem mustChangePin=true');

    // validateManagerPinAction deve recusar antes da troca do PIN inicial
    const mgrPinBeforeChange = await storage.validateManagerPinAction(kioskAId, approved.initialManagerPin!);
    assert(
      mgrPinBeforeChange.success === false && mgrPinBeforeChange.mustChangePin === true,
      'Paridade validateManagerPinAction: Exige troca do PIN inicial no primeiro acesso'
    );

    // Tentativa de alterar PIN de outro atendente deve ser negada
    const unauthorizedChange = await storage.changeAttendantPin({
      kioskId: kioskAId,
      attendantId: managerAtt!.id,
      currentPin: approved.initialManagerPin!,
      newPin: '246810',
      requestingAttendantId: 'att_outro_id',
    });
    assert(unauthorizedChange.success === false, 'Método #6 changeAttendantPin: Impede alterar PIN de outro atendente');

    // Alteração válida do próprio PIN
    const pinChangedOk = await storage.changeAttendantPin({
      kioskId: kioskAId,
      attendantId: managerAtt!.id,
      currentPin: approved.initialManagerPin!,
      newPin: '246810',
      requestingAttendantId: managerAtt!.id,
    });
    assert(pinChangedOk.success === true, 'Método #6 changeAttendantPin: Altera PIN com sucesso e limpa mustChangePin');

    const mgrPinAfterChange = await storage.validateManagerPinAction(kioskAId, '246810');
    assert(mgrPinAfterChange.success === true, 'Paridade validateManagerPinAction: Autoriza operação após troca de PIN');

    // Teste de bloqueio de 3 tentativas em validateManagerPinAction no Quiosque B
    for (let i = 1; i <= 2; i++) {
      const failAttempt = await storage.validateManagerPinAction('kiosk-b-isolated', '000000');
      assert(failAttempt.success === false && !failAttempt.locked, `Lockout Gerente: Tentativa incorreta ${i}/3 antes do bloqueio`);
    }
    const fail3rd = await storage.validateManagerPinAction('kiosk-b-isolated', '000000');
    assert(fail3rd.success === false && fail3rd.locked === true, 'Lockout Gerente: Bloqueia na 3ª tentativa errada');
    const lockoutStatus = await storage.getManagerLockoutStatus('kiosk-b-isolated');
    assert(lockoutStatus.locked === true && lockoutStatus.lockedRemainingSeconds > 0, 'Paridade getManagerLockoutStatus: Retorna estado bloqueado persistido no banco');

    // 4.7 Dispositivos autorizados + Pareamento atômico (redeemPairingTicketAtomic sem deadlock + índice parcial uq_kiosk_manager_device)
    const pairingTicket = await storage.createPairingTicketAtomic({
      kioskId: kioskAId,
      attendantId: managerAtt!.id,
      attendantName: managerAtt!.name,
      isManagerDevice: true,
      deviceLabel: 'Celular Principal Gerente',
      createdByOperatorId: approved.managerOperator.id,
    });
    const redeemRes = await storage.redeemPairingTicketAtomic({
      kioskId: kioskAId,
      ticketCode: pairingTicket.ticketCode,
      deviceId: 'dev_kioskA_mgr_01',
      deviceLabel: 'Celular Principal Gerente',
    });
    assert(redeemRes.success === true && redeemRes.device?.isManagerDevice === true, 'Paridade redeemPairingTicketAtomic: Resgata ticket em transação única sem deadlock');

    // Índice único parcial garante no máximo 1 aparelho gerente ativo por quiosque
    let uniqueMgrViolation = false;
    try {
      await pgHandle.pool.query(
        `INSERT INTO kiosk_authorized_devices (
          id, kiosk_id, device_id, device_label, attendant_name,
          is_manager_device, status, created_at, updated_at, created_by_operator_id
        ) VALUES ('dup_mgr_dev', $1, 'dev_kioskA_mgr_02', 'Outro Gerente', 'X', true, 'ativo', 1, 1, 'op')`,
        [kioskAId]
      );
    } catch (err: any) {
      uniqueMgrViolation = err.code === '23505';
    }
    assert(uniqueMgrViolation, 'Constraint Schema 009: Índice parcial uq_kiosk_manager_device impede 2 aparelhos principais ativos no mesmo quiosque');

    // 4.8 Fluxo Completo: Comanda + getActiveComandaByDevice + Pedido + Confirmação por PIN + Fechamento + Closed Receipt + Fechamento Diário
    const menuItemA = await storage.addMenuItem(kioskAId, {
      name: 'Isca de Peixe PG',
      category: 'Petiscos',
      description: 'Porção com limão',
      price: 60.0,
      prepTimeMinutes: 15,
      inStock: true,
      stockQuantity: 10,
    });

    const openA = await storage.openComandaAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 1,
      customerName: 'Cliente Praia PG',
      customerPhone: '48999991111',
      securityCode: '4455',
      peopleCount: 2,
      limitMode: 'total',
      spendingLimit: 300,
      registeredDeviceId: 'cli_dev_praia_01',
      registeredDeviceLabel: 'iPhone Cliente',
      customerPhoneProof: { verified: true, provider: 'test' },
    });
    assert(openA.status === 'Confirmado pelo Quiosque', 'Fluxo: Comanda aberta no guarda-sol #1 do Quiosque A');

    // getActiveComandaByDevice (#3)
    const activeByDev = await storage.getActiveComandaByDevice('cli_dev_praia_01');
    assert(
      activeByDev !== null && activeByDev.kioskId === kioskAId && activeByDev.umbrella.umbrellaNumber === 1,
      'Método #3 getActiveComandaByDevice: Localiza comanda ativa pelo deviceId'
    );
    const activeWrongKiosk = await storage.getActiveComandaByDevice('cli_dev_praia_01', 'kiosk-b-isolated');
    assert(activeWrongKiosk === null, 'Isolamento Multi-Kiosk: getActiveComandaByDevice não vaza comanda para outro kioskId');

    // Pedido com PIN de entrega + atualização de status + confirmação de recebimento
    const orderPlaced = await storage.placeOrder({
      kioskId: kioskAId,
      umbrellaNumber: 1,
      menuItemId: menuItemA.id,
      quantity: 2,
      orderedVia: 'Teclado',
      clientRequestId: 'etapa1_req_order_1',
    });
    assert(Boolean(orderPlaced.order.deliveryPin) && /^\d{4}$/.test(orderPlaced.order.deliveryPin!), 'Paridade Order: deliveryPin gerado e persistido no PostgreSQL');

    await storage.updateOrderStatus({
      kioskId: kioskAId,
      orderId: orderPlaced.order.id,
      newStatus: 'Aceite · Preparando',
      performedByAttendantId: managerAtt!.id,
      performedByAttendantName: managerAtt!.name,
    });
    await storage.updateOrderStatus({
      kioskId: kioskAId,
      orderId: orderPlaced.order.id,
      newStatus: 'Pronto para entrega',
      performedByAttendantId: managerAtt!.id,
      performedByAttendantName: managerAtt!.name,
    });
    const deliveredOrder = await storage.confirmOrderReceipt({
      kioskId: kioskAId,
      clientUmbrellaNumber: 1,
      orderId: orderPlaced.order.id,
      pin: orderPlaced.order.deliveryPin!,
    });
    assert(deliveredOrder.status === 'Entregue no Guarda-Sol', 'Paridade Entrega: Confirma entrega via PIN de 4 dígitos');

    // Fechamento de conta + criação automática de closed_comanda_receipts + getLatestClosedReceipt + saveClosedReceipt
    await storage.requestBillClosing({
      kioskId: kioskAId,
      umbrellaNumber: 1,
      peopleCount: 2,
      tipIncluded: true,
      paymentMethod: 'card_100',
    });
    await storage.acceptBillClosing({
      kioskId: kioskAId,
      umbrellaNumber: 1,
      attendantId: managerAtt!.id,
      attendantName: managerAtt!.name,
    });
    const finalized = await storage.finalizeBillClosing({
      kioskId: kioskAId,
      umbrellaNumber: 1,
      paymentEntries: [{ modality: 'credito', amount: 132.0 }],
      posAmountReceived: 132.0,
      posDifference: 0,
      closedByAttendantId: managerAtt!.id,
      closedByAttendantName: managerAtt!.name,
      closedByDeviceId: 'dev_kioskA_mgr_01',
    });
    assert(finalized.alreadyFinalized === false && finalized.umbrella.status === 'Livre', 'Fechamento: Finaliza comanda e libera guarda-sol');

    const receiptByDevice = await storage.getLatestClosedReceipt({
      kioskId: kioskAId,
      umbrellaNumber: 1,
      deviceId: 'cli_dev_praia_01',
    });
    assert(
      receiptByDevice !== null && receiptByDevice.subtotal === 120 && receiptByDevice.tipAmount === 12 && receiptByDevice.totalAmount === 132,
      'Método #4 getLatestClosedReceipt: Recupera extrato imutável criado por finalizeBillClosing com totais exatos (120 + 12 = 132)'
    );

    // Isolamento: Quiosque B não enxerga recibo do Quiosque A
    const receiptCrossKiosk = await storage.getLatestClosedReceipt({
      kioskId: 'kiosk-b-isolated',
      umbrellaNumber: 1,
      deviceId: 'cli_dev_praia_01',
    });
    assert(receiptCrossKiosk === null, 'Isolamento Multi-Kiosk: Recibo de comanda encerrada não vaza para outro quiosque');

    // saveClosedReceipt direto (#5)
    const manualReceipt = await storage.saveClosedReceipt({
      id: 'rcpt_manual_test_1',
      kioskId: 'kiosk-b-isolated',
      umbrellaNumber: 2,
      customerName: 'Cliente Manual B',
      comandaToken: 'tok_manual_b2',
      subtotal: 50,
      tipIncluded: true,
      tipAmount: 5,
      totalAmount: 55,
      peopleCount: 1,
      amountPerPerson: 55,
      paymentMethod: 'card_100',
      finalizedAt: Date.now(),
      items: [],
      status: 'cobrado_concluido',
      successMessage: 'OK',
      thankYouMessage: 'Obrigado',
      isReadOnly: true,
    });
    assert(manualReceipt.id === 'rcpt_manual_test_1', 'Método #5 saveClosedReceipt: Persiste extrato manualmente');
    const fetchedManual = await storage.getLatestClosedReceipt({
      kioskId: 'kiosk-b-isolated',
      comandaToken: 'tok_manual_b2',
    });
    assert(fetchedManual?.id === 'rcpt_manual_test_1' && fetchedManual.totalAmount === 55, 'Método #4 & #5: Consulta por comandaToken retorna extrato salvo');

    // Fechamento diário consolidado (comissão de 2% estritamente sobre subtotal = R$ 2,40)
    const dailySummary = await storage.getDailyClosingSummary(kioskAId);
    assert(dailySummary.pendingSalesSubtotal === 120 && dailySummary.pendingCommissionDue === 2.4,
      `Fechamento Diário: Comissão 2% sobre R$ 120,00 resulta em R$ 2,40 (obtido: ${dailySummary.pendingCommissionDue})`);
    assert(dailySummary.pendingTotalPosReceived === 132,
      `Fechamento Diário: Soma pos_amount_received corretamente (obtido: ${dailySummary.pendingTotalPosReceived})`);

    const cashClose = await storage.recordDailyCashClosing({
      kioskId: kioskAId,
      closedByOperatorId: approved.managerOperator.id,
      closedByOperatorName: approved.managerOperator.name,
      closedByRole: 'proprietario',
    });
    assert(cashClose.closing.commissionDue === 2.4 && cashClose.closing.dayTipsCollected === 12,
      'Fechamento Diário: Grava fechamento consolidado preservando subtotal, gorjeta e comissão');

    // 4.9 Cobertura das tabelas operacionais restantes: Atribuições, Sessões de Dispositivo, Zero Consumo, Admin Action Tickets e Bloqueio de PIN de Entrega
    const attWorker = await storage.createAttendant(kioskAId, {
      name: 'Lucas Garçom',
      role: 'atendente',
      pin: '135790',
      performedByOperatorId: approved.managerOperator.id,
    });
    await storage.assignUmbrellaAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 2,
      newAttendantId: managerAtt!.id,
      performedByOperatorId: approved.managerOperator.id,
      performedByName: approved.managerOperator.name,
      justification: 'Escala inicial',
    });
    await storage.requestUmbrellaTransferAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 2,
      targetAttendantId: attWorker.id,
      requestedByOperatorId: managerAtt!.id,
      requestedByName: managerAtt!.name,
    });
    const umbrellasWithPending = await storage.getUmbrellas(kioskAId);
    const umb2Pending = umbrellasWithPending.find((u) => u.umbrellaNumber === 2);
    assert(
      umb2Pending?.assignedAttendantId === managerAtt!.id &&
        umb2Pending?.transferStatus === 'solicitado' &&
        umb2Pending?.pendingTargetAttendantId === attWorker.id,
      'Paridade getUmbrellas: LEFT JOIN preenche responsável e transferência pendente'
    );
    await storage.confirmUmbrellaTransferAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 2,
      accepted: true,
      confirmedByOperatorId: attWorker.id,
      confirmedByName: attWorker.name,
    });
    const assignHist = await storage.getUmbrellaAssignmentHistory(kioskAId, 2);
    assert(assignHist.length >= 3, 'Paridade umbrella_assignment_history: Registra atribuição, solicitação e aceite');

    // Autenticação de atendente por PIN e sessão de dispositivo
    await storage.registerAuthorizedDeviceAtomic({
      kioskId: kioskAId,
      deviceId: 'dev_garcom_01',
      deviceLabel: 'Android Garçom',
      attendantId: attWorker.id,
      attendantName: attWorker.name,
      isManagerDevice: false,
      createdByOperatorId: approved.managerOperator.id,
    });
    const attAuthOk = await storage.authenticateAttendantPin({
      kioskId: kioskAId,
      attendantId: attWorker.id,
      pin: '135790',
      deviceId: 'dev_garcom_01',
      clientIp: '198.51.100.10',
    });
    assert(attAuthOk.success === true && Boolean(attAuthOk.sessionId), 'Paridade attendant_device_sessions: Cria sessão de dispositivo no login por PIN');
    assert((await storage.isDeviceSessionActive(attAuthOk.sessionId!)) === true, 'Paridade isDeviceSessionActive: Confirma sessão ativa');
    await storage.revokeDeviceSession(attAuthOk.sessionId!, approved.managerOperator.id);
    assert((await storage.isDeviceSessionActive(attAuthOk.sessionId!)) === false, 'Paridade revokeDeviceSession: Revoga sessão de dispositivo');

    // Ticket administrativo temporário (uso único)
    const actionTicket = await storage.createAdminActionTicket({
      kioskId: kioskAId,
      operatorId: approved.managerOperator.id,
      action: 'manage_devices',
    });
    assert(
      (await storage.validateAndConsumeAdminActionTicket(actionTicket.ticketId, kioskAId, 'manage_devices')) === true,
      'Paridade admin_action_tickets: Consome ticket válido uma única vez'
    );
    assert(
      (await storage.validateAndConsumeAdminActionTicket(actionTicket.ticketId, kioskAId, 'manage_devices')) === false,
      'Paridade admin_action_tickets: Bloqueia reutilização de ticket já consumido'
    );

    // Bloqueio por 3 tentativas incorretas no PIN de entrega + Encerramento sem consumo
    await storage.openComandaAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 3,
      customerName: 'Cliente Zero Consumo',
      customerPhone: '48999993333',
      securityCode: '8899',
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 100,
      registeredDeviceId: 'cli_zero_03',
      customerPhoneProof: { verified: true },
    });
    await storage.requestZeroConsumptionClosing({
      kioskId: kioskAId,
      umbrellaNumber: 3,
      registeredDeviceId: 'cli_zero_03',
    });
    const zeroConfirmed = await storage.confirmZeroConsumptionClosing({
      kioskId: kioskAId,
      umbrellaNumber: 3,
      attendantId: attWorker.id,
      attendantName: attWorker.name,
      deviceId: 'dev_garcom_01',
    });
    assert(
      zeroConfirmed.umbrella.status === 'Livre' && zeroConfirmed.closingRecord.totalAmount === 0,
      'Paridade zero_consumption_closings: Confirma encerramento sem consumo e libera guarda-sol'
    );

    // Bloqueio de 3 tentativas incorretas em confirmOrderReceipt
    await storage.openComandaAtomic({
      kioskId: kioskAId,
      umbrellaNumber: 4,
      customerName: 'Cliente PIN Lockout',
      customerPhone: '48999994444',
      securityCode: '7766',
      peopleCount: 1,
      limitMode: 'total',
      spendingLimit: 200,
      registeredDeviceId: 'cli_lock_04',
      customerPhoneProof: { verified: true },
    });
    const ordLock = await storage.placeOrder({
      kioskId: kioskAId,
      umbrellaNumber: 4,
      menuItemId: menuItemA.id,
      quantity: 1,
      orderedVia: 'Teclado',
      clientRequestId: 'etapa1_pin_lock_ord',
    });
    await storage.updateOrderStatus({
      kioskId: kioskAId,
      orderId: ordLock.order.id,
      newStatus: 'Pronto para entrega',
      performedByAttendantId: attWorker.id,
      performedByAttendantName: attWorker.name,
    });
    for (let attempt = 1; attempt <= 2; attempt++) {
      let failedMsg = '';
      try {
        await storage.confirmOrderReceipt({
          kioskId: kioskAId,
          clientUmbrellaNumber: 4,
          orderId: ordLock.order.id,
          pin: '0000',
        });
      } catch (err: any) {
        failedMsg = err.message;
      }
      assert(failedMsg.includes('PIN incorreto'), `Paridade Entrega Lockout: Tentativa ${attempt}/3 rejeitada`);
    }
    let lockedMsg = '';
    try {
      await storage.confirmOrderReceipt({
        kioskId: kioskAId,
        clientUmbrellaNumber: 4,
        orderId: ordLock.order.id,
        pin: '0000',
      });
    } catch (err: any) {
      lockedMsg = err.message;
    }
    assert(lockedMsg.includes('bloqueada temporariamente por 5 minutos'), 'Paridade Entrega Lockout: Bloqueia por 5 minutos na 3ª tentativa');

    console.log(`\n==================================================================`);
    console.log(`✅ TODOS OS ${passedCount} TESTES DA ETAPA 1 CONCLUÍDOS COM SUCESSO!`);
    console.log(`==================================================================\n`);
  } finally {
    await storage.close();
    await verifStorage.close();
    await pgHandle.cleanup();
  }
}

runTests().catch((err) => {
  console.error('❌ ERRO NA SUÍTE DE TESTES ETAPA 1:', err);
  process.exit(1);
});
