import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertTestDbIsolation,
  OFFICIAL_OPERATIONS_DB_PATH,
  OFFICIAL_VERIFICATION_DB_PATH,
  PRAIAPAY_PROJECT_ROOT,
} from '../../src/server/storage/dbPaths.js';

export interface IsolatedTestDbContext {
  tempDir: string;
  operationsDbPath: string;
  verificationDbPath: string;
  createTempDbPath: (filename: string) => string;
  cleanup: () => void;
}

function resolveEnvCandidate(rawPath: string): string {
  return path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.resolve(PRAIAPAY_PROJECT_ROOT, rawPath);
}

function initIsolatedTestDb(): IsolatedTestDbContext {
  process.env.PRAIAPAY_TEST_MODE = 'true';
  if (!process.env.FORCE_STORAGE_ADAPTER?.trim()) {
    process.env.FORCE_STORAGE_ADAPTER = 'sqlite';
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-test-db-'));
  const defaultOpsPath = path.join(tempDir, 'operations.sqlite');
  const defaultVerifPath = path.join(tempDir, 'verification.sqlite');

  const existingOpsEnv = process.env.OPERATIONS_DB_PATH?.trim();
  if (existingOpsEnv) {
    const resolvedOps = existingOpsEnv === ':memory:' ? ':memory:' : resolveEnvCandidate(existingOpsEnv);
    assertTestDbIsolation({
      resolvedPath: resolvedOps,
      officialPath: OFFICIAL_OPERATIONS_DB_PATH,
      envVarName: 'OPERATIONS_DB_PATH',
    });
  } else {
    process.env.OPERATIONS_DB_PATH = defaultOpsPath;
  }

  const existingVerifEnv = process.env.VERIFICATION_DB_PATH?.trim();
  if (existingVerifEnv) {
    const resolvedVerif =
      existingVerifEnv === ':memory:' ? ':memory:' : resolveEnvCandidate(existingVerifEnv);
    assertTestDbIsolation({
      resolvedPath: resolvedVerif,
      officialPath: OFFICIAL_VERIFICATION_DB_PATH,
      envVarName: 'VERIFICATION_DB_PATH',
    });
  } else {
    process.env.VERIFICATION_DB_PATH = defaultVerifPath;
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignora erro de limpeza caso SO ainda esteja liberando handle
    }
  };

  process.once('exit', cleanup);

  return {
    tempDir,
    operationsDbPath: process.env.OPERATIONS_DB_PATH || defaultOpsPath,
    verificationDbPath: process.env.VERIFICATION_DB_PATH || defaultVerifPath,
    createTempDbPath: (filename: string) => {
      const safeName = path.basename(filename);
      return path.join(tempDir, safeName);
    },
    cleanup,
  };
}

export const isolatedTestDb = initIsolatedTestDb();
