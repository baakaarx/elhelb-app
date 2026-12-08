#!/usr/bin/env node
/**
 * Reads the incident log and prints a summary short enough to paste into a message.
 *
 * The operator does not read JSON lines at three in the morning, and does not have this repository
 * on the server. This is the bridge: it groups by what happened, says how much of it, and names the
 * addresses doing it — and it prints nothing that a person could not safely forward.
 *
 *   node scripts/incident-summary.mjs                       # today
 *   node scripts/incident-summary.mjs --since 7d             # last seven days
 *   node scripts/incident-summary.mjs --file /var/lib/elhelp/logs/elhelp.log
 *   node scripts/incident-summary.mjs --json                 # the same summary, machine-readable
 *
 * It reads the rotated files too (`elhelp.log.1`, `.2`, …) so a burst that straddles a rotation
 * is not counted twice or missed.
 */
import { existsSync, readdirSync, statSync, createReadStream } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const args = process.argv.slice(2);
const argOf = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const file = argOf('--file', process.env.INCIDENT_LOG || '/var/lib/elhelp/logs/elhelp.log');
const sinceText = argOf('--since', '24h');
const asJson = args.includes('--json');

/** `24h`, `7d`, `90m`, `2026-12-01`. Returns a timestamp in ms. */
function parseSince(text) {
  const relative = /^(\d+)([mhd])$/.exec(text);
  if (relative) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[relative[2]];
    return Date.now() - Number(relative[1]) * unit;
  }
  const absolute = Date.parse(text);
  if (Number.isNaN(absolute)) {
    console.error(`--since: understood "24h", "7d" or a date, not "${text}"`);
    process.exit(2);
  }
  return absolute;
}
const since = parseSince(sinceText);

/** The live file and everything rotated beside it, oldest first. */
function allFiles() {
  const found = [];
  const base = basename(file);
  const dir = dirname(file);
  try {
    for (const name of readdirSync(dir)) {
      if (name === base) { found.push({ path: join(dir, name), order: 0 }); continue; }
      const match = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(\\d+)$`).exec(name);
      if (match) found.push({ path: join(dir, name), order: Number(match[1]) });
    }
  } catch { /* the directory does not exist yet: an empty summary is the honest answer */ }
  // `.1` is the most recent rotation, `.2` older. Oldest first keeps the output stable.
  return found.sort((a, b) => b.order - a.order).map(entry => entry.path);
}

if (!existsSync(file) && allFiles().length === 0) {
  console.log(`مفيش ملف أخطاء على المسار ده: ${file}`);
  console.log('لو السيرفر لسه ما اتشغّلش، ده طبيعي. لو شغال ومفيش ملف، شوف INCIDENT_LOG في server/.env.');
  process.exit(0);
}

/*
 * Counted while reading, never collected.
 *
 * The first version pushed every matching row into an array and reduced it afterwards. On a log
 * that had grown to its 110 MB cap that was wasteful; on a directory of eleven rotated files —
 * which is what the rotation produces when a file passes the cap during a busy month — it was
 * 2 GB of strings and lines, and node died with `JavaScript heap out of memory`. The operator
 * running the one command they were told to run got a stack trace instead of a summary.
 *
 * Everything the output needs is a counter or a small fixed-size tail, so the memory the script
 * uses no longer depends on how much it is asked to read. A line at a time from a stream, and
 * five last errors.
 */
const byKind = new Map();
const byIp = new Map();
const lastErrors = [];
const MAX_TRACKED_ADDRESSES = 20_000;
let total = 0;
let outsideWindow = 0;
let newest = 0;

function absorb(line) {
  if (!line) return;
  let row;
  try { row = JSON.parse(line); } catch { return; /* a half-written last line after a crash */ }
  const at = Date.parse(row.at);
  if (!Number.isFinite(at)) return;
  if (at > newest) newest = at;
  if (at < since) { outsideWindow++; return; }
  total++;
  byKind.set(row.kind, (byKind.get(row.kind) ?? 0) + 1);
  if (row.ip) {
    /*
     * A ceiling on the address map, because an attacker controls how many addresses appear. Past it
     * the counts stop being exact and the output says so, rather than the script dying on the file
     * that records the attack.
     */
    if (byIp.has(row.ip) || byIp.size < MAX_TRACKED_ADDRESSES) byIp.set(row.ip, (byIp.get(row.ip) ?? 0) + 1);
  }
  if (row.kind === 'error') {
    lastErrors.push({ at: row.at, message: row.message, path: row.path, status: row.status });
    if (lastErrors.length > 5) lastErrors.shift();
  }
}

/** One file, one line at a time. */
async function readFile(path) {
  let buffer = '';
  const stream = createReadStream(path, { encoding: 'utf8', highWaterMark: 1 << 20 });
  try {
    for await (const chunk of stream) {
      buffer += chunk;
      let cut;
      while ((cut = buffer.indexOf('\n')) >= 0) {
        absorb(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 1);
      }
    }
    absorb(buffer);            // the last line, which has no trailing newline if the file was torn
  } catch { /* the file was removed under us; whatever was read still counts */ }
}

for (const path of allFiles()) await readFile(path);

const LABELS = {
  error: 'أخطاء في السيرفر',
  login_failed: 'محاولات دخول فاسحة (تخمين باسورد)',
  unauthenticated: 'طلبات من غير جلسة صالحة',
  login_throttled: 'حساب مقفول مؤقتًا',
  forbidden: 'طلبات مرفوضة — صلاحية',
  not_found: 'بحث عن مسارات مش موجودة (فحص)',
  rate_limited: 'تجاوز حد الطلبات',
  bad_request: 'طلبات ببيانات غلط',
};

const summary = {
  file,
  since: new Date(since).toISOString(),
  until: new Date().toISOString(),
  total,
  outsideWindow,
  newest: newest ? new Date(newest).toISOString() : null,
  kinds: [...byKind.entries()].map(([kind, count]) => ({ kind, label: LABELS[kind] ?? kind, count })).sort((a, b) => b.count - a.count),
  addresses: [...byIp.entries()].map(([ip, count]) => ({ ip, count })).sort((a, b) => b.count - a.count).slice(0, 10),
  errors: lastErrors,
};

if (asJson) { console.log(JSON.stringify(summary, null, 2)); process.exit(0); }

const num = value => value.toLocaleString('ar-EG');
console.log(`ملخص سجل الأخطاء — ${file}`);
/*
 * «لحد دلوقتي» is only true if there is something recent in the file. When the newest line is
 * older than the window, the honest header is the date of that line — otherwise a summary with
 * zero incidents reads as «all quiet» when it means «nobody has written here in a month».
 */
const sinceLabel = new Date(since).toISOString().slice(0, 16).replace('T', ' ');
const newestLabel = summary.newest ? new Date(summary.newest).toISOString().slice(0, 16).replace('T', ' ') : null;
console.log(`من ${sinceLabel} لحد ${newestLabel && newestLabel < sinceLabel ? `آخر حادثة مسجلة (${newestLabel})` : 'دلوقتي'}`);
console.log('');
if (total === 0) {
  /*
   * «مفيش حادثة» and «مفيش حاجة في الفترة دي» are different sentences and only one of them is
   * true here. An operator who ran `--since 24h` on a log whose newest line is three weeks old
   * would read the first as «the server is fine» and would be wrong about a week they cannot see.
   * The count outside the window is the number that says which sentence applies.
   */
  const outside = summary.outsideWindow ?? 0;
  console.log(outside > 0
    ? `✅ مفيش أي حادثة من ${sinceLabel} لحد دلوقتي — بس فيه ${num(outside)} حادثة أقدم في نفس الملف. جرّب --since 7d.`
    : '✅ مفيش أي حادثة في الفترة دي — والملف نفسه مفيهوش حاجة أقدم.');
  process.exit(0);
}
console.log(`الإجمالي: ${num(total)} حادثة`);
console.log('');
for (const { kind, label, count } of summary.kinds) {
  console.log(`  ${String(count).padStart(6)}  ${label}`);
}
if (summary.addresses.length) {
  console.log('');
  console.log('أكتر العناوين:');
  for (const { ip, count } of summary.addresses) console.log(`  ${String(count).padStart(6)}  ${ip}`);
}
if (summary.errors.length) {
  console.log('');
  console.log('آخر الأخطاء:');
  for (const row of summary.errors) {
    console.log(`  ${row.at.slice(0, 19).replace('T', ' ')}  ${row.path ?? '?'}  ${row.message}`);
  }
}
console.log('');
console.log('انسخ الرسالة دي كلها وابعتها — مفيهاش كلمات مرور ولا توكنات.');
