import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { SCHEMA_SQL } from './schema.ts';

export interface Queryable {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db extends Queryable {
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Real Postgres when DATABASE_URL is set, otherwise embedded Postgres (PGlite) in WMS_DATA_DIR
 * (default <project>/.data/wms). PGlite is single-process: don't run the CLI while the MCP server is up.
 */
export async function openDb(): Promise<Db> {
  const url = process.env.DATABASE_URL;
  const dataDir = process.env.WMS_DATA_DIR ?? fileURLToPath(new URL('../../.data/wms', import.meta.url));
  const db = url ? pgDbFromUrl(url) : new PGlite(ensureDir(dataDir));
  await db.exec(SCHEMA_SQL);
  return db;
}

/** Throwaway in-memory database for tests and evals. */
export async function openMemoryDb(): Promise<Db> {
  const db = new PGlite();
  await db.exec(SCHEMA_SQL);
  return db;
}

function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

function pgDbFromUrl(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString });
  return {
    query: <T>(sql: string, params?: unknown[]) => pool.query(sql, params) as unknown as Promise<{ rows: T[] }>,
    exec: (sql: string) => pool.query(sql),
    close: () => pool.end(),
    async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({
          query: <R>(sql: string, params?: unknown[]) => client.query(sql, params) as unknown as Promise<{ rows: R[] }>,
        });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
