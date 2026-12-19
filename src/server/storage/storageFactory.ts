/**
 * PRAIAPAY — Fábrica de Armazenamento de Operações
 * 
 * Centraliza a resolução do mecanismo de armazenamento:
 * - Em ambientes de teste e desenvolvimento local (NODE_ENV !== 'production'),
 *   disponibiliza SqliteOperationsStorage para execução offline e rápida.
 * - Em produção (NODE_ENV === 'production'), exige explicitamente PostgreSQL
 *   e proíbe expressamente fallback silencioso para SQLite.
 */

import type { IOperationsStorage } from './IOperationsStorage.js';
import {
  getSqliteOperationsStorage,
  resetSqliteOperationsStorageSingleton,
} from './SqliteOperationsStorage.js';
import { PostgresOperationsStorage } from './PostgresOperationsStorage.js';
import { hasPostgresEnvConfig, resolvePostgresPoolConfig } from './postgresConfig.js';

export type StorageAdapterType = 'postgres' | 'sqlite';

class OperationsStorageFactory {
  private static instance: IOperationsStorage | null = null;

  public static getSelectedAdapterName(): StorageAdapterType {
    const isProduction = process.env.NODE_ENV === 'production';
    if (isProduction) {
      return 'postgres';
    }

    const explicitAdapter = process.env.FORCE_STORAGE_ADAPTER?.trim();
    if (explicitAdapter) {
      return explicitAdapter === 'postgres' ? 'postgres' : 'sqlite';
    }

    if (process.env.SQL_HOST?.trim()) {
      return 'postgres';
    }

    return 'sqlite';
  }

  public static getStorage(): IOperationsStorage {
    if (this.instance) {
      return this.instance;
    }

    const adapter = this.getSelectedAdapterName();

    if (adapter === 'postgres') {
      if (!hasPostgresEnvConfig()) {
        const errorMsg =
          'CRITICAL CONFIGURATION ERROR: PostgreSQL is strictly required in production (NODE_ENV=production). ' +
          'Silent fallback to local SQLite is prohibited. Configure DATABASE_URL or Cloud SQL connection parameters.';
        console.error(errorMsg);
        throw new Error(errorMsg);
      }

      this.instance = new PostgresOperationsStorage(resolvePostgresPoolConfig());
      return this.instance;
    }

    // Em desenvolvimento ou testes normais, utiliza explicitamente SQLite oficial (instanciado sob demanda)
    this.instance = getSqliteOperationsStorage();
    return this.instance;
  }

  public static setTestStorageOverride(override: IOperationsStorage | null): void {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('setTestStorageOverride is forbidden in production.');
    }
    this.instance = override;
  }

  public static resetInstance(): void {
    this.instance = null;
    resetSqliteOperationsStorageSingleton();
  }
}

export const operationsStorage: IOperationsStorage = new Proxy({} as IOperationsStorage, {
  get(_target, prop) {
    const instance = OperationsStorageFactory.getStorage();
    const value = Reflect.get(instance, prop, instance);
    return typeof value === 'function' ? value.bind(instance) : value;
  },
});

export { OperationsStorageFactory };
