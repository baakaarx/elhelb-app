#!/usr/bin/env node
/*
 * Read-only inspection of a database before a team starts using the system.
 *
 * The decision was «النظام دا هيبقا نظام نضيف... هندخل العملاء رصيدهم صفر» (a clean system:
 * every customer starts at a zero balance). Anyone using the system sees the balance the
 * database holds, not the balance anyone intended — so a stray opening balance, receipt or
 * sale from a trial run is not a cosmetic leftover: it is money the first operator will
 * believe. This script reports what is actually in the file and touches nothing.
 *
 *   node scripts/check-clean-database.mjs                 # the default server database
 *   node scripts/check-clean-database.mjs /path/to.db     # an explicit file
 *
 * Exit codes: 0 = clean, 1 = found rows, 2 = could not read.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const target = resolve(process.argv[2] || process.env.DB_PATH || resolve(root, 'server/data/mandoub.db'));

if (!existsSync(target)) {
  console.error(`مفيش ملف قاعدة بيانات على المسار: ${target}`);
  console.error('مرّر المسار صراحة: node scripts/check-clean-database.mjs /path/to/mandoub.db');
  process.exit(2);
}

/*
 * node:sqlite ships with Node 22+ and cannot write through a read-only handle, which is the
 * property that matters here: this script must be safe to run against production. When it is
 * missing we refuse rather than fall back to something that could modify the file.
 */
let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  console.error(`node:sqlite غير متاح (Node ${process.version}).`);
  console.error('شغّل السكربت بـNode 22 أو أحدث، أو انسخ الملف وشغّله على جهازك.');
  process.exit(2);
}

let db;
try {
  db = new DatabaseSync(target, { readOnly: true });
} catch (error) {
  console.error(`تعذر فتح قاعدة البيانات للقراءة: ${error instanceof Error ? error.message : error}`);
  console.error('لو الخدمة شغّالة، وقّفها أو انسخ الملف — النسخ الآمن يكفي للفحص.');
  process.exit(2);
}

const exists = name =>
  db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name)?.ok === 1;

const count = sql => {
  const row = db.prepare(sql).get();
  return Number(Object.values(row ?? { n: 0 })[0] ?? 0);
};

/**
 * Every table that carries money or a balance. A clean handout means zero rows in all of them:
 * «الأرصدة صفر» is not true if a receipt from testing still sits behind a customer.
 */
const MONEY = [
  { table: 'office_debts_v1', label: 'أرصدة قديمة (مديونيات سابقة)' },
  { table: 'office_debt_corrections_v1', label: 'تصحيحات الأرصدة القديمة' },
  { table: 'cancelled_openings_v1', label: 'أرصدة قديمة اتلغت' },
  { table: 'office_receipts_v1', label: 'دفعات مستلمة' },
  { table: 'cancelled_receipts_v1', label: 'دفعات اتلغت' },
  { table: 'office_sales_v1', label: 'فواتير مبيعات' },
  { table: 'office_sales_lines_v1', label: 'سطور الفواتير' },
  { table: 'office_sale_rep_v1', label: 'مندوبو الفواتير' },
  { table: 'cancelled_sales_v1', label: 'فواتير اتلغت' },
  { table: 'office_corrections_v1', label: 'تصحيحات الفواتير' },
  { table: 'office_correction_lines_v1', label: 'سطور التصحيحات' },
  { table: 'office_invoice_numbers_v1', label: 'أرقام الفواتير المحجوزة' },
  { table: 'office_invoice_snapshots_v1', label: 'نسخ الفواتير المحفوظة' },
  { table: 'field_collections_v1', label: 'تحصيل من الميدان' },
  { table: 'cancelled_field_collections_v1', label: 'تحصيل ميداني اتلغى' },
  { table: 'inventory_movements', label: 'حركات المخزون' },
  { table: 'stock_lots_v1', label: 'تشغيلات المخزن' },
  { table: 'stock_lot_assignments_v1', label: 'إسناد التشغيلات' },
  { table: 'supplier_returns_v1', label: 'مرتجعات الموردين' },
  { table: 'stocktakes_v1', label: 'الجرد' },
  { table: 'damaged_warehouse_v1', label: 'التالف' },
  { table: 'orders', label: 'الطلبيات' },
  { table: 'order_lines', label: 'سطور الطلبيات' },
];

/* Stock levels and customer/supplier rows are reference data, not balances — reported, not judged. */
const REFERENCE = [
  { table: 'customers', label: 'العملاء' },
  { table: 'products', label: 'الأصناف' },
  { table: 'warehouses', label: 'المخازن' },
  { table: 'users', label: 'المستخدمون' },
];

console.log(`فحص للقراءة فقط: ${target}`);
console.log(`حجم الملف: ${(readFileSync(target).length / 1024 / 1024).toFixed(2)} م.ب`);
console.log('');

const found = [];
const missing = [];
for (const { table, label } of MONEY) {
  if (!exists(table)) { missing.push(table); continue; }
  const n = count(`SELECT COUNT(*) AS n FROM ${table}`);
  if (n > 0) found.push({ table, label, n });
}

console.log('الجداول المالية والمخزنية:');
if (found.length === 0) {
  console.log('  ✓ كلها فاضية — الأرصدة تبدأ من صفر فعلًا.');
} else {
  for (const { table, label, n } of found) {
    console.log(`  ✗ ${label} (${table}): ${n} صف`);
  }
}

// A stocked shelf with no movement history means rows were written around the ledger.
// Quantities are integers scaled by 1000 (milli_qty) so halves of a bag stay exact.
const stockRows = exists('warehouse_stock') ? count('SELECT COUNT(*) AS n FROM warehouse_stock WHERE milli_qty>0') : 0;
if (stockRows > 0) console.log(`  ! أرصدة مخزون موجبة: ${stockRows} صنف/مخزن (راجع إنها افتتاحية مقصودة)`);
else if (exists('warehouse_stock')) console.log('  ✓ أرفف المخزن كلها صفر.');

console.log('');
console.log('بيانات مرجعية (مش أرصدة):');
for (const { table, label } of REFERENCE) {
  if (!exists(table)) { missing.push(table); continue; }
  console.log(`  · ${label}: ${count(`SELECT COUNT(*) AS n FROM ${table}`)}`);
}

// A missing table usually means the file is from an older schema, not that it is clean.
if (missing.length > 0) {
  console.log('');
  console.log(`  ! جداول مش موجودة في الملف ده (${missing.length}): ${missing.join(', ')}`);
  console.log('    غالبًا الملف من إصدار قديم؛ شغّل الخدمة مرة على نسخة منه عشان تُنشأ، ثم أعد الفحص.');
}

// Customers with a nonzero balance in either direction — the number the first operator will read.
if (exists('office_debts_v1') || exists('office_receipts_v1')) {
  const balances = exists('office_debts_v1')
    ? count(`SELECT COUNT(*) AS n FROM office_debts_v1 d
             WHERE d.amount_piasters <> COALESCE((SELECT SUM(amount_piasters) FROM office_debt_corrections_v1 c WHERE c.customer_id=d.customer_id),0)`)
    : 0;
  if (balances > 0) console.log(`  ! عملاء رصيدهم القديم مش صفر: ${balances}`);
}

db.close();
console.log('');
if (found.length > 0) {
  console.log('النتيجة: الملف فيه بيانات. متسلّمهوش للفريق قبل ما تتشال أو تتأكد إنها مقصودة.');
  process.exit(1);
}
console.log('النتيجة: نضيف. مفيش أرصدة ولا حركات مالية.');
