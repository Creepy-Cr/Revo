/**
 * Applies the numbered SQL files in ./migrations, each once and in order.
 *
 * Every file runs in one transaction together with the row that records it, so
 * a failure leaves the database exactly as it was. Two deploys starting at the
 * same moment take turns on the lock.
 */
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set.');

const dir = new URL('./migrations/', import.meta.url);
const files = (await readdir(dir)).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

try {
  for (const name of files) {
    await client.query('BEGIN');
    try {
      await client.query("SET LOCAL lock_timeout = '10s'");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('revo-migrations'))");
      await client.query(
        'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const { rowCount } = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (!rowCount) {
        await client.query(await readFile(new URL(name, dir), 'utf8'));
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      }
      await client.query('COMMIT');
      console.log(`${rowCount ? 'already applied' : 'applied'}: ${name}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${name} failed and was rolled back: ${error.message}`);
    }
  }
} finally {
  await client.end();
}
