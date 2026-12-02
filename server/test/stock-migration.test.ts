import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/db.js';

test('an existing database with the old four-kind check keeps its movements', () => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-mig-'));
  const path = join(dir, 'old.db');
  // A database as the previous release left it: the narrow CHECK, with real rows in it.
  const raw = new DatabaseSync(path);
  raw.exec(`CREATE TABLE products(id TEXT PRIMARY KEY, name TEXT, category TEXT, unit TEXT, unit_size TEXT, active INTEGER DEFAULT 1, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE warehouses(id TEXT PRIMARY KEY, name TEXT, created_at INTEGER);
    CREATE TABLE inventory_movements (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('opening','in','out','transfer')),
      product_id TEXT NOT NULL, from_warehouse_id TEXT, to_warehouse_id TEXT,
      milli_qty INTEGER NOT NULL CHECK(milli_qty >= 0), note TEXT NOT NULL DEFAULT '',
      actor_id TEXT, actor_name TEXT NOT NULL, created_at INTEGER NOT NULL);
    INSERT INTO products VALUES('p1','صنف قديم','other','كيس','',1,1,1);
    INSERT INTO warehouses VALUES('w1','مخزن قديم',1);
    INSERT INTO inventory_movements VALUES('m1','opening','p1',NULL,'w1',10000,'',NULL,'منذ',1);`);
  raw.close();
  const store = new Store(path);
  const rows = store.all('SELECT id,kind,milli_qty AS q FROM inventory_movements');
  assert.equal(rows.length, 1, 'the old movement survived the rebuild');
  assert.equal(String(rows[0].id), 'm1');
  // And the widened table accepts a stocktake now.
  store.run("INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,actor_name,created_at) VALUES('m2','count','p1','w1',NULL,100,'','م',2)");
  assert.equal(store.all('SELECT id FROM inventory_movements').length, 2);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('opening the same database twice does not rebuild or lose anything', () => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-idem-'));
  const path = join(dir, 'db.sqlite');
  const first = new Store(path);
  first.run("INSERT INTO warehouses(id,name,created_at) VALUES('w1','مخزن',1)");
  first.close();
  const second = new Store(path);
  assert.equal(second.all('SELECT id FROM warehouses').length, 1);
  second.close();
  rmSync(dir, { recursive: true, force: true });
});
