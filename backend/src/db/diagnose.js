import 'dotenv/config';
import dotenv from 'dotenv';
import pg from 'pg';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { databaseTarget, poolConfig } from './config.js';

const { Pool } = pg;

function errorCodes(error, found = new Set(), seen = new Set()) {
  if (!error || seen.has(error)) return found;
  seen.add(error);
  if (typeof error.code === 'string') found.add(error.code);
  for (const child of error.errors || []) errorCodes(child, found, seen);
  if (error.cause) errorCodes(error.cause, found, seen);
  return found;
}

function safeFailureCode(error) {
  const codes = [...errorCodes(error)];
  if (codes.length) return codes.join(', ');
  if (/timed?\s*out|timeout/i.test(String(error?.message || ''))) return 'ETIMEDOUT';
  return error?.name || 'unknown';
}

function tcpProbe(address, port) {
  return new Promise(resolve => {
    const socket = new net.Socket();
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(4000, () => finish('ETIMEDOUT'));
    socket.once('connect', () => finish('connected'));
    socket.once('error', error => finish(safeFailureCode(error)));
    socket.connect({ host: address.address, port, family: address.family });
  });
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Set it in backend/.env or the process environment.');
    process.exitCode = 1;
    return;
  }

  const envFilePath = path.resolve(process.cwd(), '.env');
  let envFileUrl;
  try { envFileUrl = dotenv.parse(await readFile(envFilePath, 'utf8')).DATABASE_URL; } catch {}
  const source = envFileUrl === process.env.DATABASE_URL
    ? `${path.basename(envFilePath)} matches the active DATABASE_URL (or both values match)`
    : envFileUrl
      ? 'process environment overrides the .env value'
      : 'process environment (no DATABASE_URL found in the current directory .env)';

  let target;
  let config;
  try {
    target = databaseTarget();
    config = poolConfig({ max: 1, idleTimeoutMillis: 1000, connectionTimeoutMillis: 8000 });
  } catch (error) {
    console.error(`Connection configuration is invalid: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Environment file: ${envFilePath}`);
  console.log(`DATABASE_URL source: ${source}`);
  console.log(`PostgreSQL target: ${target.hostname}:${target.port}`);
  console.log(`SSL: ${config.ssl === true ? 'enabled with certificate verification' : 'driver default (non-Neon target)'}`);
  if (target.hostname === 'host' || target.hostname.includes('example')) {
    console.error('The configured hostname looks like an example placeholder, not a Neon endpoint.');
    process.exitCode = 1;
    return;
  }

  try {
    const addresses = await lookup(target.hostname, { all: true, verbatim: true });
    console.log(`DNS: resolved ${addresses.filter(a => a.family === 4).length} IPv4 and ${addresses.filter(a => a.family === 6).length} IPv6 address(es)`);
    const v4 = addresses.find(a => a.family === 4);
    const v6 = addresses.find(a => a.family === 6);
    const [tcp4, tcp6] = await Promise.all([v4 && tcpProbe(v4, target.port), v6 && tcpProbe(v6, target.port)]);
    if (tcp4) console.log(`Raw TCP IPv4: ${tcp4}`);
    if (tcp6) console.log(`Raw TCP IPv6: ${tcp6}`);
  } catch (error) {
    console.error(`DNS lookup failed for ${target.hostname}:${target.port}; error code: ${safeFailureCode(error)}`);
    process.exitCode = 1;
    return;
  }

  const pool = new Pool(config);
  try {
    const client = await pool.connect();
    try { await client.query('SELECT 1'); }
    finally { client.release(); }
    console.log(`PostgreSQL connection succeeded for ${target.hostname}:${target.port}; SELECT 1 succeeded.`);
  } catch (error) {
    console.error(`PostgreSQL connection failed for ${target.hostname}:${target.port}; error code: ${safeFailureCode(error)}.`);
    console.error('Credentials and the full connection string were not printed.');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }

  // Compare a real family-constrained connection. Keep the Neon hostname in
  // the URL so TLS certificate verification and SNI remain hostname-based.
  const ipv4Config = poolConfig({ max: 1, idleTimeoutMillis: 1000, connectionTimeoutMillis: 8000, forceIPv4: true });
  const ipv4Pool = new Pool(ipv4Config);
  try {
    const client = await ipv4Pool.connect();
    try { await client.query('SELECT 1'); }
    finally { client.release(); }
    console.log(`PostgreSQL IPv4-only diagnostic succeeded for ${target.hostname}:${target.port}; SELECT 1 succeeded with certificate verification.`);
  } catch (error) {
    console.error(`PostgreSQL IPv4-only diagnostic failed for ${target.hostname}:${target.port}; error code: ${safeFailureCode(error)}.`);
  } finally {
    await ipv4Pool.end();
  }
}

main().catch(error => {
  console.error(`Diagnostic failed; error code: ${safeFailureCode(error)}.`);
  process.exitCode = 1;
});
