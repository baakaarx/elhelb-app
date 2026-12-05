import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';

test('production bootstrap creates only the configured admin and preserves existing business data on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-production-bootstrap-'));
  const file = join(dir, 'production.db');
  const app = createApp({
    dbPath: file,
    production: true,
    adminEmail: 'manager@production.test',
    adminPassword: 'ProductionPassword123!',
  });
  try {
    // Exactly one real account. The reserved row that owns deleted accounts' receipts is not an
    // account: it is inactive, cannot sign in, and is excluded everywhere engineers are listed. This
    // assertion is about the bootstrap creating nobody beyond the configured manager, so it counts
    // accounts, not rows.
    assert.equal(Number(app.store.get("SELECT COUNT(*) AS c FROM users WHERE id<>'00000000-0000-4000-8000-000000000000'")?.c), 1);
    assert.equal(app.store.get('SELECT email FROM users WHERE role=?', 'admin')?.email, 'manager@production.test');
    for (const table of ['price_tiers', 'customers', 'products', 'warehouses', 'reports', 'daily_reports', 'visits', 'orders']) {
      assert.equal(Number(app.store.get(`SELECT COUNT(*) AS c FROM ${table}`)?.c), 0, `${table} starts empty`);
    }

    app.store.run('INSERT INTO price_tiers(id,name,created_at,updated_at) VALUES (?,?,?,?)', 'custom-tier', 'موزع', Date.now(), Date.now());
    app.store.run('INSERT INTO customers(id,name,created_at,updated_at) VALUES (?,?,?,?)', 'existing-customer', 'عميل قائم', Date.now(), Date.now());
  } finally {
    await app.close();
  }

  const restarted = createApp({
    dbPath: file,
    production: true,
    adminEmail: 'manager@production.test',
    adminPassword: 'ProductionPassword123!',
  });
  try {
    assert.equal(restarted.store.get('SELECT name FROM price_tiers WHERE id=?', 'custom-tier')?.name, 'موزع');
    assert.equal(restarted.store.get('SELECT name FROM customers WHERE id=?', 'existing-customer')?.name, 'عميل قائم');
    assert.equal(restarted.store.get('SELECT email FROM users WHERE role=?', 'admin')?.email, 'manager@production.test');
  } finally {
    await restarted.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
