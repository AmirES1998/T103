import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';

export type DbClient = Pick<PoolClient, 'query'>;

export type TransactionOptions = {
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
};

export type Database = ReturnType<typeof openDatabase>;

const MIGRATION_LOCK_KEY = 103_2026_01;

export function openDatabase(connectionString: string, onError: () => void) {
  const pool = new Pool({
    connectionString,
    max: 20,
    connectionTimeoutMillis: 3000,
    query_timeout: 10000,
  });
  pool.on('error', onError);

  async function query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    return pool.query<T>(text, params);
  }

  async function withTransaction<T>(
    fn: (client: PoolClient) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (options?.lockTimeoutMs !== undefined) {
        await client.query(`SET LOCAL lock_timeout = '${Math.max(1, Math.trunc(options.lockTimeoutMs))}ms'`);
      }
      if (options?.statementTimeoutMs !== undefined) {
        await client.query(`SET LOCAL statement_timeout = '${Math.max(1, Math.trunc(options.statementTimeoutMs))}ms'`);
      }
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function migrate(migrationsDir = resolve(process.cwd(), 'migrations')) {
    const files = readdirSync(migrationsDir)
      .filter(name => name.endsWith('.sql'))
      .sort();
    await withTransaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      const applied = await client.query<{ version: string }>('SELECT version FROM schema_migrations');
      const appliedSet = new Set(applied.rows.map(row => row.version));
      for (const file of files) {
        if (appliedSet.has(file)) continue;
        const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      }
    });
  }

  return {
    pool,
    query,
    withTransaction,
    migrate,
    async ready() {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    close: () => pool.end(),
  };
}
