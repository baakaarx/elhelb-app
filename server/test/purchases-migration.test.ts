import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';

/*
 * An upgrade, not a fresh install.
 *
 * Every other test builds the schema from nothing, which is the easy case. The risky one is a shop
 * that has been running for a year: its database already has a shelf, a catalogue and customers, and
 * the new columns and tables have to arrive beside that data without touching it.
 *
 * The file here is made by taking a real database and *removing* exactly what this release added —
 * the column and the six tables. That is what the previous release's file looks like, and unlike a
 * hand-written old schema it cannot drift into a shape no release ever produced.
 */
const addedTables = ['purchase_receipts_v1', 'supplier_payments_v1', 'expenses_v1', 'office_sale_line_costs_v1', 'supplier_return_values_v1', 'cancelled_purchases_v1'];

test('a database from the previous release gains the buying side without losing a row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-upgrade-'));
  const dbPath = join(dir, 'mandoub.db');
  let instance = createApp({ dbPath, production: false, timezone: 'Africa/Cairo', adminEmail: 'upgrade@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
  try {
    // Real data, written through the real routes, then a step backwards.
    let client = request(instance.app);
    const token = (await client.post('/api/auth/login').send({ email: 'upgrade@test.local', password: 'AdminPassword123!' })).body.token;
    const office = { Authorization: `Bearer ${token}` };
    const warehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن قبل الترقية ${Date.now()}` })).body.warehouse.id;
    const product = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف قبل الترقية ${Date.now()}`, category: 'fertilizer', unit: 'شيكارة' })).body.product.id;
    const customer = (await client.post('/api/customers').set(office).send({ name: `عميل قبل الترقية ${Date.now()}`, phone: '01000000002', governorate: 'الاسكندرية', district: 'المنتزه', village: 'x' })).body.customer.id;
    await client.post('/api/warehouse/movements').set(office).send({ id: crypto.randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 50 });
    const saleId = crypto.randomUUID();
    assert.equal((await client.post('/api/sales').set(office).send({ id: saleId, customerId: customer, warehouseId: warehouse, lines: [{ productId: product, qty: 2, price: 300 }], paid: 0 })).status, 201);
    await instance.close();

    // Backwards: drop what this release added, including the cost rows of that invoice. What is left
    // is a database the previous release would have written.
    const legacy = new DatabaseSync(dbPath);
    for (const table of addedTables) legacy.exec(`DROP TABLE IF EXISTS ${table}`);
    legacy.exec('ALTER TABLE products DROP COLUMN avg_cost_milli_piasters');
    const before = legacy.prepare("SELECT name FROM products WHERE id=?").get(product) as { name: string };
    const beforeStock = legacy.prepare('SELECT milli_qty AS q FROM warehouse_stock WHERE product_id=?').get(product) as { q: number };
    legacy.close();
    assert.ok(before?.name, 'the downgrade produced a readable file');

    // Forward: the current release opens it.
    instance = createApp({ dbPath, production: false, timezone: 'Africa/Cairo', adminEmail: 'upgrade@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
    assert.equal(String(instance.store.get('SELECT name FROM products WHERE id=?', product)!.name), before.name, 'the catalogue did not change');
    assert.equal(Number(instance.store.get('SELECT milli_qty AS q FROM warehouse_stock WHERE product_id=?', product)!.q), beforeStock.q, 'the shelf did not move');
    const columns = instance.store.all('PRAGMA table_info(products)').map((column: Record<string, any>) => String(column.name));
    assert.ok(columns.includes('avg_cost_milli_piasters'), 'the cost column arrived');
    assert.equal(instance.store.get('SELECT avg_cost_milli_piasters AS c FROM products WHERE id=?', product)!.c, null,
      'an item nobody has bought is unpriced, not free');
    for (const table of addedTables) {
      assert.equal(Number(instance.store.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?", table)!.n), 1, `${table} was not created`);
    }

    // The invoice that was written before the upgrade is still there, and now carries no cost row —
    // which is the honest state: nobody knew what that stock cost.
    assert.ok(instance.store.get('SELECT id FROM office_sales_v1 WHERE id=?', saleId), 'the old invoice survived');
    assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM office_sale_line_costs_v1 WHERE sale_id=?', saleId)!.n, 0);

    // And the new routes answer against the upgraded file. A table that exists but is unreachable is
    // not an upgrade.
    client = request(instance.app);
    const newToken = (await client.post('/api/auth/login').send({ email: 'upgrade@test.local', password: 'AdminPassword123!' })).body.token;
    const office2 = { Authorization: `Bearer ${newToken}` };
    const purchase = await client.post('/api/stock/purchases').set(office2)
      .send({ id: crypto.randomUUID(), warehouseId: warehouse, productId: product, supplier: 'مورد قديم', unitCost: 100, qty: 10 });
    assert.equal(purchase.status, 201, JSON.stringify(purchase.body));
    assert.equal(Number(instance.store.get('SELECT avg_cost_milli_piasters AS c FROM products WHERE id=?', product)!.c), 100 * 100 * 1000,
      'the first purchase on an old item sets its cost');
    const profit = await client.get('/api/sales/profit?from=2026-01-01&to=2026-12-31').set(office2);
    assert.equal(profit.status, 200, 'and the profit report reads the upgraded schema');
    const before2 = profit.body.products.find((row: any) => row.productId === product);
    assert.equal(before2.unpricedRevenue, 600, 'the pre-upgrade sale is counted as unpriced, not as profit');
  } finally {
    await instance.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
