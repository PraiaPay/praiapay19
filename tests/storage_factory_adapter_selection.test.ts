/**
 * Testes direcionados de seleção de adaptador em:
 * - OperationsStorageFactory.getSelectedAdapterName()
 * - VerificationStorageFactory.getSelectedAdapterName()
 *
 * Não grava nem abre conexões reais com o banco de dados.
 */

import './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import { OperationsStorageFactory } from '../src/server/storage/storageFactory.js';
import { VerificationStorageFactory } from '../src/server/storage/verificationStorageFactory.js';
import { PostgresOperationsStorage } from '../src/server/storage/PostgresOperationsStorage.js';
import { PostgresVerificationStorage } from '../src/server/storage/PostgresVerificationStorage.js';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { SqliteVerificationStorage } from '../src/server/storage/SqliteVerificationStorage.js';

async function runTests() {
  const backupEnv = { ...process.env };
  let passed = 0;

  const check = (cond: boolean, label: string) => {
    assert.ok(cond, label);
    passed++;
    console.log(`✅ SUCESSO: ${label}`);
  };

  try {
    // Base limpa de env
    const resetVars = () => {
      delete process.env.NODE_ENV;
      delete process.env.FORCE_STORAGE_ADAPTER;
      delete process.env.SQL_HOST;
      delete process.env.SQL_DB_NAME;
      delete process.env.SQL_USER;
      delete process.env.SQL_PASSWORD;
      delete process.env.DATABASE_URL;
      delete process.env.DB_HOST;
      delete process.env.INSTANCE_CONNECTION_NAME;
      OperationsStorageFactory.resetInstance();
      VerificationStorageFactory.resetInstance();
    };

    // 1. SQL_HOST definido + FORCE_STORAGE_ADAPTER ausente -> 'postgres' em qualquer NODE_ENV
    for (const nodeEnv of ['development', 'test', undefined, 'production'] as const) {
      resetVars();
      if (nodeEnv !== undefined) {
        process.env.NODE_ENV = nodeEnv;
      }
      process.env.SQL_HOST = '/app/cloudsql/proj:us-west2:inst';
      process.env.SQL_DB_NAME = 'cloud_sql_development_database';
      process.env.SQL_USER = 'app_user';
      process.env.SQL_PASSWORD = 'fake_test_password';

      check(
        OperationsStorageFactory.getSelectedAdapterName() === 'postgres',
        `OperationsStorageFactory seleciona postgres com SQL_HOST e sem FORCE_STORAGE_ADAPTER (NODE_ENV=${String(nodeEnv)})`
      );
      check(
        VerificationStorageFactory.getSelectedAdapterName() === 'postgres',
        `VerificationStorageFactory seleciona postgres com SQL_HOST e sem FORCE_STORAGE_ADAPTER (NODE_ENV=${String(nodeEnv)})`
      );

      const ops = OperationsStorageFactory.getStorage();
      const verif = VerificationStorageFactory.getStorage();
      check(
        ops instanceof PostgresOperationsStorage,
        `OperationsStorageFactory.getStorage() instancia PostgresOperationsStorage (NODE_ENV=${String(nodeEnv)})`
      );
      check(
        verif instanceof PostgresVerificationStorage,
        `VerificationStorageFactory.getStorage() instancia PostgresVerificationStorage (NODE_ENV=${String(nodeEnv)})`
      );
      await ops.close();
      if (verif instanceof PostgresVerificationStorage) {
        await verif.close();
      }
    }

    // 2. Prioridade explícita de FORCE_STORAGE_ADAPTER='sqlite' mesmo com SQL_HOST definido (não-produção)
    resetVars();
    process.env.NODE_ENV = 'development';
    process.env.SQL_HOST = '/app/cloudsql/proj:us-west2:inst';
    process.env.FORCE_STORAGE_ADAPTER = 'sqlite';
    check(
      OperationsStorageFactory.getSelectedAdapterName() === 'sqlite',
      'OperationsStorageFactory respeita FORCE_STORAGE_ADAPTER=sqlite mesmo com SQL_HOST definido'
    );
    check(
      VerificationStorageFactory.getSelectedAdapterName() === 'sqlite',
      'VerificationStorageFactory respeita FORCE_STORAGE_ADAPTER=sqlite mesmo com SQL_HOST definido'
    );
    const forcedSqliteOps = OperationsStorageFactory.getStorage();
    const forcedSqliteVerif = VerificationStorageFactory.getStorage();
    check(
      forcedSqliteOps instanceof SqliteOperationsStorage,
      'OperationsStorageFactory.getStorage() instancia SqliteOperationsStorage quando FORCE_STORAGE_ADAPTER=sqlite'
    );
    check(
      forcedSqliteVerif instanceof SqliteVerificationStorage,
      'VerificationStorageFactory.getStorage() instancia SqliteVerificationStorage quando FORCE_STORAGE_ADAPTER=sqlite'
    );

    // 3. Prioridade explícita de FORCE_STORAGE_ADAPTER='postgres' sem SQL_HOST
    resetVars();
    process.env.NODE_ENV = 'development';
    process.env.FORCE_STORAGE_ADAPTER = 'postgres';
    check(
      OperationsStorageFactory.getSelectedAdapterName() === 'postgres',
      'OperationsStorageFactory respeita FORCE_STORAGE_ADAPTER=postgres sem SQL_HOST'
    );
    check(
      VerificationStorageFactory.getSelectedAdapterName() === 'postgres',
      'VerificationStorageFactory respeita FORCE_STORAGE_ADAPTER=postgres sem SQL_HOST'
    );

    // 4. Sem SQL_HOST e sem FORCE_STORAGE_ADAPTER em dev/test/undefined -> 'sqlite'
    for (const nodeEnv of ['development', 'test', undefined] as const) {
      resetVars();
      if (nodeEnv !== undefined) {
        process.env.NODE_ENV = nodeEnv;
      }
      check(
        OperationsStorageFactory.getSelectedAdapterName() === 'sqlite',
        `OperationsStorageFactory mantém sqlite sem SQL_HOST (NODE_ENV=${String(nodeEnv)})`
      );
      check(
        VerificationStorageFactory.getSelectedAdapterName() === 'sqlite',
        `VerificationStorageFactory mantém sqlite sem SQL_HOST (NODE_ENV=${String(nodeEnv)})`
      );
    }

    // 5. SQL_HOST com apenas espaços em branco não ativa postgres
    resetVars();
    process.env.NODE_ENV = 'development';
    process.env.SQL_HOST = '   ';
    check(
      OperationsStorageFactory.getSelectedAdapterName() === 'sqlite' &&
        VerificationStorageFactory.getSelectedAdapterName() === 'sqlite',
      'SQL_HOST com espaços em branco preserva fallback sqlite'
    );

    // 6. Produção sem SQL_HOST mantém comportamento fail-fast ('postgres')
    resetVars();
    process.env.NODE_ENV = 'production';
    check(
      OperationsStorageFactory.getSelectedAdapterName() === 'postgres' &&
        VerificationStorageFactory.getSelectedAdapterName() === 'postgres',
      'NODE_ENV=production mantém seleção obrigatória de postgres'
    );
    assert.throws(
      () => OperationsStorageFactory.getStorage(),
      /PostgreSQL is strictly required in production/,
      'OperationsStorageFactory mantém fail-fast em produção sem Postgres'
    );
    passed++;
    console.log('✅ SUCESSO: OperationsStorageFactory mantém fail-fast em produção sem Postgres');
    assert.throws(
      () => VerificationStorageFactory.getStorage(),
      /PostgreSQL is strictly required for verification storage in production/,
      'VerificationStorageFactory mantém fail-fast em produção sem Postgres'
    );
    passed++;
    console.log('✅ SUCESSO: VerificationStorageFactory mantém fail-fast em produção sem Postgres');

    console.log(`\n🎉 TODOS OS ${passed} TESTES DIRECIONADOS PASSARAM!`);
  } finally {
    OperationsStorageFactory.resetInstance();
    VerificationStorageFactory.resetInstance();
    process.env = backupEnv;
  }
}

runTests().catch((err) => {
  console.error('❌ FALHA NO TESTE:', err);
  process.exit(1);
});
