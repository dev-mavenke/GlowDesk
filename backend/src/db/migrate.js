import 'dotenv/config';
import pg from 'pg';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { poolConfig } from './config.js';
const { Pool } = pg;
if (!process.env.DATABASE_URL && !process.env.DATABASE_URL_UNPOOLED) throw new Error('DATABASE_URL or DATABASE_URL_UNPOOLED is required');
// Neon migrations should use the direct endpoint when it is configured. Keep
// DATABASE_URL as a compatibility fallback for non-Neon/dev environments.
const migrationUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
const pool = new Pool(poolConfig({ connectionString: migrationUrl, max: 1, connectionTimeoutMillis: 10000 }));
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
let client;
let locked = false;
try {
  client = await pool.connect();
  await client.query("SELECT pg_advisory_lock(hashtext('glowdesk:schema_migrations'))");
  locked = true;
  await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const files = (await readdir(dir)).filter(name => /^\d+.*\.sql$/.test(name)).sort();
  for (const name of files) {
    const exists = await client.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name]);
    if (exists.rowCount) continue;
    const sql = await readFile(path.join(dir, name), 'utf8');
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
      await client.query('COMMIT');
      console.log(`Applied ${name}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
  if (!files.length) console.log('No SQL migration files found');
  else console.log('Database migrations are up to date');
} finally {
  if (client && locked) await client.query("SELECT pg_advisory_unlock(hashtext('glowdesk:schema_migrations'))").catch(() => {});
  client?.release();
  await pool.end();
}
