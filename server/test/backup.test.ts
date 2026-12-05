import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Store } from '../src/db.js';

/**
 * The backup script is the one piece of the installation nobody looks at until the day they need
 * it. It runs unattended at 02:30 and its failure is silent: a mis-quoted path, a missing
 * `node:sqlite`, or a copy taken without `VACUUM INTO` produces a file that is either absent or
 * torn — and nobody finds out until the database is already gone.
 *
 * So the test does what the manager would do on the worst day: make real data, run the script,
 * unzip what it wrote, open it, and read the row back.
 */
test('the nightly backup produces a file that opens and holds the data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mandoub-backup-'));
  const dbPath = join(dir, 'live.db');
  const backups = join(dir, 'backups');
  try {
    const store = new Store(dbPath);
    store.run("INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES ('u-1','مهندس','backup@test','x:y','rep',?)", Date.now());
    store.run("INSERT INTO shifts(id,user_id,started_at,consent_version,consent_at,device_id,device_name) VALUES ('s-1','u-1',?,'1.0',?,'d-1','')", Date.now(), Date.now());
    store.run("INSERT INTO locations(user_id,point_id,shift_id,lat,lng,accuracy,recorded_at,received_at,source) VALUES ('u-1','p-1','s-1',31.2,29.9,5,?,?,'gps')", Date.now(), Date.now());
    store.close();

    // Resolved from this file, not from the working directory: the suite runs from `server/`.
    const script = fileURLToPath(new URL('../../scripts/backup-sqlite.sh', import.meta.url));
    execFileSync('bash', [script], {
      env: { ...process.env, DB_PATH: dbPath, BACKUP_DIR: backups, KEEP_DAYS: '14' },
      stdio: 'pipe',
    });

    const files = readdirSync(backups).filter(name => name.endsWith('.db.gz'));
    assert.equal(files.length, 1, `expected one backup, found: ${files.join(', ') || 'none'}`);
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(backups, files[0])).mode & 0o777, 0o600);
    }

    const copy = join(dir, 'restored.db');
    const restored = gunzipSync(readFileSync(join(backups, files[0])));
    assert.ok(restored.length > 0, 'the archive is not empty');

    // Written out and opened the way a restore would be.
    writeFileSync(copy, restored);
    const db = new DatabaseSync(copy);
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      // One real account plus the reserved row that owns deleted accounts' receipts, which every
      // new database carries. The test is about the backup holding the engineer, so it counts him.
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM users WHERE id<>'00000000-0000-4000-8000-000000000000'").get() as { c: number }).c, 1);
      assert.equal((db.prepare('SELECT COUNT(*) AS c FROM locations').get() as { c: number }).c, 1);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('repeated backups never overwrite a previous archive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mandoub-backup-repeat-'));
  try {
    const dbPath = join(dir, 'live.db'), backups = join(dir, 'backups');
    const store = new Store(dbPath);
    store.run("INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES ('u-1','مهندس','repeat@test','x:y','rep',?)", Date.now());
    store.close();
    const script = fileURLToPath(new URL('../../scripts/backup-sqlite.sh', import.meta.url));
    const bin = join(dir, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'date'), '#!/bin/sh\necho 2026-01-01_0200\n'); chmodSync(join(bin, 'date'), 0o755);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DB_PATH: dbPath, BACKUP_DIR: backups, KEEP_DAYS: '14' };
    execFileSync('bash', [script], { env, stdio: 'pipe' });
    execFileSync('bash', [script], { env, stdio: 'pipe' });
    const files = readdirSync(backups).filter(name => name.endsWith('.db.gz'));
    assert.equal(files.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed integrity or content check leaves no unverified database file behind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mandoub-backup-fail-'));
  try {
    const dbPath = join(dir, 'empty.db'), backups = join(dir, 'backups');
    const store = new Store(dbPath); store.close();
    const script = fileURLToPath(new URL('../../scripts/backup-sqlite.sh', import.meta.url));
    assert.throws(() => execFileSync('bash', [script], { env: { ...process.env, DB_PATH: dbPath, BACKUP_DIR: backups }, stdio: 'pipe' }));
    assert.deepEqual(readdirSync(backups), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
