import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { Store } from '../src/db.js';

const config = { production: false, adminEmail: 'migration@test.com', adminPassword: 'MigrationPassword123!' };

test('legacy warehouse and movement schema is preserved and new actions work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'warehouse-legacy-'));
  const dbPath = join(dir, 'app.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE warehouses(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO warehouses VALUES('old-warehouse','مخزن قديم',1,1);
    CREATE TABLE stock_movements(id TEXT PRIMARY KEY, product_id TEXT, warehouse_id TEXT, qty REAL, kind TEXT, note TEXT, created_by TEXT, created_at INTEGER);
    INSERT INTO stock_movements VALUES('old-movement','old-product','old-warehouse',12.5,'receipt','قديم',NULL,1);`);
  legacy.close();
  const instance = createApp({ ...config, dbPath });
  try {
    const client = request(instance.app);
    const login = await client.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword });
    const auth = { Authorization: `Bearer ${login.body.token}` };
    const list = await client.get('/api/warehouse/warehouses').set(auth);
    assert.equal(list.status, 200); assert.equal(list.body.legacyHistory, true);
    assert.equal(list.body.warehouses[0].name, 'مخزن قديم');
    assert.equal((await client.get('/api/warehouse/movements?warehouseId=old-warehouse').set(auth)).status, 200);
    const warehouse = await client.post('/api/warehouse/warehouses').set(auth).send({ name:'مخزن جديد' });
    assert.equal(warehouse.status, 201, JSON.stringify(warehouse.body));
    const product = await client.post('/api/warehouse/products').set(auth).send({ name:'صنف جديد', category:'other', unit:'عبوة' });
    const movement = await client.post('/api/warehouse/movements').set(auth).send({ id:randomUUID(),kind:'opening',productId:product.body.product.id,toWarehouseId:warehouse.body.warehouse.id,qty:2 });
    assert.equal(movement.status, 201, JSON.stringify(movement.body));
    assert.equal(instance.store.get('SELECT qty FROM stock_movements WHERE id=?','old-movement')?.qty, 12.5);
    assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM stock_movements')?.n, 1);
    assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM inventory_movements')?.n, 1);
    // The legacy warehouses table also requires updated_at; a damaged return must create a
    // separate warehouse without reclassifying an existing one or changing the old history.
    const named = await client.post('/api/warehouse/warehouses').set(auth).send({name:'مخزن المرتجعات التالفة'});assert.equal(named.status,201);
    const customer = await client.post('/api/customers').set(auth).send({name:'عميل قديم للمرتجع'});assert.equal(customer.status,201);
    const saleId=randomUUID(),sale=await client.post('/api/sales').set(auth).send({id:saleId,customerId:customer.body.customer.id,warehouseId:warehouse.body.warehouse.id,paid:0,lines:[{productId:product.body.product.id,qty:1,price:10}]});assert.equal(sale.status,201);
    const path=`/api/sales/corrections/sale/${saleId}`,detail=(await client.get(path).set(auth)).body;
    const correction={id:randomUUID(),reason:'تالف على قاعدة قديمة',balancePiasters:detail.balancePiasters,revision:detail.revision,lines:[{lineId:detail.lines[0].id,correctedMilli:1000,returnedMilli:1000,damagedMilli:1000,stockKind:'returned'}],cash:null};
    assert.equal((await client.post(path).set(auth).send(correction)).status,201);
    assert.equal((await client.post(path).set(auth).send(correction)).body.duplicate,true);
    const listAfter=(await client.get('/api/warehouse/warehouses').set(auth)).body.warehouses;
    const damaged=listAfter.find((w:{damaged:boolean})=>w.damaged);assert.ok(damaged);assert.notEqual(damaged.id,named.body.warehouse.id);
    assert.equal(instance.store.get('SELECT updated_at FROM warehouses WHERE id=?',damaged.id)?.updated_at !== null,true);
    assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM stock_movements')?.n,1);
  } finally { await instance.close(); rmSync(dir, { recursive:true, force:true }); }
});

test('lightweight migrations add and verify important legacy columns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'important-columns-migration-'));
  const dbPath = join(dir, 'app.db');
  let store = new Store(dbPath);
  try {
    store.db.exec('ALTER TABLE users DROP COLUMN access_scope');
    store.db.exec('ALTER TABLE visits DROP COLUMN recorded_offline');
    store.close();
    store = new Store(dbPath);
    assert.ok(store.all('PRAGMA table_info(users)').some(column => column.name === 'access_scope'));
    assert.ok(store.all('PRAGMA table_info(visits)').some(column => column.name === 'recorded_offline'));
  } finally {
    store.close();
    rmSync(dir, { recursive:true, force:true });
  }
});

test('prior inventory ledger is copied once without losing balances or reimporting rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'warehouse-v1-'));
  const dbPath = join(dir, 'app.db');
  let store = new Store(dbPath);
  try {
    const id = randomUUID();
    store.run('INSERT INTO warehouses(id,name,created_at) VALUES(?,?,?)', 'w', 'مخزن سابق', 1);
    store.run("INSERT INTO products(id,name,category,unit,created_at,updated_at) VALUES(?,?,'other','عبوة',1,1)", 'p', 'صنف سابق');
    store.run("INSERT INTO warehouse_stock(warehouse_id,product_id,milli_qty) VALUES('w','p',3000)");
    store.db.exec(`CREATE TABLE stock_movements(id TEXT PRIMARY KEY,kind TEXT,product_id TEXT,from_warehouse_id TEXT,to_warehouse_id TEXT,milli_qty INTEGER,note TEXT,actor_id TEXT,actor_name TEXT,created_at INTEGER);`);
    store.run("INSERT INTO stock_movements VALUES(?,'opening','p',NULL,'w',3000,'',NULL,'قديم',1)", id);
    store.close(); store = new Store(dbPath);
    assert.equal(store.get('SELECT milli_qty FROM inventory_movements WHERE id=?',id)?.milli_qty, 3000);
    assert.equal(store.get("SELECT milli_qty FROM warehouse_stock WHERE warehouse_id='w' AND product_id='p'")?.milli_qty, 3000);
    // Named columns, not a positional list: the table has gained a column since this test was
    // written, and `VALUES(...)` without a list would silently encode the old shape.
    store.run("INSERT INTO inventory_movements(id,kind,product_id,to_warehouse_id,milli_qty,note,actor_name,created_at) VALUES(?,'in','p','w',1000,'','جديد',2)", randomUUID());
    store.close(); store = new Store(dbPath);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM inventory_movements')?.n, 2);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM stock_movements')?.n, 1);
  } finally { store.close(); rmSync(dir, { recursive:true, force:true }); }
});

test('old sales tables are preserved and are not mistaken for the new financial ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sales-legacy-'));
  const dbPath = join(dir, 'app.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE sales_records(id TEXT PRIMARY KEY, value REAL); INSERT INTO sales_records VALUES('old',123);
    CREATE TABLE sales_lines(id TEXT PRIMARY KEY, text TEXT); INSERT INTO sales_lines VALUES('old-line','legacy');
    CREATE TABLE sales_receipts(id TEXT PRIMARY KEY, value REAL); INSERT INTO sales_receipts VALUES('old-payment',17);
    CREATE TABLE sales_opening_debts(id TEXT PRIMARY KEY, value REAL); INSERT INTO sales_opening_debts VALUES('old-debt',8);`);
  legacy.close();
  const instance = createApp({ ...config, dbPath });
  try {
    const client=request(instance.app);
    const login=await client.post('/api/auth/login').send({ email:config.adminEmail,password:config.adminPassword });
    const report=await client.get('/api/sales/overview').set({ Authorization:`Bearer ${login.body.token}` });
    assert.equal(report.status,200);assert.equal(report.body.sales,0);assert.equal(report.body.due,0);
    assert.equal(instance.store.get('SELECT value FROM sales_records WHERE id=?','old')?.value,123);
    assert.equal(instance.store.get('SELECT value FROM sales_receipts WHERE id=?','old-payment')?.value,17);
    assert.equal(instance.store.get('SELECT value FROM sales_opening_debts WHERE id=?','old-debt')?.value,8);
  } finally {await instance.close();rmSync(dir,{recursive:true,force:true});}
});

test('old database gains safe stock creation without changing previously recorded balances',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'warehouse-stock-item-upgrade-'));const dbPath=join(dir,'app.db');
 let store=new Store(dbPath);
 store.run('INSERT INTO warehouses(id,name,created_at) VALUES(?,?,?)','old-w','مخزن موجود',1);
 store.run("INSERT INTO products(id,name,category,unit,created_at,updated_at) VALUES('old-p','صنف موجود','other','عبوة',1,1)");
 store.run("INSERT INTO warehouse_stock(warehouse_id,product_id,milli_qty) VALUES('old-w','old-p',12345)");
 store.db.exec('DROP TABLE warehouse_item_requests_v1');store.close();
 const instance=createApp({...config,dbPath});
 try {
  const client=request(instance.app);const login=await client.post('/api/auth/login').send({email:config.adminEmail,password:config.adminPassword});const auth={Authorization:`Bearer ${login.body.token}`};
  const input={id:randomUUID(),warehouseId:'old-w',product:{name:'صنف جديد للقديم',category:'other',unit:'عبوة',unitSize:''},qty:100};
  const created=await client.post('/api/warehouse/stock-items').set(auth).send(input);assert.equal(created.status,201,JSON.stringify(created.body));
  const retry=await client.post('/api/warehouse/stock-items').set(auth).send(input);assert.equal(retry.status,200);assert.equal(retry.body.productId,created.body.productId);
  assert.equal(instance.store.get("SELECT milli_qty FROM warehouse_stock WHERE warehouse_id='old-w' AND product_id='old-p'")?.milli_qty,12345);
  assert.equal(instance.store.get("SELECT COUNT(*) AS n FROM inventory_movements WHERE product_id=?",created.body.productId)?.n,1);
 } finally {await instance.close();rmSync(dir,{recursive:true,force:true});}
});
