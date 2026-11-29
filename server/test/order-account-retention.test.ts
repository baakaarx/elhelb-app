import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { Store } from '../src/db.js';

for (const deletion of ['self', 'manager'] as const) test(`orders and invoices remain usable after ${deletion} deletes a representative`, async () => {
  const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'admin@retention.test', adminPassword: 'AdminPassword123!', loginRateLimit: { windowMs: 60000, limit: 5000 } });
  const c = request(instance.app);
  try {
    const token = (await c.post('/api/auth/login').send({ email: 'admin@retention.test', password: 'AdminPassword123!' })).body.token;
    const admin = { 'X-Mandoub-Token': token, 'X-Mandoub-Client': 'admin' };
    const email = 'rep@retention.test';
    const rep = (await c.post('/api/reps').set(admin).send({ name: 'مهندس الشركة', email, password: 'RepPassword123!', region: 'القاهرة' })).body.user;
    const repToken = (await c.post('/api/auth/login').send({ email, password: 'RepPassword123!' })).body.token;
    const auth = { 'X-Mandoub-Token': repToken, 'X-Mandoub-Client': 'rep' };
    const customer = (await c.post('/api/customers').set(admin).send({ name: 'عميل الشركة', repId: rep.id })).body.customer;
    const warehouse = (await c.post('/api/warehouse/warehouses').set(admin).send({ name: 'مخزن الشركة' })).body.warehouse;
    const productId = (await c.post('/api/warehouse/stock-items').set(admin).send({ id: randomUUID(), warehouseId: warehouse.id, product: { name: 'صنف الشركة', category: 'other', unit: 'عبوة' }, qty: 10 })).body.productId;
    const order1 = randomUUID(), order2 = randomUUID();
    for (const id of [order1, order2]) {
      const created = await c.post('/api/orders').set(auth).send({ id, customerId: customer.id, recommendation: `ترشيح ${id}`, notes: 'ملاحظة المكتب', lines: [], send: true });
      assert.equal(created.status, 201, JSON.stringify(created.body));
    }
    const sale1 = { id: randomUUID(), orderId: order1, customerId: customer.id, warehouseId: warehouse.id, paid: 0, lines: [{ productId, qty: 2, price: 20 }] };
    assert.equal((await c.post('/api/sales').set(admin).send(sale1)).status, 201);
    const erase = () => deletion === 'self' ? c.delete('/api/me').set(auth).send({ confirm: true, email }) : c.delete(`/api/reps/${rep.id}`).set(admin).send({ confirm: true });
    instance.store.run("CREATE TRIGGER fail_delete_audit BEFORE INSERT ON audit_log WHEN NEW.action IN ('account.delete','rep.delete') BEGIN SELECT RAISE(ABORT,'simulated audit failure'); END");
    assert.equal((await erase()).status, 500, 'a failed deletion rolls everything back');
    assert.equal(instance.store.get('SELECT user_id FROM orders WHERE id=?', order2)?.user_id, rep.id);
    assert.equal(instance.store.get('SELECT rep_name_snapshot FROM orders WHERE id=?', order2)?.rep_name_snapshot, '');
    assert.equal((await c.get('/api/auth/me').set(auth)).status, 200);
    instance.store.run('DROP TRIGGER fail_delete_audit');
    const deleted = await erase();
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(instance.store.get('SELECT id FROM users WHERE id=?', rep.id), undefined);
    assert.equal((await c.get('/api/auth/me').set(auth)).status, 401);
    const queue = await c.get('/api/orders?status=sent').set(admin);
    assert.equal(queue.status, 200, queue.text);
    const waiting = queue.body.orders.find((o: any) => o.id === order2);
    assert.equal(waiting.repName, 'مهندس الشركة');
    assert.equal(waiting.recommendation, `ترشيح ${order2}`);
    assert.equal(waiting.notes, 'ملاحظة المكتب');
    assert.ok((await c.get('/api/orders?q=مهندس').set(admin)).body.orders.some((o: any) => o.id === order1));
    assert.ok((await c.get('/api/sales/options').set(admin)).body.orders.some((o: any) => o.id === order2));
    assert.ok((await c.get('/api/work-priorities').set(admin)).text.includes(order2));
    const sale2 = { ...sale1, id: randomUUID(), orderId: order2, lines: [{ productId, qty: 1, price: 25 }] };
    const saved = await c.post('/api/sales').set(admin).send(sale2);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal((await c.post('/api/sales').set(admin).send(sale2)).body.duplicate, true);
    const statement = await c.get(`/api/sales/statement/${customer.id}`).set(admin);
    for (const id of [sale1.id, sale2.id]) {
      const sale = statement.body.sales.find((s: any) => s.id === id);
      assert.equal(sale.repName, 'مهندس الشركة');
      assert.equal(sale.repDeleted, 1);
    }
    assert.equal(Number(instance.store.get('SELECT milli_qty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', warehouse.id, productId)?.milli_qty), 7000);
    assert.equal(instance.store.all('PRAGMA foreign_key_check').length, 0);
  } finally { await instance.close(); }
});

test('migrates a legacy orders table and its children without changing records, including after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orders-retention-'));
  const file = join(dir, 'test.db');
  try {
    const first = new Store(file);
    const now = Date.now();
    first.run("INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES('rep','مهندس قديم','legacy@test.local','x','rep',?)", now);
    first.run("INSERT INTO customers(id,rep_id,name,created_at,updated_at) VALUES('customer','rep','عميل',?,?)", now, now);
    first.run("INSERT INTO products(id,name,unit,created_at,updated_at) VALUES('product','صنف','عبوة',?,?)", now, now);
    first.run("INSERT INTO orders(id,user_id,customer_id,status,recommendation,created_at,updated_at) VALUES('order','rep','customer','sent','النص الأصلي',?,?)", now, now);
    first.run("INSERT INTO order_lines(id,order_id,position,product_id,product_name,unit,unit_size,qty,created_at) VALUES('line','order',0,'product','صنف','عبوة','',2,?)", now);
    first.run("INSERT INTO order_create_requests_v1 VALUES('order','fingerprint')");
    first.run('CREATE INDEX custom_order_index ON orders(notes)');
    first.close();
    const legacy = new DatabaseSync(file);
    legacy.exec('PRAGMA foreign_keys=OFF');
    const sql = String(legacy.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='orders'").get()!.sql);
    const oldSql = sql.replace(/^CREATE TABLE\s+orders/i, 'CREATE TABLE orders_old')
      .replace("user_id TEXT REFERENCES users(id) ON DELETE SET NULL,\n        rep_name_snapshot TEXT NOT NULL DEFAULT '',", 'user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,');
    assert.notEqual(oldSql, sql);
    const cols = (legacy.prepare('PRAGMA table_info(orders)').all() as Array<{name: string}>).map(c => c.name).filter(n => n !== 'rep_name_snapshot').join(',');
    const indexes = legacy.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='orders' AND sql IS NOT NULL").all().map(r => String(r.sql));
    legacy.exec(`${oldSql}; INSERT INTO orders_old(${cols}) SELECT ${cols} FROM orders; DROP TABLE orders; ALTER TABLE orders_old RENAME TO orders`);
    for (const index of indexes) legacy.exec(index);
    legacy.exec("CREATE TABLE orders_preserve_migration_v1(valuable TEXT); INSERT INTO orders_preserve_migration_v1 VALUES('احتفظ')");
    legacy.close();
    assert.throws(() => new Store(file), /already exists/, 'a conflicting table must abort rather than overwrite data');
    const verify = new DatabaseSync(file);
    assert.equal(verify.prepare('SELECT valuable FROM orders_preserve_migration_v1').get()?.valuable, 'احتفظ');
    assert.equal(verify.prepare("SELECT recommendation FROM orders WHERE id='order'").get()?.recommendation, 'النص الأصلي');
    assert.equal(verify.prepare("SELECT qty FROM order_lines WHERE id='line'").get()?.qty, 2);
    verify.exec('DROP TABLE orders_preserve_migration_v1');
    verify.close();
    for (let n = 0; n < 2; n++) {
      const migrated = new Store(file);
      assert.equal(migrated.get("SELECT recommendation FROM orders WHERE id='order'")?.recommendation, 'النص الأصلي');
      assert.equal(migrated.get("SELECT qty FROM order_lines WHERE id='line'")?.qty, 2);
      assert.equal(migrated.get("SELECT request_hash FROM order_create_requests_v1 WHERE order_id='order'")?.request_hash, 'fingerprint');
      assert.ok(migrated.get("SELECT 1 FROM sqlite_master WHERE name='custom_order_index'"));
      assert.equal(migrated.all('PRAGMA foreign_key_check').length, 0);
      assert.equal(migrated.get("SELECT on_delete FROM pragma_foreign_key_list('orders') WHERE [from]='user_id'")?.on_delete, 'SET NULL');
      migrated.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
