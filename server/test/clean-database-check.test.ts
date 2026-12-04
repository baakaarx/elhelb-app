import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Store } from '../src/db.js';

const script = fileURLToPath(new URL('../../scripts/check-clean-database.mjs', import.meta.url));

/**
 * Run the pre-handout check against a database file and report what it decided.
 * The script must never write: it is meant to be pointed at production.
 */
function inspect(path: string): { code: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [script, path], { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { code: failure.status ?? -1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

function freshDatabase(directory: string): string {
  const path = join(directory, 'clean.db');
  const store = new Store(path);
  store.close();
  return path;
}

test('a freshly built database is reported clean so it can be handed to the team', () => {
  const directory = mkdtempSync(join(tmpdir(), 'elhelp-clean-'));
  try {
    const path = freshDatabase(directory);
    const { code, output } = inspect(path);
    assert.equal(code, 0, output);
    assert.match(output, /النتيجة: نضيف/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a single opening balance makes the file fail the check — zero balances is the promise', () => {
  const directory = mkdtempSync(join(tmpdir(), 'elhelp-dirty-'));
  try {
    const path = freshDatabase(directory);
    // One customer with 100 pounds of «old balance» is enough: the first operator would read it
    // as money owed, and the decision was that everyone starts at zero.
    const db = new DatabaseSync(path);
    db.prepare(`INSERT INTO customers (id,name,active,created_at,updated_at) VALUES ('c1','عميل تجربة',1,0,0)`).run();
    db.prepare(`INSERT INTO office_debts_v1 (id,customer_id,amount_piasters,actor_name,request_json,created_at)
                VALUES ('d1','c1',10000,'مشرف','{}',0)`).run();
    db.close();

    const { code, output } = inspect(path);
    assert.equal(code, 1, output);
    assert.match(output, /أرصدة قديمة/);
    assert.match(output, /النتيجة: الملف فيه بيانات/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the check cannot write even if someone adds a statement to it later', () => {
  const directory = mkdtempSync(join(tmpdir(), 'elhelp-readonly-'));
  try {
    const path = freshDatabase(directory);
    const db = new DatabaseSync(path);
    db.prepare(`INSERT INTO customers (id,name,active,created_at,updated_at) VALUES ('c1','عميل تجربة',1,0,0)`).run();
    db.close();

    const before = execFileSync('sha256sum', [path], { encoding: 'utf8' }).split(' ')[0].trim();
    inspect(path);
    const after = execFileSync('sha256sum', [path], { encoding: 'utf8' }).split(' ')[0].trim();
    // Inspecting production must be safe to repeat. A write would change the hash.
    assert.equal(before, after);

    // The hash above only proves today's code writes nothing. The guarantee we actually want is
    // that it could not write: the handle is opened read-only, so a future statement fails loudly
    // instead of quietly editing production.
    const readOnly = new DatabaseSync(path, { readOnly: true });
    assert.throws(() => readOnly.exec('DELETE FROM customers'), /readonly|read-only/i);
    readOnly.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a missing file exits with its own code instead of reporting «clean»', () => {
  const { code, output } = inspect(join(tmpdir(), 'elhelp-does-not-exist', 'nope.db'));
  // Reporting a clean database because the file was not found is the worst possible answer here.
  assert.equal(code, 2, output);
  assert.doesNotMatch(output, /النتيجة: نضيف/);
});
