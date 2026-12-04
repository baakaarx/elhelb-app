import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { Store } from '../src/db.js';

/**
 * The corrections screen is where the office looks for «where did the stock go». A sale is
 * explained by its invoice and a stocktake by its count — a movement somebody typed by hand was the
 * only one that moved the balance with no line anywhere. `kind` could not fix it: the sale writes
 * `out` too, and distinguishes itself only by the Arabic prose in `note`.
 */

async function harness() {
  const directory = mkdtempSync(join(tmpdir(), 'elhelp-stocksource-'));
  const instance = createApp({
    dbPath: join(directory, 'source.db'), production: false, timezone: 'Africa/Cairo',
    adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
    apiRateLimit: { windowMs: 60_000, limit: 100_000 },
  });
  const client = request(instance.app);
  const login = await client.post('/api/auth/login').send({ email: 'office@test.local', password: 'AdminPassword123!' });
  const office = { Authorization: `Bearer ${login.body.token}` };
  return {
    store: instance.store as Store, client, office,
    cleanup: async () => { await instance.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('a hand-entered write-down appears on the corrections screen', async () => {
  const { store, client, office, cleanup } = await harness();
  try {
    const warehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: 'مخزن التسويات' })).body.warehouse.id;
    const product = (await client.post('/api/warehouse/products').set(office).send({
      name: `منتج مصدر ${Date.now()}`, category: 'other', unit: 'كرتونة', unitSize: '12',
    })).body.product.id;
    // An opening balance, so the shelf has something to lose.
    assert.equal((await client.post('/api/warehouse/movements').set(office).send({
      id: crypto.randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 20,
    })).status, 201);
    // Something happened to the shelf in the aisle: 20 became 17, and nobody recorded a sale.
    assert.equal((await client.post('/api/warehouse/movements').set(office).send({
      id: crypto.randomUUID(), kind: 'out', productId: product, fromWarehouseId: warehouse, qty: 3,
      note: 'تلف في الرف',
    })).status, 201);

    const settlements = await client.get('/api/stock/settlements').set(office);
    assert.equal(settlements.status, 200, JSON.stringify(settlements.body));
    assert.ok(Array.isArray(settlements.body.manualOut), 'the payload carries the section at all');
    const line = settlements.body.manualOut.find((row: any) => row.productName.startsWith('منتج مصدر'));
    assert.ok(line, 'the write-down is on the screen');
    assert.equal(line.qty, 3);
    assert.equal(line.reason, 'تلف في الرف', 'the office sees the operator\'s own words');
    assert.equal(line.warehouseName, 'مخزن التسويات');
    // Recorded in the store, not derived from a note prefix.
    assert.equal(store.get('SELECT source FROM inventory_movements WHERE kind=? AND note=?', 'out', 'تلف في الرف')?.source, 'manual');
  } finally { await cleanup(); }
});

test('a sale does not leak into the corrections screen as a write-down', async () => {
  // The whole reason `source` was needed: a sale writes the same `kind='out'`. Filtering on the
  // kind alone would report every invoice line as stock somebody lost.
  const { store, cleanup } = await harness();
  try {
    store.run("INSERT INTO warehouses(id,name,created_at) VALUES ('w1','مخزن',0)");
    store.run("INSERT INTO products(id,name,unit,unit_size,created_at,updated_at) VALUES ('p1','منتج','كرتونة','12',0,0)");
    store.run("INSERT INTO warehouse_stock(warehouse_id,product_id,milli_qty) VALUES ('w1','p1',30000)");
    store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_name,created_at)
      VALUES ('m-sale','out','p1','w1',NULL,1000,'صرف للفاتورة رقم 12','sale','مكتب',1)`);
    store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_name,created_at)
      VALUES ('m-manual','out','p1','w1',NULL,2000,'جرد يدوي','manual','مكتب',2)`);
    const rows = store.all("SELECT id FROM inventory_movements WHERE kind='out' AND source='manual'");
    assert.deepEqual(rows.map((row: any) => row.id), ['m-manual'], 'only the hand-entered one is a settlement');
  } finally { await cleanup(); }
});

test('an existing database gains the column and its old movements are classified', async () => {
  // The migration must run on a database that already holds rows, and it must not claim to know
  // more than it does: a row whose note matches nothing the server writes is 'unknown', not
  // 'manual'. Putting a guessed entry on a loss-review screen is worse than leaving it out.
  //
  // The old shape is produced by building a real database and then reshaping the table, rather
  // than by hand-writing a schema: hand-written schema drifts from the real one and fails for
  // reasons that have nothing to do with the migration (`db.exec` on the first statement).
  const directory = mkdtempSync(join(tmpdir(), 'elhelp-stocksource-mig-'));
  const path = join(directory, 'old.db');
  try {
    const first = new Store(path);
    first.run("INSERT INTO warehouses(id,name,created_at) VALUES ('w1','مخزن',0)");
    first.run("INSERT INTO products(id,name,unit,unit_size,created_at,updated_at) VALUES ('p1','منتج','كرتونة','12',0,0)");
    first.run('PRAGMA foreign_keys=OFF');
    first.db.exec(`
      CREATE TABLE im_old (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('opening','in','out','transfer','count','adjust','supplier_return')),
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        from_warehouse_id TEXT REFERENCES warehouses(id) ON DELETE RESTRICT,
        to_warehouse_id TEXT REFERENCES warehouses(id) ON DELETE RESTRICT,
        milli_qty INTEGER NOT NULL CHECK(milli_qty >= 0), note TEXT NOT NULL DEFAULT '',
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      INSERT INTO im_old(id,kind,product_id,milli_qty,note,actor_name,created_at) VALUES
        ('m-sale','out','p1',1000,'صرف للفاتورة رقم 12','مكتب',1),
        ('m-supplier','supplier_return','p1',500,'الشركة · بضاعة تالفة','مكتب',2),
        ('m-count','count','p1',0,'جرد شهري','مكتب',3),
        ('m-lot','in','p1',2000,'تشغيلة B12 · صلاحية 2027-01-01','مكتب',4),
        ('m-unknown','out','p1',700,'خرجت مع المندوب','مكتب',5);
      DROP TABLE inventory_movements;
      ALTER TABLE im_old RENAME TO inventory_movements;
      CREATE INDEX inventory_movements_time ON inventory_movements(created_at DESC);
    `);
    first.close();

    const migrated = new Store(path);
    try {
      const sources = Object.fromEntries(
        migrated.all('SELECT id, source FROM inventory_movements ORDER BY id').map((row: any) => [row.id, row.source]),
      );
      assert.equal(sources['m-sale'], 'sale', 'a sale is recognised by the note the server writes');
      assert.equal(sources['m-supplier'], 'supplier_return');
      assert.equal(sources['m-count'], 'count');
      assert.equal(sources['m-lot'], 'lot_receipt');
      assert.equal(sources['m-unknown'], 'unknown', 'an unrecognised note is not claimed as a write-down');
      assert.equal(Number(migrated.get('SELECT COUNT(*) AS n FROM inventory_movements')?.n), 5, 'no rows were lost');
    } finally { migrated.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a writer that forgets the column does not look like a write-down', async () => {
  // The default is the trap: `manual` on the column made any INSERT that omitted it appear on the
  // loss screen as if somebody had written the stock off by hand. Absent from the screen is the
  // safe failure, a false entry there is not — so an unnamed source is 'unknown'.
  const { store, cleanup } = await harness();
  try {
    store.run("INSERT INTO warehouses(id,name,created_at) VALUES ('w1','مخزن',0)");
    store.run("INSERT INTO products(id,name,unit,unit_size,created_at,updated_at) VALUES ('p1','منتج','كرتونة','12',0,0)");
    store.run("INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,milli_qty,note,actor_name,created_at) VALUES ('m1','out','p1','w1',500,'','مكتب',1)");
    assert.equal(store.get("SELECT source FROM inventory_movements WHERE id='m1'")?.source, 'unknown');
    const rows = store.all("SELECT id FROM inventory_movements WHERE kind='out' AND source='manual'");
    assert.deepEqual(rows, [], 'it is not presented as a write-down');
  } finally { await cleanup(); }
});
