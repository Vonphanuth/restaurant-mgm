import { pool } from './db.js';
import { migrate } from './migrate.js';
import { seed } from './seed.js';

const command = process.argv[2];
try {
  if (command === 'migrate') await migrate();
  else if (command === 'seed') await seed(true);
  else throw new Error('Usage: cli <migrate|seed>');
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
