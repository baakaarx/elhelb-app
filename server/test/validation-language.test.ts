import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * Every validation message the customer book, the product form and the price list display comes
 * from Zod. Zod 4 ships English defaults, and those routes put `issues[0].message` straight into
 * the Arabic `error` sentence — so a 200-character name or a client sending `active: "yes"`
 * answered `Too big: expected string to have <=120 characters`. The manager screens render it
 * verbatim, and the engineer app shows `error` as-is too.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'arabic-validation@example.test', adminPassword: 'Password12345!', allowedOrigins: [], port: 0 } as any);
const client = request(instance.app);
const login = await client.post('/api/auth/login').send({ email: 'arabic-validation@example.test', password: 'Password12345!' });
assert.equal(login.status, 200);
const auth = { Authorization: `Bearer ${login.body.token}` };
test.after(async () => { await instance.close(); });

/** Latin letters only ever appear in these messages as an English sentence; field names are allowed. */
function assertNoEnglishProse(message: unknown, label: string) {
  const text = String(message ?? '');
  assert.ok(text.length > 0, `${label}: empty message`);
  // A whole English word (three or more letters) with a space on either side is prose, not a type
  // name such as `string`, `boolean` or `limit` that the API contract itself uses.
  assert.doesNotMatch(text, /\b[A-Za-z]{3,}\b(?:\s+[A-Za-z]{2,})+/, `${label}: English message leaked — ${text}`);
}

const cases: Array<{ label: string; method: 'post' | 'patch'; path: string; body: unknown; status: number }> = [
  { label: 'customer name too long', method: 'post', path: '/api/customers', body: { name: 'م'.repeat(200) }, status: 400 },
  { label: 'customer body has an unknown key', method: 'post', path: '/api/customers', body: { name: 'عميل', active: true }, status: 400 },
  { label: 'price tier name too long', method: 'post', path: '/api/price-tiers', body: { name: 'ن'.repeat(90) }, status: 400 },
  { label: 'product name too long', method: 'post', path: '/api/products', body: { name: 'ص'.repeat(200), unit: 'sack' }, status: 400 },
  { label: 'customer patch sends a string where a boolean is required', method: 'patch', path: '/api/customers/not-a-customer', body: { active: 'yes' }, status: 400 },
  { label: 'customer patch sends an unknown stage', method: 'patch', path: '/api/customers/not-a-customer', body: { stage: 'whatever' }, status: 400 },
];

for (const item of cases) {
  test(`Arabic validation message: ${item.label}`, async () => {
    const result = await (client as any)[item.method](item.path).set(auth).send(item.body);
    assert.equal(result.status, item.status, item.label);
    assertNoEnglishProse(result.body.error, item.label);
    for (const issue of result.body.issues ?? []) assertNoEnglishProse(issue.message, `${item.label} (issue)`);
  });
}

test('messages the schemas spell out are kept exactly', async () => {
  // The fix must not overwrite the hand-written Arabic each schema already carries.
  const result = await client.post('/api/customers').set(auth).send({ name: 'م' });
  assert.equal(result.status, 400);
  assert.equal(result.body.error, 'اسم العميل / المزرعة مطلوب.');
  const rep = await client.post('/api/reps').set(auth).send({ name: 'أ', email: 'bad', password: 'short', region: '' });
  assert.equal(rep.status, 400);
  assert.equal(rep.body.error, 'راجع الاسم والبريد وكلمة المرور (١٠ أحرف على الأقل)، واكتب منطقة المهندس.');
});
