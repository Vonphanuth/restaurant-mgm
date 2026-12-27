import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { pool } from './db.js';

/** Apply each SQL file once, in order, each in its own transaction, under a lock so two containers cannot race. */
export async function migrate() {
  const db = await pool.connect();
  try {
    await db.query('SELECT pg_advisory_lock(727001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await db.query('SELECT name FROM schema_migration')).rows.map((r) => r.name));
    const files = (await fs.readdir(config.migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await fs.readFile(path.join(config.migrationsDir, f), 'utf8');
      try {
        await db.query('BEGIN');
        await db.query(sql);
        await db.query('INSERT INTO schema_migration (name) VALUES ($1)', [f]);
        await db.query('COMMIT');
        console.log(`Applied migration ${f}`);
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      }
    }
    console.log(`Database schema is up to date (${files.length} migration${files.length === 1 ? '' : 's'})`);
  } finally {
    await db.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    db.release();
  }
}
