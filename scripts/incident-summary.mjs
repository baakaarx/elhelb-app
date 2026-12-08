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
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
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

const incidents = [];
for (const path of allFiles()) {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { continue; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      const at = Date.parse(row.at);
      if (Number.isFinite(at) && at >= since) incidents.push(row);
    } catch { /* a half-written last line after a crash is expected; skip it */ }
  }
}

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

const byKind = new Map();
const byIp = new Map();
for (const row of incidents) {
  byKind.set(row.kind, (byKind.get(row.kind) ?? 0) + 1);
  if (row.ip) byIp.set(row.ip, (byIp.get(row.ip) ?? 0) + 1);
}

const summary = {
  file,
  since: new Date(since).toISOString(),
  until: new Date().toISOString(),
  total: incidents.length,
  kinds: [...byKind.entries()].map(([kind, count]) => ({ kind, label: LABELS[kind] ?? kind, count })).sort((a, b) => b.count - a.count),
  addresses: [...byIp.entries()].map(([ip, count]) => ({ ip, count })).sort((a, b) => b.count - a.count).slice(0, 10),
  errors: incidents.filter(row => row.kind === 'error').slice(-5).map(row => ({
    at: row.at, message: row.message, path: row.path, status: row.status,
  })),
};

if (asJson) { console.log(JSON.stringify(summary, null, 2)); process.exit(0); }

const num = value => value.toLocaleString('ar-EG');
console.log(`ملخص سجل الأخطاء — ${file}`);
console.log(`من ${new Date(since).toISOString().slice(0, 16).replace('T', ' ')} لحد دلوقتي`);
console.log('');
if (incidents.length === 0) {
  console.log('✅ مفيش أي حادثة في الفترة دي.');
  process.exit(0);
}
console.log(`الإجمالي: ${num(incidents.length)} حادثة`);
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
