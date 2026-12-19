/**
 * PRAIAPAY — Fábrica de Armazenamento de Verificação
 * 
 * Centraliza a resolução do mecanismo de persistência de OTP e sessões:
 * - Em ambientes locais e testes normais: utiliza SqliteVerificationStorage.
 * - Em produção (NODE_ENV === 'production'): exige estritamente PostgreSQL
 *   (PostgresVerificationStorage) e bloqueia expressamente fallback para SQLite.
 */

import type { IVerificationStorage } from './IVerificationStorage.js';
import { SqliteVerificationStorage } from './SqliteVerificationStorage.js';
import { PostgresVerificationStorage } from './PostgresVerificationStorage.js';
import { hasPostgresEnvConfig, resolvePostgresPoolConfig } from './postgresConfig.js';

class VerificationStorageFactory {
  private static instance: IVerificationStorage | null = null;

  public static getSelectedAdapterName(): 'postgres' | 'sqlite' {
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

  public static getStorage(): IVerificationStorage {
    if (this.instance) {
      return this.instance;
    }

    if (this.getSelectedAdapterName() === 'postgres') {
      if (!hasPostgresEnvConfig()) {
        const errorMsg =
          'CRITICAL CONFIGURATION ERROR: PostgreSQL is strictly required for verification storage in production (NODE_ENV=production). ' +
          'Silent fallback to local SQLite is prohibited. Configure DATABASE_URL or Cloud SQL connection parameters.';
        console.error(errorMsg);
        throw new Error(errorMsg);
      }

      this.instance = new PostgresVerificationStorage(resolvePostgresPoolConfig());
      return this.instance;
    }

    this.instance = new SqliteVerificationStorage();
    return this.instance;
  }

  public static resetInstance(): void {
    this.instance = null;
  }
}

export const verificationStorage: IVerificationStorage = new Proxy({} as IVerificationStorage, {
  get(_target, prop) {
    const instance = VerificationStorageFactory.getStorage();
    const value = Reflect.get(instance, prop, instance);
    return typeof value === 'function' ? value.bind(instance) : value;
  },
});

export { VerificationStorageFactory };
