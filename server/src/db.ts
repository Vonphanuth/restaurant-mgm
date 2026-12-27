import pg from 'pg';
import { config } from './config.js';

pg.types.setTypeParser(1700, Number); // numeric: every stored amount is well within double precision
pg.types.setTypeParser(20, Number); // bigint
pg.types.setTypeParser(1082, (v) => v); // date stays 'YYYY-MM-DD'

export type Row = Record<string, any>;
export type Db = Pick<pg.PoolClient, 'query'>;

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 15,
  options: `-c timezone=${config.timezone} -c jit=off`, // JIT adds ~0.5 s to short queries on small tables
});
pool.on('error', (e) => console.error('Idle database connection failed:', e.message));

export async function rows(db: Db, sql: string, params: unknown[] = []): Promise<Row[]> {
  return (await db.query(sql, params)).rows as Row[];
}
export async function one(db: Db, sql: string, params: unknown[] = []): Promise<Row | undefined> {
  return (await rows(db, sql, params))[0];
}
export async function tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export const bad = (message: string) => new HttpError(400, message);
export const conflict = (message: string) => new HttpError(409, message);

/** Fetch a row or fail with 404. */
export async function need(db: Db, what: string, sql: string, params: unknown[]): Promise<Row> {
  const row = await one(db, sql, params);
  if (!row) throw new HttpError(404, `${what} not found`);
  return row;
}

export interface Settings {
  [key: string]: string;
}
export async function settings(db: Db): Promise<Settings> {
  return Object.fromEntries((await rows(db, 'SELECT key, value FROM app_setting')).map((r) => [r.key, r.value]));
}
export async function fxRate(db: Db): Promise<number> {
  const r = await one(db, 'SELECT khr_per_usd FROM fx_rate WHERE rate_date <= current_date ORDER BY rate_date DESC LIMIT 1');
  if (!r) throw new HttpError(500, 'No exchange rate is configured');
  return r.khr_per_usd;
}
