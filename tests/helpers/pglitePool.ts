import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type pg from 'pg';

export interface IsolatedPostgresHandle {
  pool: pg.Pool;
  db: PGlite;
  dataDir: string;
  cleanup: () => Promise<void>;
}

/**
 * Adapta uma instância isolada do motor PostgreSQL em WebAssembly (@electric-sql/pglite)
 * para a interface `pg.Pool` usada pelos adaptadores e pelo migrador SQL.
 */
export async function createIsolatedTempPostgresPool(): Promise<IsolatedPostgresHandle> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'praiapay-pg-isolated-'));
  const db = new PGlite(dataDir);
  await db.waitReady;

  let lockChain: Promise<void> = Promise.resolve();

  const executeQuery = async (textOrConfig: any, values?: any[]) => {
    const sql = typeof textOrConfig === 'string' ? textOrConfig : String(textOrConfig?.text || '');
    const params = Array.isArray(values)
      ? values
      : Array.isArray(textOrConfig?.values)
        ? textOrConfig.values
        : undefined;

    if (params && params.length > 0) {
      const res = await db.query(sql, params);
      return {
        rows: res.rows as any[],
        rowCount: res.affectedRows ?? res.rows.length,
        command: '',
        oid: 0,
        fields: res.fields as any[],
      };
    }

    const trimmed = sql.trim().replace(/;+\s*$/, '');
    const isMultiStatement = trimmed.includes(';') || /\bDO\s+\$\$/i.test(trimmed);

    if (isMultiStatement) {
      const results = await db.exec(sql);
      const last = results[results.length - 1];
      return {
        rows: (last?.rows ?? []) as any[],
        rowCount: last?.affectedRows ?? (last?.rows?.length ?? 0),
        command: '',
        oid: 0,
        fields: (last?.fields ?? []) as any[],
      };
    }

    const res = await db.query(sql);
    return {
      rows: res.rows as any[],
      rowCount: res.affectedRows ?? res.rows.length,
      command: '',
      oid: 0,
      fields: res.fields as any[],
    };
  };

  const pool = {
    query: executeQuery,
    connect: async () => {
      let releaseLock!: () => void;
      const myTurn = lockChain;
      lockChain = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await myTurn;

      let released = false;
      return {
        query: executeQuery,
        release: () => {
          if (!released) {
            released = true;
            releaseLock();
          }
        },
      };
    },
    on: () => pool,
    end: async () => {
      // Gerenciado pelo cleanup()
    },
  } as unknown as pg.Pool;

  return {
    pool,
    db,
    dataDir,
    cleanup: async () => {
      try {
        await db.close();
      } catch {
        // ignore
      }
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}
