import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store, runReclaim } from '../src/db.js';

/**
 * The sweep deletes rows; SQLite never shrinks the file.
 *
 * A year of GPS trails therefore leaves a database that is almost entirely empty pages. A probe
 * with 100,000 fixes reached 37.5 MB, the sweep emptied it, and 36.6 MB — 97.6% — was still on
 * disk. On a VPS with a fixed volume the file only ever grows, and the day it fills is the day
 * the installation stops writing.
 *
 * Two details make this easy to get wrong, so both are pinned here:
 *
 * 1. `VACUUM` alone does not shrink what the operator measures. It rewrites the main file and
 *    leaves the -wal holding every page it moved: measured at 20.6 MB main + 20.7 MB wal with
 *    the table already empty. The checkpoint is what actually returns the disk.
 * 2. A reclaim that runs every hour would be a full rewrite of a growing file under an exclusive
 *    lock. It is guarded on how much the sweep actually freed, so an installation with nothing
 *    to reclaim is never rewritten.
 */
const dir = mkdtempSync(join(tmpdir(), 'elhelp-reclaim-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const diskBytes = (path: string) => ['', '-wal'].reduce((sum, suffix) => {
  try { return sum + statSync(path + suffix).size; } catch { return sum; }
}, 0);

test('the sweep frees pages but not the disk; reclaim returns it', () => {
  const path = join(dir, 'grow.db');
  const store = new Store(path);
  try {
    store.run("INSERT INTO users(id,name,email,role,password_hash,active,created_at) VALUES(?,?,?,'rep','x',1,?)", randomUUID(), 'r', 'grow@x.local', Date.now());
    const repId = String(store.get("SELECT id FROM users WHERE email='grow@x.local'")!.id);
    const shiftId = randomUUID(), now = Date.now();
    store.run("INSERT INTO shifts(id,user_id,started_at,consent_version,consent_at) VALUES(?,?,?,'v1',?)", shiftId, repId, now, now);
    store.transaction(() => {
      for (let n = 0; n < 60_000; n++) {
        store.run('INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,recorded_at,received_at,source) VALUES(?,?,?,?,?,?,?,?,?)',
          randomUUID(), repId, shiftId, 31.2, 29.9, 10, now - 60 * 86400000 + n * 1000, now - 60 * 86400000, 'gps');
      }
    });
    const grown = diskBytes(path);
    assert.ok(grown > 10 * 1024 * 1024, `the fixture must be big enough to measure, got ${grown} bytes`);

    store.cleanup(30);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM locations')!.n, 0, 'the sweep removed the rows');
    const afterSweep = diskBytes(path);
    assert.ok(afterSweep > grown * 0.8, 'the sweep alone returns almost nothing to the disk');

    assert.equal(store.reclaim(1024 * 1024), true, 'reclaim runs when there is space to take back');
    const afterReclaim = diskBytes(path);
    assert.ok(afterReclaim < grown * 0.25, `the file must actually shrink: ${grown} -> ${afterReclaim}`);
    // And the rows that were not swept are still readable. `Store` seeds its own account, so the
    // count is just "the engineer is still there", not a fixed total.
    assert.ok(store.get("SELECT 1 FROM users WHERE email='grow@x.local'"), 'the engineer row survives the rewrite');
  } finally { store.close(); }
});

test('below the threshold nothing is rewritten', () => {
  const path = join(dir, 'small.db');
  const store = new Store(path);
  try {
    assert.equal(store.reclaim(32 * 1024 * 1024), false, 'a fresh database has nothing to reclaim');
  } finally { store.close(); }
});

test('an in-memory database is never vacuumed', () => {
  const store = new Store(':memory:');
  try { assert.equal(store.reclaim(0), false); } finally { store.close(); }
});

test('a failing reclaim is logged, not thrown into the caller', () => {
  // The same rule the sweep follows: a full disk or a held lock must not take the server down.
  assert.equal(runReclaim({ reclaim() { throw new Error('database is locked'); } }, 1024), false);
  assert.equal(runReclaim({ reclaim() { return true; } }, 1024), true);
});
