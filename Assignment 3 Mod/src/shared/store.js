// Database-per-service, with a repository API that is the same whichever
// engine is behind it.
//
//   STORE_MODE=memory    (default) — nothing to install; the local demo and
//                        the automated tests
//   STORE_MODE=postgres  — production / Docker: each service owns ONE
//                        PostgreSQL database (DATABASE_URL) and has
//                        credentials for no other
//
// How the Postgres mode works — a write-through cache:
//   * On start, open() loads every table in the service's own database into
//     memory, so reads stay synchronous and fast (each service's data is
//     small: hundreds to low thousands of rows).
//   * Every insert/update/remove is applied in memory AND queued as SQL, in
//     order, on one connection queue.
//   * service.js holds each HTTP response until flush() confirms the queue has
//     reached the database. So a request is only ever acknowledged once its
//     writes are durable; if the database is down the caller gets 503, never a
//     false "201 Created".
//   * Each collection is a table (id text PRIMARY KEY, doc jsonb). Documents
//     stay documents — the fault reports and feedback that vary by category
//     are as natural here as in a document database.
//
// Each service constructs its own store and never touches another's. That is
// the ownership rule the architecture depends on.
//
// One running instance per service is assumed: atomic() serialises the
// critical section in process. Scaling a service to several replicas would
// need the lock moved into the database (SELECT ... FOR UPDATE) — see ADR 0004.

import { randomUUID } from 'node:crypto';

/** A single collection of documents, owned by exactly one service. */
class Collection {
  #rows = new Map();
  #seq = 0;
  #queue = Promise.resolve();
  #sink;

  constructor(name, sink = null) {
    this.name = name;
    this.#sink = sink;
  }

  /** Serialises a read-modify-write so two requests cannot interleave.
   *  This is the in-process equivalent of SELECT ... FOR UPDATE: it is what
   *  stops a capacity limit being over-subscribed under concurrent load. */
  atomic(fn) {
    const run = this.#queue.then(() => fn(this));
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }

  nextId(prefix = '') {
    this.#seq += 1;
    this.#sink?.seq(this.name, this.#seq);
    return prefix ? `${prefix}-${String(this.#seq).padStart(4, '0')}` : randomUUID();
  }

  insert(doc) {
    const id = doc.id ?? this.nextId();
    const row = { ...doc, id, createdAt: doc.createdAt ?? new Date().toISOString() };
    this.#rows.set(id, row);
    this.#sink?.upsert(this.name, row);
    return { ...row };
  }

  findById(id) {
    const row = this.#rows.get(id);
    return row ? { ...row } : null;
  }

  /** filter is a plain object of equality tests, or a predicate function. */
  find(filter = {}, { limit = 200, sort } = {}) {
    const test =
      typeof filter === 'function'
        ? filter
        : (row) => Object.entries(filter).every(([k, v]) => v === undefined || row[k] === v);
    let out = [...this.#rows.values()].filter(test).map((r) => ({ ...r }));
    if (sort) out.sort(sort);
    return out.slice(0, limit);
  }

  findOne(filter) {
    return this.find(filter, { limit: 1 })[0] ?? null;
  }

  update(id, patch) {
    const row = this.#rows.get(id);
    if (!row) return null;
    const next = { ...row, ...patch, id, updatedAt: new Date().toISOString() };
    this.#rows.set(id, next);
    this.#sink?.upsert(this.name, next);
    return { ...next };
  }

  remove(id) {
    const existed = this.#rows.delete(id);
    if (existed) this.#sink?.remove(this.name, id);
    return existed;
  }

  count(filter = {}) {
    return this.find(filter, { limit: Number.MAX_SAFE_INTEGER }).length;
  }

  get size() { return this.#rows.size; }

  clear() {
    this.#rows.clear();
    this.#seq = 0;
    this.#sink?.truncate(this.name);
  }

  /** Used by open(): fills the cache from the database without writing back. */
  _load(rows, seq) {
    for (const r of rows) this.#rows.set(r.id, r);
    this.#seq = Math.max(this.#seq, seq ?? 0);
  }

  /** Used by open(): from now on every write also goes to the database. */
  _attach(sink) { this.#sink = sink; }
}

// ---------------------------------------------------------------------------
// PostgreSQL write-through sink
// ---------------------------------------------------------------------------
const table = (collection) => `"c_${collection.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase()}"`;

class PostgresSink {
  #pool;
  #queue = Promise.resolve();
  #failure = null;
  #created = new Set();
  #log;

  constructor(pool, log) {
    this.#pool = pool;
    this.#log = log;
  }

  /** Runs SQL in strict order behind every earlier write. */
  #enqueue(sql, params) {
    this.#queue = this.#queue.then(async () => {
      if (this.#failure) return; // stop writing once a write has failed; flush() reports it
      try {
        await this.#pool.query(sql, params);
      } catch (err) {
        this.#failure = err;
        this.#log?.error('database write failed', { err: String(err.message ?? err) });
      }
    });
  }

  #ensure(collection) {
    if (this.#created.has(collection)) return;
    this.#created.add(collection);
    this.#enqueue(`CREATE TABLE IF NOT EXISTS ${table(collection)} (id text PRIMARY KEY, doc jsonb NOT NULL)`);
  }

  markExisting(collection) { this.#created.add(collection); }

  upsert(collection, row) {
    this.#ensure(collection);
    this.#enqueue(
      `INSERT INTO ${table(collection)} (id, doc) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET doc = EXCLUDED.doc`,
      [row.id, JSON.stringify(row)],
    );
  }

  remove(collection, id) {
    this.#ensure(collection);
    this.#enqueue(`DELETE FROM ${table(collection)} WHERE id = $1`, [id]);
  }

  truncate(collection) {
    this.#ensure(collection);
    this.#enqueue(`TRUNCATE ${table(collection)}`);
    this.#enqueue(`DELETE FROM "_seq" WHERE name = $1`, [collection]);
  }

  seq(collection, value) {
    this.#enqueue(
      `INSERT INTO "_seq" (name, value) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET value = GREATEST("_seq".value, EXCLUDED.value)`,
      [collection, value],
    );
  }

  /** Resolves once every queued write is in the database; rejects if any failed. */
  async flush() {
    await this.#queue;
    if (this.#failure) {
      const err = this.#failure;
      throw Object.assign(new Error(`Storage unavailable: ${err.message ?? err}`), { cause: err });
    }
  }

  /** After the database comes back, let writing resume. */
  resetFailure() { this.#failure = null; }
  get failed() { return Boolean(this.#failure); }
}

/** The store a service owns. One per service, never shared. */
export class Store {
  #collections = new Map();
  #pool = null;
  #sink = null;
  #opened = false;

  /**
   * @param {string} serviceName
   * @param {string} mode   memory | postgres
   * @param {object} [opts] { databaseUrl, log }
   */
  constructor(serviceName, mode = 'memory', opts = {}) {
    this.serviceName = serviceName;
    this.mode = mode === 'postgres' ? 'postgres' : 'memory';
    this.databaseUrl = opts.databaseUrl ?? '';
    this.log = opts.log;
    if (mode !== 'memory' && mode !== 'postgres') {
      throw new Error(`STORE_MODE "${mode}" is not supported — use "memory" or "postgres"`);
    }
    if (this.mode === 'postgres' && !this.databaseUrl) {
      throw new Error(`${serviceName}: STORE_MODE=postgres needs DATABASE_URL`);
    }
  }

  collection(name) {
    if (!this.#collections.has(name)) this.#collections.set(name, new Collection(name, this.#sink));
    return this.#collections.get(name);
  }

  /**
   * Connects and loads this service's data. Waits for the database to come up
   * (containers start in parallel), then fails loudly rather than run
   * without the data it is supposed to have.
   */
  async open({ attempts = 30, delayMs = 2000 } = {}) {
    if (this.#opened || this.mode === 'memory') { this.#opened = true; return; }
    const { default: pg } = await import('pg');
    this.#pool = new pg.Pool({ connectionString: this.databaseUrl, max: 4 });

    for (let i = 1; ; i++) {
      try {
        await this.#pool.query('SELECT 1');
        break;
      } catch (err) {
        if (i >= attempts) throw new Error(`${this.serviceName}: database not reachable — ${err.message}`);
        this.log?.warn('waiting for database', { attempt: i, err: err.message });
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    await this.#pool.query('CREATE TABLE IF NOT EXISTS "_seq" (name text PRIMARY KEY, value bigint NOT NULL)');
    const seqs = Object.fromEntries((await this.#pool.query('SELECT name, value FROM "_seq"')).rows
      .map((r) => [r.name, Number(r.value)]));
    const tables = (await this.#pool.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'c\\_%'`,
    )).rows.map((r) => r.table_name);

    this.#sink = new PostgresSink(this.#pool, this.log);
    // Routes took their collection objects when the service was built, before
    // the database was open. Load into those SAME objects and attach the sink
    // to them, so no route is left holding a stale copy.
    for (const t of tables) {
      const name = t.slice(2);
      const c = this.#collections.get(name) ?? this.collection(name);
      this.#sink.markExisting(name);
      const rows = (await this.#pool.query(`SELECT doc FROM "${t}"`)).rows.map((r) => r.doc);
      c._load(rows, seqs[name] ?? 0);
    }
    for (const c of this.#collections.values()) c._attach(this.#sink);
    this.#opened = true;
    this.log?.info('database loaded', {
      tables: this.#collections.size,
      rows: [...this.#collections.values()].reduce((s, c) => s + c.size, 0),
    });
  }

  /** True when the service has no data at all — the only time it seeds. */
  isEmpty() {
    return [...this.#collections.values()].every((c) => c.size === 0);
  }

  /** Waits until every write so far is durable. Memory mode: immediate. */
  async flush() {
    if (this.#sink) await this.#sink.flush();
  }

  /** For /health: can this service still persist what it is told? */
  async healthy() {
    if (this.mode === 'memory') return true;
    try {
      await this.#pool.query('SELECT 1');
      if (this.#sink?.failed) { this.#sink.resetFailure(); }
      return true;
    } catch { return false; }
  }

  async close() {
    try { await this.flush(); } catch { /* reported already */ }
    await this.#pool?.end();
  }

  reset() {
    for (const c of this.#collections.values()) c.clear();
  }
}
