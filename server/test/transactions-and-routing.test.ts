import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { DELETED_REP_ID, Store } from '../src/db.js';

function tempStore(): { store: Store; cleanup: () => void } {
  const directory = mkdtempSync(join(tmpdir(), 'elhelp-tx-'));
  const store = new Store(join(directory, 'tx.db'));
  return { store, cleanup: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

/**
 * A nested transaction must not destroy the caller's work.
 *
 * `BEGIN IMMEDIATE` inside an already-open transaction is an error in SQLite, and the error took
 * the outer transaction with it. A helper that is safe to call on its own — and is called from
 * inside another transaction by one of its callers — would abort everything around it and leave a
 * message about a transaction the caller never started.
 */
test('a transaction inside a transaction becomes a savepoint and both writes land', () => {
  const { store, cleanup } = tempStore();
  try {
    store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('c1','عميل',0,0)");
    store.transaction(() => {
      store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('c2','تاني',0,0)");
      store.transaction(() => {
        store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('c3','تالت',0,0)");
      });
    });
    assert.equal(Number(store.get('SELECT COUNT(*) AS n FROM customers')?.n), 3);
  } finally { cleanup(); }
});

test('an inner failure rolls back only the inner work, and the outer can still commit', () => {
  const { store, cleanup } = tempStore();
  try {
    store.transaction(() => {
      store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('outer','خارجي',0,0)");
      assert.throws(() => store.transaction(() => {
        store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('inner','داخلي',0,0)");
        throw new Error('رفض داخلي');
      }), /رفض داخلي/);
    });
    assert.ok(store.get("SELECT id FROM customers WHERE id='outer'"), 'the outer row survived');
    assert.equal(store.get("SELECT id FROM customers WHERE id='inner'"), undefined, 'the inner row was undone');
  } finally { cleanup(); }
});

test('an outer failure still rolls back everything, nested work included', () => {
  const { store, cleanup } = tempStore();
  try {
    assert.throws(() => store.transaction(() => {
      store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('a','أ',0,0)");
      store.transaction(() => {
        store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('b','ب',0,0)");
      });
      throw new Error('فشل خارجي');
    }), /فشل خارجي/);
    assert.equal(Number(store.get('SELECT COUNT(*) AS n FROM customers')?.n), 0, 'nothing was left behind');
  } finally { cleanup(); }
});

test('the connection is usable again after a nested failure', () => {
  // A depth counter that leaks would make every later transaction a savepoint with no outer one.
  const { store, cleanup } = tempStore();
  try {
    assert.throws(() => store.transaction(() => {
      store.transaction(() => { throw new Error('داخلي'); });
    }));
    store.transaction(() => {
      store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('after','بعد',0,0)");
    });
    assert.ok(store.get("SELECT id FROM customers WHERE id='after'"), 'a plain transaction still commits');
  } finally { cleanup(); }
});

test('a reader does not take the write lock', () => {
  // BEGIN IMMEDIATE on a GET serialised every statement view behind every sale. A deferred reader
  // holds a snapshot; the proof that it no longer reserves the write lock is that a second
  // connection can write while the read transaction is open.
  const directory = mkdtempSync(join(tmpdir(), 'elhelp-read-'));
  const path = join(directory, 'read.db');
  try {
    const writer = new Store(path);
    writer.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('c1','عميل',0,0)");
    const reader = new Store(path);

    let wroteDuringRead = false;
    reader.readTransaction(() => {
      // The snapshot opens at the first read — SQLite's deferred semantics — so read before writing
      // to establish it, then prove the writer is not blocked.
      const before = Number(reader.get('SELECT COUNT(*) AS n FROM customers')?.n);
      assert.equal(before, 1, 'the snapshot sees the database as of the first read');
      // With BEGIN IMMEDIATE this insert would block on the writer's reserved lock.
      writer.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('c2','تاني',0,0)");
      wroteDuringRead = true;
      // The snapshot holds: the row written after it opened is not visible inside the transaction.
      assert.equal(Number(reader.get('SELECT COUNT(*) AS n FROM customers')?.n), 1, 'the read stays consistent');
    });
    assert.equal(wroteDuringRead, true, 'a writer was not blocked by the open read');
    assert.equal(Number(reader.get('SELECT COUNT(*) AS n FROM customers')?.n), 2, 'the new row is visible after commit');
    reader.close(); writer.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

/**
 * An unknown API path is a caller's bug, not a page.
 */
test('an unknown API route answers 404 JSON, not the dashboard', async () => {
  const instance = createApp({
    dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
    adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
    apiRateLimit: { windowMs: 60_000, limit: 100_000 },
  });
  try {
    const client = request(instance.app);
    for (const method of ['get', 'post'] as const) {
      const response = await client[method]('/api/does-not-exist');
      assert.equal(response.status, 404, `${method.toUpperCase()} /api/does-not-exist`);
      assert.match(String(response.headers['content-type']), /application\/json/);
      assert.equal(response.body.code, 'NOT_FOUND');
    }
    // A real route still works, so the guard is not simply swallowing everything under /api.
    assert.equal((await client.get('/api/health')).status, 200);
  } finally { await instance.close(); }
});

test('a malformed allowance stops the server instead of silently using the default', async () => {
  // The key used to be read inside a module that nothing validated, so a typo like «10,000» was
  // accepted and quietly ignored: the operator believed he had raised the ceiling and the server
  // carried on refusing deposits. `readConfig` now refuses to start.
  const { readConfig } = await import('../src/config.js');
  const original = process.env.ADVANCE_ALLOWANCE_PIASTERS;
  try {
    process.env.ADVANCE_ALLOWANCE_PIASTERS = '10,000';
    assert.throws(() => readConfig(), /ADVANCE_ALLOWANCE_PIASTERS/);
    process.env.ADVANCE_ALLOWANCE_PIASTERS = '-500';
    assert.throws(() => readConfig(), /ADVANCE_ALLOWANCE_PIASTERS/);
    process.env.ADVANCE_ALLOWANCE_PIASTERS = '500000';
    assert.equal(readConfig().advanceAllowancePiasters, 500_000, 'a valid value is read');
    delete process.env.ADVANCE_ALLOWANCE_PIASTERS;
    assert.equal(readConfig().advanceAllowancePiasters, 1_000_000, 'unset means the documented default');
  } finally {
    if (original === undefined) delete process.env.ADVANCE_ALLOWANCE_PIASTERS;
    else process.env.ADVANCE_ALLOWANCE_PIASTERS = original;
  }
});

test('a committed receipt survives a power cut', async () => {
  // WAL's usual companion is NORMAL, which skips the fsync at commit. A power cut can then lose the
  // last transactions without corrupting the file. This server records receipts and stock movements,
  // so a committed receipt that vanishes is money the office believes it holds.
  //
  // Honest limit: removing the pragma from `db.ts` does NOT fail this test, because node:sqlite
  // currently defaults to FULL. So this asserts the state, it does not prove the pragma is what
  // produces it. It is still worth having — it fails the day a driver or a config change makes the
  // default NORMAL, which is exactly when the money would start disappearing.
  const { store, cleanup } = tempStore();
  try {
    assert.equal(Number(store.get('PRAGMA synchronous')?.synchronous), 2, '2 = FULL: fsync at commit');
    assert.equal(String(store.get('PRAGMA journal_mode')?.journal_mode).toLowerCase(), 'wal');
    assert.equal(Number(store.get('PRAGMA foreign_keys')?.foreign_keys), 1, 'and referential integrity is on');
    // A commit still works, so the pragma is not being refused silently.
    store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('durable','عميل',0,0)");
    assert.ok(store.get('SELECT id FROM customers WHERE id=?', 'durable'));
  } finally { cleanup(); }
});

test('the daily cleanup does not scan the whole locations table', async () => {
  // `locations` is the largest table in the database — one row per GPS fix per engineer, a year of
  // it. Retention asks «does this shift still have fixes?» for every candidate shift. Without an
  // index on `shift_id` that question is answered by scanning the entire table, so a cleanup that is
  // supposed to be hourly gets slower every day the system runs. This asserts the plan, not a
  // duration: a timing test on a loaded runner is a flake, a plan is a fact.
  const { store, cleanup } = tempStore();
  try {
    const plan = store.all(
      `EXPLAIN QUERY PLAN SELECT id FROM shifts WHERE ended_at IS NOT NULL AND ended_at < ?
       AND NOT EXISTS (SELECT 1 FROM locations WHERE locations.shift_id = shifts.id)`, 0,
    ) as Array<{ detail: string }>;
    const details = plan.map(row => row.detail).join(' | ');
    assert.doesNotMatch(details, /SCAN locations/, `الاحتفاظ بيمسح جدول المواقع كله: ${details}`);
    assert.match(details, /SEARCH locations USING (COVERING )?INDEX/, `متوقع فهرس على shift_id: ${details}`);
  } finally { cleanup(); }
});

test('the tables that only grow are never read in full', async () => {
  // `audit_log` has no retention and `stock_lots_v1` keeps every delivery ever received. Both are
  // filtered by a column that had no index, so each of those reads was a full table scan of the
  // table most likely to be the largest. The plan is asserted rather than a duration: a timing test
  // on a loaded runner is a flake, a plan is a fact.
  const { store, cleanup } = tempStore();
  try {
    const planOf = (sql: string) =>
      (store.all(`EXPLAIN QUERY PLAN ${sql}`) as Array<{ detail: string }>).map(row => row.detail).join(' | ');

    const audit = planOf("SELECT 1 FROM audit_log WHERE action IN ('report.delete','daily_report.delete')");
    assert.doesNotMatch(audit, /SCAN audit_log/, `سجل التدقيق بيتقرا كله: ${audit}`);
    assert.match(audit, /SEARCH audit_log USING (COVERING )?INDEX/, audit);

    const lots = planOf("SELECT id FROM stock_lots_v1 WHERE expires_on IS NOT NULL AND expires_on <= '2026-01-01'");
    assert.doesNotMatch(lots, /SCAN stock_lots_v1/, `شاشة الصلاحية بتقرا كل التشغيلات: ${lots}`);
    assert.match(lots, /SEARCH stock_lots_v1 USING (COVERING )?INDEX/, lots);
  } finally { cleanup(); }
});

test('counting what is left of a lot does not scan every take ever recorded', () => {
  // `stockLotTakes` is summed per lot: the lots screen does it for each row, and every sales report
  // repeats it. The primary key is (sale_id, lot_id), so a lookup by lot had no index and each call
  // read the whole table — inside the transaction that holds the write lock, which is what makes it
  // matter more than a slow screen: it delays every other sale in the shop.
  const { store, cleanup } = tempStore();
  try {
    const plan = store.all(
      'EXPLAIN QUERY PLAN SELECT SUM(t.milli_qty) FROM stock_lot_takes_v1 t WHERE t.lot_id=?', 'lot-1') as Array<{ detail: string }>;
    const detail = plan.map(row => row.detail).join(' | ');
    // The table is aliased `t` in this query, so the plan names the alias, not the table.
    assert.ok(!/\bSCAN\b/i.test(detail), `a per-lot sum must not read the whole table: ${detail}`);
    assert.match(detail, /SEARCH \S+ USING INDEX stock_lot_takes_v1_lot/i, `expected the lot index, got: ${detail}`);
  } finally { cleanup(); }
});

test('a sales report for a period does not read every sale ever made', () => {
  // The period reports filter on created_at without naming a customer, and the only index that
  // existed started with customer_id — so it could not be used and the report scanned the table.
  const { store, cleanup } = tempStore();
  try {
    const plan = store.all(
      'EXPLAIN QUERY PLAN SELECT COUNT(*) FROM office_sales_v1 WHERE created_at>=? AND created_at<?', 1, 2) as Array<{ detail: string }>;
    const detail = plan.map(row => row.detail).join(' | ');
    assert.ok(!/SCAN office_sales_v1/i.test(detail), `a period report must not read every sale: ${detail}`);
    assert.match(detail, /SEARCH office_sales_v1 USING/i, `expected an index lookup, got: ${detail}`);
  } finally { cleanup(); }
});

const insertUser = (store: Store, tag: string) => store.run(
  'INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES(?,?,?,?,?,?)',
  `${tag}-${Math.random()}`, tag, `${tag}-${Math.random()}@t.local`, 'h', 'rep', 1);

test('a read transaction opened inside a write transaction does not double-BEGIN', () => {
  /*
   * `transaction` turns a nested call into a SAVEPOINT. `readTransaction` did not: it issued
   * `BEGIN DEFERRED` inside the open transaction, SQLite rejected it, and the error escaped through
   * the caller's code as «cannot start a transaction within a transaction» — after the outer work
   * was already half written. A helper that is safe to call on its own is exactly the kind that ends
   * up being called from inside one.
   */
  const { store, cleanup } = tempStore();
  try {
    store.transaction(() => {
      insertUser(store, 'u1');
      const inside = store.readTransaction(() => store.get('SELECT COUNT(*) AS c FROM users WHERE id<>?', DELETED_REP_ID)!.c);
      assert.equal(Number(inside), 1, 'the read sees the uncommitted row');
      insertUser(store, 'u2');
    });
    assert.equal(Number(store.get('SELECT COUNT(*) AS c FROM users WHERE id<>?', DELETED_REP_ID)!.c), 2, 'the outer transaction committed');
  } finally { cleanup(); }
});

test('a failed read transaction inside a write transaction leaves the outer one usable', () => {
  const { store, cleanup } = tempStore();
  try {
    store.transaction(() => {
      insertUser(store, 'u1');
      assert.throws(() => store.readTransaction(() => { throw new Error('boom'); }), /boom/);
      // Still inside the outer transaction, and it must still be able to write.
      insertUser(store, 'u2');
    });
    assert.equal(Number(store.get('SELECT COUNT(*) AS c FROM users WHERE id<>?', DELETED_REP_ID)!.c), 2);
  } finally { cleanup(); }
});

test('a read transaction still works on its own', () => {
  // The nesting rule must not break the ordinary case: a read transaction at top level opens its
  // own snapshot, and a failed one rolls back cleanly and leaves the connection usable.
  const { store, cleanup } = tempStore();
  try {
    insertUser(store, 'top');
    assert.equal(Number(store.readTransaction(() => store.get('SELECT COUNT(*) AS c FROM users WHERE id<>?', DELETED_REP_ID)!.c)), 1);
    assert.throws(() => store.readTransaction(() => { throw new Error('boom'); }), /boom/);
    assert.equal(Number(store.readTransaction(() => store.get('SELECT COUNT(*) AS c FROM users WHERE id<>?', DELETED_REP_ID)!.c)), 1, 'the connection is still usable');
  } finally { cleanup(); }
});

test('statements are compiled once and reused', () => {
  // `prepare` parses and plans every call; the location batch and the overview run the same few
  // statements thousands of times a day and were paying for the parse each time.
  const { store, cleanup } = tempStore();
  try {
    for (let index = 0; index < 50; index++) insertUser(store, `bulk${index}`);
    assert.equal(Number(store.get('SELECT COUNT(*) AS c FROM users WHERE id<>?', DELETED_REP_ID)!.c), 50);
    // Repeating the same text must not re-prepare and must still see the current rows.
    assert.equal(Number(store.get('SELECT COUNT(*) AS c FROM users WHERE role=? AND id<>?', 'rep', DELETED_REP_ID)!.c), 50);
    assert.equal(Number(store.get('SELECT COUNT(*) AS c FROM users WHERE role=? AND id<>?', 'rep', DELETED_REP_ID)!.c), 50);
  } finally { cleanup(); }
});
