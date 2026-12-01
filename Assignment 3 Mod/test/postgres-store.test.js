// PERSISTENCE — the PostgreSQL store, against a real PostgreSQL.
//
// Runs when TEST_DATABASE_URL points at an empty, throwaway database:
//   docker run -d --name sc-test-pg -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:16-alpine
//   $env:TEST_DATABASE_URL="postgres://postgres:test@127.0.0.1:55432/postgres"; npm test
// Skipped otherwise, so `npm test` still needs nothing installed. CI provides
// a Postgres service container and runs it on every push.
//
// What is proven: data survives a restart; IDs continue rather than collide;
// seeding happens only on an empty database; and a request whose write cannot
// be saved is answered 503, never with a false success.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const URL = process.env.TEST_DATABASE_URL;
const skip = URL ? false : 'set TEST_DATABASE_URL to run the PostgreSQL tests';

const { Store } = await import('../src/shared/store.js');

let pg;
before(async () => {
  if (skip) return;
  pg = new (await import('pg')).default.Pool({ connectionString: URL });
  // A clean slate: drop the tables a previous run left behind.
  const { rows } = await pg.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema='public' AND (table_name LIKE 'c\\_%' OR table_name = '_seq')`);
  for (const r of rows) await pg.query(`DROP TABLE "${r.table_name}"`);
});
after(async () => { await pg?.end(); });

const open = async () => {
  const s = new Store('persistence-test', 'postgres', { databaseUrl: URL });
  s.collection('things'); // declared before open, as routes do at build time
  await s.open();
  return s;
};

test('a record written before a restart is there after it', { skip }, async () => {
  const a = await open();
  const things = a.collection('things');
  const t = things.insert({ id: things.nextId('THG'), name: 'first', tags: ['x'] });
  things.update(t.id, { name: 'renamed' });
  const gone = things.insert({ id: things.nextId('THG'), name: 'to delete' });
  things.remove(gone.id);
  await a.close();

  const b = await open();
  const rows = b.collection('things').find({});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'renamed', 'the update survived');
  assert.deepEqual(rows[0].tags, ['x'], 'nested document fields survive');
  await b.close();
});

test('IDs continue after a restart instead of colliding', { skip }, async () => {
  const a = await open();
  const id = a.collection('things').nextId('THG');
  await a.close();
  const b = await open();
  const next = b.collection('things').nextId('THG');
  assert.ok(next > id, `${next} must come after ${id}`);
  await b.close();
});

test('a collection first used after start is persisted too', { skip }, async () => {
  const a = await open();
  a.collection('late').insert({ id: 'L1', v: 1 });
  await a.close();
  const b = await open();
  assert.equal(b.collection('late').findById('L1')?.v, 1);
  await b.close();
});

test('a service seeds an empty database once, never again', { skip }, async () => {
  process.env.STORE_MODE = 'postgres';
  process.env.DATABASE_URL = URL;
  const { build } = await import('../src/services/module-catalogue/index.js?seed-test');
  const first = build();
  await first.start({ port: 19691, register: false });
  const before_ = first.ctx.store.collection('modules').count();
  await first.stop();

  const second = build();
  await second.start({ port: 19692, register: false });
  assert.equal(second.ctx.store.collection('modules').count(), before_, 'restart must not duplicate seed data');
  await second.stop();
  delete process.env.STORE_MODE;
});

test('if the database is down, a write is answered 503 — never a false success', { skip }, async () => {
  const s = new Store('persistence-test', 'postgres', { databaseUrl: URL });
  await s.open();
  // Break the table out from under the store, as a failed disk or a dropped
  // connection would: the next write cannot land.
  await pg.query('ALTER TABLE "c_things" RENAME TO "c_things_moved"');
  s.collection('things').insert({ id: 'X1' });
  await assert.rejects(s.flush(), /Storage unavailable/);
  await pg.query('ALTER TABLE "c_things_moved" RENAME TO "c_things"');
  await s.close();
});
