#!/usr/bin/env node
/**
 * `npm run check:db` — the sales figures, checked against a server the way a browser sees it.
 *
 * The unit tests run in-process against `:memory:` and prove the arithmetic. This script proves the
 * same behaviour over HTTP on a database built the way an office builds one: a warehouse with an
 * opening balance, a rep, two customers, one invoice paid in full and partly returned, and one
 * ordinary unpaid invoice. It is the difference between «the function returns −550,000» and «the
 * invoice the office downloads says 5,500 in the customer's favour».
 *
 * It writes /tmp/elhelb-check.{xlsx,pdf,txt} so the files can be opened in Excel and a PDF reader
 * rather than inspected as bytes.
 *
 *   PORT=4400 DB_PATH=/tmp/shop.db ADMIN_EMAIL=… ADMIN_PASSWORD=… node server/dist/index.js
 *   BASE=http://localhost:4400 ADMIN_EMAIL=… ADMIN_PASSWORD=… npm run check:db
 */
import { writeFileSync } from 'node:fs';

const BASE = (process.env.BASE ?? 'http://localhost:4400').replace(/\/$/, '');
const CREDENTIALS = {
  email: process.env.ADMIN_EMAIL ?? 'admin@test.local',
  password: process.env.ADMIN_PASSWORD ?? 'AdminPassword1234',
};

const read = async (response) => {
  const text = await response.text();
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 400) }; }
};
const login = await read(await fetch(`${BASE}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(CREDENTIALS),
}));
if (!login.token) {
  console.error(`✖ الدخول فشل على ${BASE} — شغّل السيرفر أولًا أو راجع البيانات.\n${JSON.stringify(login).slice(0, 200)}`);
  process.exit(1);
}
const headers = { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' };
const get = async (path) => read(await fetch(`${BASE}${path}`, { headers }));
const post = async (path, body) => read(await fetch(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) }));

const uuid = () => crypto.randomUUID();
const log = [];
let failures = 0;
const check = (label, ok, detail = '') => {
  if (!ok) failures++;
  log.push(`${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
};

/* ---------------------------------------------------------------- a shop, built the way one is */
const warehouse = (await post('/api/warehouse/warehouses', { name: 'مخزن طنطا' })).warehouse;
const products = [];
for (const spec of [
  { name: 'روكس · شيكارة كيلو', category: 'other', unit: 'شيكارة', unitSize: '1 كجم' },
  { name: 'مبيد · عبوة لتر', category: 'other', unit: 'عبوة', unitSize: '1 لتر' },
  { name: 'سماد · شيكارة ٥٠ كجم', category: 'other', unit: 'شيكارة', unitSize: '50 كجم' },
]) products.push((await post('/api/warehouse/products', spec)).product);
for (const product of products) {
  await post('/api/warehouse/movements', { id: uuid(), kind: 'opening', productId: product.id, toWarehouseId: warehouse.id, qty: 500 });
}

const stamp = Date.now();
const rep = (await post('/api/reps', { name: 'محمود · مهندس', email: `rep${stamp}@test.local`, password: 'RepPassword123!', region: 'طنطا' })).user;
const nasser = (await post('/api/customers', { name: `محمد · طنطا ${stamp}`, phone: '01012345678', governorate: 'الغربية', district: 'طنطا' })).customer;
const ahmed = (await post('/api/customers', { name: `أحمد · المحلة ${stamp}`, phone: '01098765432', governorate: 'الغربية', district: 'المحلة' })).customer;

/* Invoice 1: 20 sacks at 500 and 10 bottles at 600 = 16,000, paid in full. */
await post('/api/sales', {
  id: uuid(), customerId: nasser.id, warehouseId: warehouse.id, repId: rep.id, paid: 16000,
  lines: [
    { productId: products[0].id, qty: 20, price: 500 },
    { productId: products[1].id, qty: 10, price: 600 },
  ],
});
const invoice1 = (await get(`/api/sales/customer-ranking/${nasser.id}`)).invoices[0].id;

/* Five sacks and five bottles come back: 2,500 + 3,000 = 5,500 of goods he already paid for. */
const before = await get(`/api/sales/corrections/sale/${invoice1}`);
const sacks = before.lines.find((l) => l.name.includes('روكس'));
const bottles = before.lines.find((l) => l.name.includes('مبيد'));
await post(`/api/sales/corrections/sale/${invoice1}`, {
  id: uuid(), reason: 'مرتجع ٥ شكاير و٥ عبوات — العميل رجّعهم سليمين',
  balancePiasters: before.balancePiasters, revision: before.revision,
  lines: [
    { lineId: sacks.id, correctedMilli: 5000, returnedMilli: 5000, stockKind: 'returned' },
    { lineId: bottles.id, correctedMilli: 5000, returnedMilli: 5000, stockKind: 'returned' },
  ],
  cash: null,
});

/* Invoice 2: an ordinary unpaid sale, so not every customer in the book is a creditor. */
const sale2 = await post('/api/sales', {
  id: uuid(), customerId: ahmed.id, warehouseId: warehouse.id, repId: rep.id, paid: 0,
  lines: [{ productId: products[2].id, qty: 4, price: 250 }],
});
check('فاتورة غير مدفوعة اتسجلت', !sale2.error, JSON.stringify(sale2).slice(0, 120));

/* ---------------------------------------------------------------- the invoice the office prints */
log.push('', '═══ الفاتورة بعد المرتجع ═══');
const invoice = await get(`/api/sales/corrections/sale/${invoice1}`);
const returned = invoice.lines.reduce((sum, l) => sum + l.correctedAmount, 0);
const net = invoice.record.total - returned;
const balance = net - invoice.record.paid;
log.push(`   الإجمالي  ${invoice.record.total / 100}`);
log.push(`   المرتجع   ${returned / 100}`);
log.push(`   الصافي    ${net / 100}`);
log.push(`   المدفوع   ${invoice.record.paid / 100}`);
log.push(`   الرصيد    ${balance / 100}  ${balance < 0 ? '← لصالح العميل' : '← على العميل'}`);

check('الإجمالي 16,000', invoice.record.total === 1_600_000, String(invoice.record.total / 100));
check('المرتجع 5,500', returned === 550_000, String(returned / 100));
check('الصافي 10,500', net === 1_050_000, String(net / 100));
check('المدفوع 16,000', invoice.record.paid === 1_600_000, String(invoice.record.paid / 100));
check('الرصيد −5,500 لصالح العميل، مش عليه', balance === -550_000, String(balance / 100));
check('كل سطر مرتجع بيوضّح نوعه', invoice.lines.every((l) => l.returned === 0 || l.stockKind === 'returned'),
  JSON.stringify(invoice.lines.map((l) => l.stockKind)));

/* ---------------------------------------------------------------- the two panels of the screen */
log.push('', '═══ شاشة المبيعات ═══');
const overview = await get('/api/sales/overview');
const creditor = (overview.creditors || []).find((c) => c.id === nasser.id);
const debtor = (overview.debtors || []).find((c) => c.id === ahmed.id);
log.push(`   أرصدة لصالح العملاء  ${overview.credit}`);
log.push(`   مديونية العملاء      ${overview.due}`);
check('محمد في «أرصدة لصالح العملاء» بـ5,500', creditor?.credit === 5500, JSON.stringify(creditor ?? {}).slice(0, 90));
check('أحمد في «مديونية العملاء» بـ1,000', debtor?.due === 1000, JSON.stringify(debtor ?? {}).slice(0, 90));
check('الرصيدان منفصلان: 5,500 و1,000', overview.credit === 5500 && overview.due === 1000, `${overview.credit} / ${overview.due}`);

/* ---------------------------------------------------------------- the shelf */
log.push('', '═══ المخزون ═══');
const shelf = await get(`/api/warehouse/stock?warehouseId=${warehouse.id}`);
const shelfRow = (shelf.stock || []).find((p) => String(p.name).includes('روكس'));
const onHand = shelfRow ? Number(shelfRow.qty) : NaN;
log.push(`   روكس: ${onHand} ${shelfRow?.unit ?? ''}  (افتتاحي 500 − بيع 20 + مرتجع 5)`);
check('الشيكارات 485 على الرف', onHand === 485, String(onHand));

/* ---------------------------------------------------------------- the money goes back */
log.push('', '═══ رد المبلغ للعميل ═══');
const held = await get(`/api/sales/corrections/sale/${invoice1}`);
const refund = await post(`/api/sales/corrections/sale/${invoice1}`, {
  id: uuid(), reason: 'رد المبلغ الزائد للعميل نقدًا',
  balancePiasters: held.balancePiasters, revision: held.revision,
  lines: [{ lineId: sacks.id, correctedMilli: 1, returnedMilli: 1, stockKind: 'returned' }],
  cash: { kind: 'refund', amountPiasters: 550_000 },
});
check('الاسترداد اتسجل', !refund.error, JSON.stringify(refund).slice(0, 120));

const afterRefund = await get('/api/sales/overview');
const leftover = (afterRefund.creditors || []).find((c) => c.id === nasser.id)?.credit ?? 0;
log.push(`   رصيد محمد بعد الاسترداد: ${leftover}`);
/*
 * A refund rides on a correction, and that correction returns a thousandth of a sack — a quarter of
 * a piaster of goods — so what is left is rounding, not money. The check is that the credit is gone.
 */
check('الرصيد اتقفل (متبقي أقل من جنيه)', leftover < 1, String(leftover));
check('مديونية أحمد ما اتغيرتش', afterRefund.due === 1000, String(afterRefund.due));

/* ---------------------------------------------------------------- the files */
log.push('', '═══ الملفات ═══');
const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(Date.now());
const csv = await fetch(`${BASE}/api/kpis.csv?from=${day}&to=${day}`, { headers });
const csvText = await csv.text();
check('CSV بيرد بجدول فيه «المهندس»', csv.status === 200 && csvText.includes('المهندس'), String(csv.status));

const period = day.slice(0, 7);
const xlsx = await fetch(`${BASE}/api/sales/period-report.xlsx?period=${period}`, { headers });
const xlsxBytes = Buffer.from(await xlsx.arrayBuffer());
writeFileSync('/tmp/elhelb-check.xlsx', xlsxBytes);
check('إكسيل المبيعات ملف حقيقي', xlsx.status === 200 && xlsxBytes.subarray(0, 2).toString() === 'PK',
  `${xlsx.status} · ${xlsxBytes.length} بايت · /tmp/elhelb-check.xlsx`);

const current = await get(`/api/sales/corrections/sale/${invoice1}`);
const pdf = await fetch(`${BASE}/api/sales/invoice/${invoice1}/pdf?version=${current.version}`, { headers });
const pdfBytes = Buffer.from(await pdf.arrayBuffer());
writeFileSync('/tmp/elhelb-check.pdf', pdfBytes);
check('فاتورة PDF', pdf.status === 200 && pdfBytes.subarray(0, 5).toString() === '%PDF-',
  `${pdf.status} · ${pdfBytes.length} بايت · /tmp/elhelb-check.pdf`);

writeFileSync('/tmp/elhelb-check.txt', log.join('\n') + '\n');
process.stdout.write(log.join('\n') + '\n\n');
process.stdout.write(failures ? `✖ ${failures} فحص فشل\n` : `✅ ${log.filter((l) => l.startsWith('✅')).length} فحص كلهم نجحوا\n`);
process.exit(failures ? 1 : 0);
