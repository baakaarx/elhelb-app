/**
 * Turn a failed `npm test` run into something a person can act on, and put it on the pull request.
 *
 * The suite reports 733 tests in the TAP stream `node --test` writes. When one fails, the useful
 * part — the test name, the assertion, the file — sits in the middle of a thirteen-hundred-line
 * log that nobody scrolls through in GitHub's viewer, and the log itself is only reachable from
 * the run page. So a red CI check used to say «typecheck · test · build failed» and nothing else.
 *
 * This script reads that stream and writes:
 *   test-summary.md    a readable report: the failing names first, then each assertion
 *   $GITHUB_STEP_SUMMARY  the same, on the run page, without opening a log
 *   $GITHUB_OUTPUT     `failed=N`, so a later step can decide whether to comment
 *
 *   npm test 2>&1 | tee tap.log      # or: node scripts/test-summary.mjs tap.log
 *
 * It never decides pass or fail. The test command's exit code still does that; this only explains.
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';

const source = process.argv[2] || 'tap.log';
const text = existsSync(source) ? readFileSync(source, 'utf8') : '';
const lines = text.split(/\r?\n/);

/** One TAP record: `not ok 12 - name`, plus whatever `---` diagnostic block follows it. */
/** `\\u0641` → `ف`: the TAP writer escapes non-Latin text when the stream is not UTF-8. */
const readable = (value) => value.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const failures = [];
for (let index = 0; index < lines.length; index++) {
  const match = /^\s*not ok (\d+)(?: - (.*))?$/.exec(lines[index]);
  if (!match) continue;
  const failure = { number: Number(match[1]), name: readable((match[2] ?? '').replace(/\s+#\s*(TODO|SKIP).*$/i, '')).trim(), detail: '' };
  // The diagnostic block follows within a few lines as `---` … `...`, indented by one level inside
  // a subtest and by another inside a top-level one. Only the diagnostic keys are kept: the rest
  // is TAP bookkeeping (`duration_ms`, `type`) that tells nobody anything about the failure.
  const next = lines.slice(index + 1, index + 6);
  const offset = next.findIndex(line => /^\s*---\s*$/.test(line));
  if (offset !== -1) {
    const start = index + 1 + offset;
    const end = lines.findIndex((line, at) => at > start && /^\s*\.\.\.\s*$/.test(line));
    const block = lines.slice(start + 1, end === -1 ? start + 40 : end);
    failure.detail = block
      .filter(line => /^\s*(error|code|expected|actual|failureType|location):/.test(line) || /^\s{6,}\S/.test(line))
      .map(line => line.replace(/^\s+/, ''))
      .join('\n')
      .slice(0, 1200);
  }
  failures.push(failure);
}
const totals = {};
for (const line of lines) {
  const match = /^\s*# (tests|pass|fail|skipped|cancelled) (\d+)$/.exec(line);
  if (match) totals[match[1]] = Number(match[2]);
}

const ran = totals.tests !== undefined;
const failed = totals.fail ?? failures.length;
const clean = ran && failed === 0;

const summary = [
  '## نتيجة الاختبارات',
  '',
  ran
    ? `- الإجمالي: **${totals.tests}** · نجح: **${totals.pass ?? '?'}** · فشل: **${failed}** · متخطّى: **${totals.skipped ?? 0}**`
    : '- لم يُقرأ ملخّص الاختبارات من السجل (هل انهار التشغيل قبل أن يبدأ؟). افتح السجل الكامل.',
  '',
  ...(failures.length ? ['### الاختبارات الفاشلة', ''] : []),
  ...failures.flatMap(failure => [
    `- \`${failure.name || `اختبار ${failure.number}`}\``,
    ...(failure.detail ? ['', '```', ...failure.detail.split('\n').slice(0, 12), '```', ''] : []),
  ]),
].join('\n');

writeFileSync('test-summary.md', `${summary}\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `failed=${failed}\nran=${ran}\n`);
console.log(summary);
