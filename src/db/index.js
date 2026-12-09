// Database adapter. Supports PostgreSQL (pg) and embedded PGlite with the same
// API. Every query runs inside a transaction that carries the tenant context
// (app.practice_id) so Row-Level Security policies apply (§15.2, §17.4).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const here = path.dirname(fileURLToPath(import.meta.url));

let driver = null; // { kind, raw }
let useAppRole = false; // true when the connecting role is a superuser (PGlite); we SET ROLE pca_app.

// Serialize PGlite transactions (single connection).
let chain = Promise.resolve();
function serialize(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

export async function initDb() {
  if (driver) return;
  if (config.databaseUrl) {
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    driver = { kind: 'pg', raw: pool };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    if (!config.pgliteDir.startsWith('memory://')) fs.mkdirSync(config.pgliteDir, { recursive: true });
    const db = await PGlite.create(config.pgliteDir);
    driver = { kind: 'pglite', raw: db };
  }
  await migrate();
}

export async function closeDb() {
  if (!driver) return;
  if (driver.kind === 'pg') await driver.raw.end();
  else await driver.raw.close();
  driver = null;
}

async function rawExec(sql) {
  if (driver.kind === 'pg') return driver.raw.query(sql);
  return driver.raw.exec(sql);
}

async function migrate() {
  const sql = fs.readFileSync(path.join(here, 'schema.sql'), 'utf8');
  await rawExec(sql);
  const roleRows = await rawQuery(`select rolsuper from pg_roles where rolname = current_user`);
  const isSuper = roleRows[0]?.rolsuper === true;
  if (isSuper) {
    // Superusers bypass RLS; run application queries as a restricted role.
    await rawExec(fs.readFileSync(path.join(here, 'roles.sql'), 'utf8'));
    useAppRole = true;
  }
  const { seedReferenceData } = await import('./seed.js');
  await seedReferenceData();
}

async function rawQuery(sql, params = []) {
  const r = await driver.raw.query(sql, params);
  return r.rows;
}

function makeQ(exec) {
  const q = async (sql, params = []) => (await exec(sql, params)).rows;
  q.one = async (sql, params = []) => (await exec(sql, params)).rows[0] ?? null;
  return q;
}

/**
 * Run fn(q) in a transaction.
 * ctx.practiceId -> tenant context for RLS.
 * ctx.system     -> cross-tenant system context (token resolution, scheduled jobs,
 *                   platform aggregates). Use narrowly; callers audit what they do.
 */
export async function tx(ctx, fn) {
  if (typeof ctx === 'function') { fn = ctx; ctx = {}; }
  const setup = async (exec) => {
    if (useAppRole) await exec('set local role pca_app');
    await exec(`select set_config('app.practice_id', $1, true), set_config('app.system', $2, true)`,
      [ctx.practiceId || '', ctx.system ? 'on' : 'off']);
  };
  if (driver.kind === 'pg') {
    const client = await driver.raw.connect();
    try {
      await client.query('begin');
      const exec = (s, p) => client.query(s, p);
      await setup(exec);
      const out = await fn(makeQ(exec));
      await client.query('commit');
      return out;
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
  return serialize(() => driver.raw.transaction(async (t) => {
    const exec = (s, p) => t.query(s, p);
    await setup(exec);
    return fn(makeQ(exec));
  }));
}

export const sys = (fn) => tx({ system: true }, fn);
export const tenant = (practiceId, fn) => tx({ practiceId }, fn);
