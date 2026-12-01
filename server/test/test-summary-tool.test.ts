import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * `scripts/test-summary.mjs` is the difference between «typecheck · test · build failed» and a
 * sentence that names the failing test. It reads the TAP stream, so its input is data that other
 * people's test runner decides — it must not be fooled by indentation, and it must not print an
 * Arabic test name as `\u0639\u064a...` (the TAP writer escapes it when the stream is not UTF-8).
 *
 * It never decides pass or fail: the test command's exit code does. This only checks the report.
 */
const root = fileURLToPath(new URL('../..', import.meta.url));
const run = (tap: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-summary-'));
  try {
    const source = join(dir, 'tap.log');
    writeFileSync(source, tap);
    const result = spawnSync(process.execPath, [join(root, 'scripts/test-summary.mjs'), source], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: '' },
    });
    return { ...result, file: readFileSync(join(dir, 'test-summary.md'), 'utf8') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('a failure is named with its assertion, whatever the indentation', () => {
  const { status, file } = run([
    '    not ok 12 - the retention sweep empties the cache',
    '      ---',
    "      location: '/repo/server/test/kpi-cache-invalidation.test.ts:24:1'",
    '      error: |',
    '        a deleted report must not keep being counted from the cache',
    '      expected: 0',
    '      actual: 3',
    '      ...',
    '    1..733',
    '    # tests 733',
    '    # pass 731',
    '    # fail 2',
  ].join('\n'));
  assert.equal(status, 0);
  assert.match(file, /731.*2/, 'the totals are the reader’s first question');
  assert.match(file, /the retention sweep empties the cache/);
  assert.match(file, /a deleted report must not keep being counted from the cache/);
  assert.match(file, /actual: 3/);
});

test('an Arabic test name is printed as Arabic, not as escape codes', () => {
  const { file } = run('not ok 5 - \\u0639\\u064a\\u0651\\u0646\\u0629 \\u0641\\u0627\\u0634\\u0644\\u0629\n# tests 1\n# pass 0\n# fail 1\n');
  assert.match(file, /عيّنة فاشلة/);
  assert.doesNotMatch(file, /\\u0639/);
});

test('a run that never started says so instead of inventing a failure', () => {
  const { file } = run('');
  assert.match(file, /لم يُقرأ ملخّص/);
  assert.doesNotMatch(file, /### الاختبارات الفاشلة/);
});
