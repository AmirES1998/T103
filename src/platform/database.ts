import { Pool } from 'pg';

export function openDatabase(connectionString: string, onError: () => void) {
  const pool = new Pool({
    connectionString, max: 10, connectionTimeoutMillis: 2000, query_timeout: 2500
  });
  pool.on('error', onError);
  return {
    async ready() {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    close: () => pool.end()
  };
}
