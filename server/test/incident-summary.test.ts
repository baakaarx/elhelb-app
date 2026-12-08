import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

/**
 * The summary script is what the operator actually runs, and it runs on a server that does not
 * have this repository's dependencies — so it must be plain node with no imports beyond the
 * standard library. These tests run it as a subprocess, exactly as the deployment does.
 */
const script = new URL('../../scripts/incident-summary.mjs', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'summary-'));
const logPath = join(dir, 'elhelp.log');

const line = (over: Record<string, unknown>) => JSON.stringify({
  at: new Date().toISOString(), kind: 'error', level: 'error', message: 'x', ...over,
}) + '\n';

writeFileSync(logPath, [
  line({ kind: 'not_found', level: 'alert', ip: '41.1.1.1', path: '/api/probe' }),
  line({ kind: 'not_found', level: 'alert', ip: '41.1.1.1', path: '/api/probe2' }),
  line({ kind: 'unauthenticated', level: 'warn', ip: '41.1.1.1', path: '/api/customers' }),
  line({ kind: 'rate_limited', level: 'alert', ip: '85.2.2.2', path: '/api/auth/login' }),
  line({ kind: 'error', level: 'error', ip: '10.0.0.1', path: '/api/sales', message: 'boom' }),
].join(''));

const run = (...args: string[]) => execFileSync('node', [script, '--file', logPath, ...args], { encoding: 'utf8' });

test('the summary groups by kind and names the addresses', () => {
  const output = run('--since', '24h');
  assert.match(output, /الإجمالي: ٥ حادثة/);
  assert.match(output, /بحث عن مسارات مش موجودة/, 'the scan was not labelled');
  assert.match(output, /٤١\.١\.١\.١|41\.1\.1\.1/, 'the address was not reported');
  assert.match(output, /boom/, 'the last errors were not listed');
});

test('the summary says so plainly when nothing happened', () => {
  const empty = join(dir, 'empty.log');
  writeFileSync(empty, '');
  const output = execFileSync('node', [script, '--file', empty], { encoding: 'utf8' });
  assert.match(output, /مفيش أي حادثة|مفيش ملف/, 'an empty log produced neither a reassurance nor an explanation');
});

test('a missing file is an explanation, not a crash', () => {
  const output = execFileSync('node', [script, '--file', join(dir, 'never-existed.log')], { encoding: 'utf8' });
  assert.match(output, /مفيش ملف أخطاء/, 'a missing log got no explanation');
});

test('a half-written last line after a crash does not break the summary', () => {
  const torn = join(dir, 'torn.log');
  writeFileSync(torn, line({ kind: 'error', message: 'complete' }) + '{"at":"2026-12-08T10:0');
  const output = execFileSync('node', [script, '--file', torn], { encoding: 'utf8' });
  assert.match(output, /الإجمالي: ١ حادثة/, 'the torn line cost the complete one');
});

test('--json is machine-readable and keeps the same counts', () => {
  const parsed = JSON.parse(run('--since', '24h', '--json'));
  assert.equal(parsed.total, 5);
  assert.ok(Array.isArray(parsed.kinds) && parsed.kinds.length > 0);
  assert.ok(parsed.addresses.some((row: { ip: string }) => row.ip === '41.1.1.1'));
});

test('an unparseable --since is refused instead of silently meaning everything', () => {
  assert.throws(() => run('--since', 'last tuesday'), /understood|--since/);
});

test('an old log is not reported as a quiet server', () => {
  /*
   * The dangerous reading of a summary is «no incidents», because it is the one that reassures.
   * A log whose newest line is a month old produces exactly that output for `--since 24h`, and
   * the operator has no way to tell it apart from a server that is genuinely idle.
   */
  const old = join(dir, 'old.log');
  const longAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
  writeFileSync(old, JSON.stringify({ at: longAgo, kind: 'error', level: 'error', ip: '1.1.1.1', message: 'm' }) + '\n');
  const output = execFileSync('node', [script, '--file', old, '--since', '24h'], { encoding: 'utf8' });
  assert.match(output, /أقدم/, 'an empty window over an old log was reported as a clean server');
  assert.doesNotMatch(output, /والملف نفسه مفيهوش حاجة أقدم/, 'the log was described as empty when it was only old');
});

test('the header does not claim «until now» when the file stops earlier', () => {
  const stale = join(dir, 'stale.log');
  const longAgo = new Date(Date.now() - 40 * 86_400_000).toISOString();
  writeFileSync(stale, JSON.stringify({ at: longAgo, kind: 'error', level: 'error', ip: '1.1.1.1', message: 'm' }) + '\n');
  const output = execFileSync('node', [script, '--file', stale, '--since', '24h'], { encoding: 'utf8' });
  assert.match(output, /آخر حادثة مسجلة/, 'the header said «until now» about a log that stops weeks ago');
});

test('the summary survives a log far larger than the rotation cap', () => {
  /*
   * The rotation caps the live file at 110 MB, but a busy month can leave eleven files near the
   * cap — and an operator who deleted the rotation by hand, or copied a directory down, can point
   * this at anything. The first implementation collected every matching row into an array and then
   * reduced it; at 2 GB of log it died with `JavaScript heap out of memory`, which is a stack trace
   * instead of the summary the operator was told to run.
   *
   * Memory is now independent of input size: counters, a five-entry tail, and a capped address
   * map. The assertion is on the heap, run against a heap small enough that the old code cannot
   * pass it.
   */
  const big = join(dir, 'big.log');
  const line = JSON.stringify({
    at: new Date().toISOString(), kind: 'not_found', level: 'alert', ip: '10.0.0.1',
    method: 'GET', path: '/api/x', status: 404, message: 'm',
  });
  writeFileSync(big, (line + '\n').repeat(400_000));           // ~50 MB, far past any heap the test caps
  const output = execFileSync('node', ['--max-old-space-size=96', script, '--file', big, '--since', '24h'], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  assert.match(output, /الإجمالي: ٤٠٠٬٠٠٠ حادثة/, 'the count is wrong at scale');
  assert.match(output, /بحث عن مسارات مش موجودة/);
});
