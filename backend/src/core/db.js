import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '../../../db/migrations');

const TRANSIENT_PG_CODES = new Set([
  '08000',
  '08003',
  '08006',
  '08001',
  '08004',
  '57P01',
  '57P02',
  '57P03',
]);

const TRANSIENT_NODE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
]);

function isTransientConnectionError(err) {
  if (!err) return false;
  if (TRANSIENT_PG_CODES.has(err.code)) return true;
  if (TRANSIENT_NODE_CODES.has(err.code)) return true;
  const msg = String(err.message || '');
  return (
    msg.includes('Connection terminated') ||
    msg.includes('connection timeout') ||
    msg.includes('timeout exceeded when trying to connect') ||
    msg.includes('Client has encountered a connection error') ||
    msg.includes('the database system is starting up')
  );
}

/**
 * Chuan hoa connectionString va cau hinh SSL cho pg Pool.
 * Loai bo sslmode khoi URL de pg-connection-string khong ghi de tuy chon ssl
 * (tranh loi SELF_SIGNED_CERT_IN_CHAIN tren Windows/mang noi bo va tat canh bao pg v8.13+).
 */
function buildPoolOptions(connectionString) {
  let cleanConnectionString = connectionString;
  let useSsl = process.env.PGSSLMODE === 'require';

  try {
    const parsed = new URL(connectionString);
    const sslMode = parsed.searchParams.get('sslmode');
    if (sslMode && sslMode !== 'disable') {
      useSsl = true;
    }
    if (parsed.hostname.includes('neon.tech')) {
      useSsl = true;
    }
    parsed.searchParams.delete('sslmode');
    cleanConnectionString = parsed.toString();
  } catch {
    if (
      connectionString.includes('sslmode=require') ||
      connectionString.includes('neon.tech')
    ) {
      useSsl = true;
    }
  }

  const strictVerify = process.env.PG_SSL_REJECT_UNAUTHORIZED === 'true';

  return {
    connectionString: cleanConnectionString,
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 30_000,
    ssl: useSsl ? { rejectUnauthorized: strictVerify } : undefined,
  };
}

let pool = null;

export function getPool() {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('Thieu bien moi truong DATABASE_URL');
  }

  pool = new Pool(buildPoolOptions(connectionString));

  pool.on('error', (err) => {
    console.error('[db] Loi tren idle client cua pg pool:', err.message);
  });

  return pool;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withConnectRetry(operation, { maxAttempts = 4, baseDelayMs = 400 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      if (!isTransientConnectionError(err) || attempt === maxAttempts) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      console.warn(
        `[db] Loi ket noi tam thoi (lan ${attempt}/${maxAttempts}), thu lai sau ${delay}ms: ${err.message}`
      );
      await sleep(delay);
    }
  }
  throw lastError;
}

/**
 * Thuc thi mot cau truy van don le voi co che thu lai khi DB dang thuc day.
 */
export async function query(text, params = [], client = null) {
  if (client) {
    return client.query(text, params);
  }
  return withConnectRetry(() => getPool().query(text, params));
}

/**
 * Chay mot ham nghiep vu trong MOT transaction PostgreSQL.
 * Thu lai khi ket noi/BEGIN gap loi tam thoi (vi du Neon Postgres dang thuc day).
 */
export async function withTransaction(fn, { maxAttempts = 3 } = {}) {
  return withConnectRetry(
    async () => {
      const client = await getPool().connect();
      let started = false;
      try {
        await client.query('BEGIN');
        started = true;
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        if (started) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackErr) {
            console.error('[db] ROLLBACK that bai:', rollbackErr.message);
          }
        }
        throw err;
      } finally {
        client.release();
      }
    },
    { maxAttempts }
  );
}

/**
 * Chay cac file SQL trong db/migrations theo thu tu ten file va luu vet vao schema_migrations.
 */
export async function runMigrations() {
  await query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const entries = await fs.readdir(MIGRATIONS_DIR);
  const sqlFiles = entries.filter((name) => name.endsWith('.sql')).sort();

  const { rows } = await query('SELECT version FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.version));

  const newlyApplied = [];

  for (const filename of sqlFiles) {
    if (applied.has(filename)) continue;

    const fullPath = path.join(MIGRATIONS_DIR, filename);
    const sql = await fs.readFile(fullPath, 'utf8');

    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [filename]);
    });

    newlyApplied.push(filename);
    console.log(`[db] Da ap dung migration: ${filename}`);
  }

  return newlyApplied;
}

export async function closePool() {
  if (pool) {
    const current = pool;
    pool = null;
    await current.end();
  }
}