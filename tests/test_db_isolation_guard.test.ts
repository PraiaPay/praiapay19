/**
 * PRAIAPAY — Teste de Proteção e Isolamento dos Bancos Oficiais em Suítes de Teste
 *
 * Comprova que:
 * 1. A execução padrão de testes resolve exclusivamente bancos temporários em os.tmpdir().
 * 2. Tentativa direta de instanciar SqliteOperationsStorage com o caminho oficial é bloqueada antes de abrir o arquivo.
 * 3. Tentativa direta de instanciar SqliteVerificationStorage com o caminho oficial é bloqueada antes de abrir o arquivo.
 * 4. Processo de teste sem OPERATIONS_DB_PATH é interrompido com [TEST_DB_ISOLATION_ERROR].
 * 5. Execução de critical_scenarios.test.ts com OPERATIONS_DB_PATH apontando para o banco oficial é bloqueada imediatamente.
 */

import { isolatedTestDb } from './helpers/isolatedTestDb.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  assertTestDbIsolation,
  isTestExecutionContext,
  OFFICIAL_OPERATIONS_DB_PATH,
  OFFICIAL_VERIFICATION_DB_PATH,
  PRAIAPAY_PROJECT_ROOT,
} from '../src/server/storage/dbPaths.js';
import { SqliteOperationsStorage } from '../src/server/storage/SqliteOperationsStorage.js';
import { SqliteVerificationStorage } from '../src/server/storage/SqliteVerificationStorage.js';

function runIsolationGuardTests() {
  console.log('=== INICIANDO TESTES DO GUARD DE ISOLAMENTO DO BANCO OFICIAL ===\n');

  // 1. Confirma contexto de teste e caminhos temporários isolados
  assert.equal(isTestExecutionContext(), true, 'isTestExecutionContext() deve retornar true na suíte');
  const resolvedOps = path.resolve(process.env.OPERATIONS_DB_PATH || '');
  const resolvedVerif = path.resolve(process.env.VERIFICATION_DB_PATH || '');
  assert.notEqual(
    resolvedOps,
    path.resolve(OFFICIAL_OPERATIONS_DB_PATH),
    'OPERATIONS_DB_PATH em testes não pode apontar para o banco oficial'
  );
  assert.notEqual(
    resolvedVerif,
    path.resolve(OFFICIAL_VERIFICATION_DB_PATH),
    'VERIFICATION_DB_PATH em testes não pode apontar para o banco oficial de verificação'
  );
  assert.equal(
    resolvedOps.startsWith(path.resolve(os.tmpdir())),
    true,
    'OPERATIONS_DB_PATH padrão dos testes deve ficar dentro de os.tmpdir()'
  );
  console.log('✅ 1. Contexto de teste usa exclusivamente caminhos temporários isolados.');

  // 2. Bloqueio direto ao tentar abrir SqliteOperationsStorage no caminho oficial
  const officialOpsExistsBefore = fs.existsSync(OFFICIAL_OPERATIONS_DB_PATH);
  const officialOpsMtimeBefore = officialOpsExistsBefore
    ? fs.statSync(OFFICIAL_OPERATIONS_DB_PATH).mtimeMs
    : null;

  assert.throws(
    () => new SqliteOperationsStorage(OFFICIAL_OPERATIONS_DB_PATH),
    /\[TEST_DB_ISOLATION_ERROR\]/,
    'Deve bloquear abertura de SqliteOperationsStorage no caminho oficial'
  );
  console.log('✅ 2. SqliteOperationsStorage bloqueou abertura do banco oficial.');

  // 3. Bloqueio direto ao tentar abrir SqliteVerificationStorage no caminho oficial
  assert.throws(
    () => new SqliteVerificationStorage(OFFICIAL_VERIFICATION_DB_PATH),
    /\[TEST_DB_ISOLATION_ERROR\]/,
    'Deve bloquear abertura de SqliteVerificationStorage no caminho oficial'
  );
  console.log('✅ 3. SqliteVerificationStorage bloqueou abertura do banco oficial de verificação.');

  // 4. Bloqueio cruzado (caminho relativo ao oficial)
  assert.throws(
    () =>
      assertTestDbIsolation({
        resolvedPath: path.resolve(PRAIAPAY_PROJECT_ROOT, '.data/../.data/praiapay_operations.sqlite'),
        officialPath: OFFICIAL_OPERATIONS_DB_PATH,
        envVarName: 'OPERATIONS_DB_PATH',
      }),
    /\[TEST_DB_ISOLATION_ERROR\]/,
    'Deve bloquear caminho relativo/normalizado equivalente ao banco oficial'
  );
  console.log('✅ 4. Normalização de caminho bloqueou tentativa com traversal.');

  // 5. Subprocesso em modo teste com OPERATIONS_DB_PATH ausente deve abortar antes de abrir o banco oficial
  const cleanEnv = { ...process.env };
  delete cleanEnv.OPERATIONS_DB_PATH;
  delete cleanEnv.VERIFICATION_DB_PATH;
  cleanEnv.PRAIAPAY_TEST_MODE = 'true';

  let failedWhenUnset = false;
  try {
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        "import { SqliteOperationsStorage } from './src/server/storage/SqliteOperationsStorage.js'; new SqliteOperationsStorage();",
      ],
      { cwd: PRAIAPAY_PROJECT_ROOT, env: cleanEnv, stdio: 'pipe' }
    );
  } catch (err: any) {
    const stderr = String(err?.stderr || '') + String(err?.stdout || '');
    if (stderr.includes('[TEST_DB_ISOLATION_ERROR]')) {
      failedWhenUnset = true;
    }
  }
  assert.equal(
    failedWhenUnset,
    true,
    'Subprocesso de teste sem OPERATIONS_DB_PATH deve falhar com [TEST_DB_ISOLATION_ERROR]'
  );
  console.log('✅ 5. Subprocesso de teste sem OPERATIONS_DB_PATH foi abortado com segurança.');

  // 6. critical_scenarios.test.ts com OPERATIONS_DB_PATH apontando para o banco oficial deve abortar imediatamente
  const poisonedEnv = {
    ...process.env,
    OPERATIONS_DB_PATH: OFFICIAL_OPERATIONS_DB_PATH,
  };
  let blockedCriticalOnOfficial = false;
  try {
    execFileSync(
      path.resolve(PRAIAPAY_PROJECT_ROOT, 'node_modules/.bin/tsx'),
      ['tests/critical_scenarios.test.ts'],
      { cwd: PRAIAPAY_PROJECT_ROOT, env: poisonedEnv, stdio: 'pipe' }
    );
  } catch (err: any) {
    const stderr = String(err?.stderr || '') + String(err?.stdout || '');
    if (stderr.includes('[TEST_DB_ISOLATION_ERROR]')) {
      blockedCriticalOnOfficial = true;
    }
  }
  assert.equal(
    blockedCriticalOnOfficial,
    true,
    'critical_scenarios.test.ts deve abortar imediatamente se OPERATIONS_DB_PATH apontar para o banco oficial'
  );
  console.log('✅ 6. critical_scenarios.test.ts abortou imediatamente quando apontado para o banco oficial.');

  // 7. Verifica que o banco oficial não teve mtime alterado durante nenhuma das tentativas
  if (officialOpsExistsBefore) {
    const officialOpsMtimeAfter = fs.statSync(OFFICIAL_OPERATIONS_DB_PATH).mtimeMs;
    assert.equal(
      officialOpsMtimeAfter,
      officialOpsMtimeBefore,
      'mtime do banco oficial deve permanecer inalterado'
    );
  }
  console.log('✅ 7. Banco oficial permaneceu 100% intocado.');

  isolatedTestDb.cleanup();
  console.log('\n=== TODOS OS TESTES DO GUARD DE ISOLAMENTO PASSARAM ===');
}

runIsolationGuardTests();
