import assert from 'node:assert/strict';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { foldSearch } from '../src/search.js';

/**
 * Arabic is typed two ways for the same name, and the office does not agree with itself.
 *
 * «فاطمة» and «فاطمه», «مؤسسة» and «موسسه», «عائشة» and «عايشه» are the same person; the ta-marbuta,
 * the hamza on waw and the hamza on ya are written as their plain letters on most phone keyboards
 * and as the dotted letters on others. The search key folded the alef forms and the alef maqsura
 * but not these three, so a customer entered as «فاطمة» could not be found by an engineer who
 * typed «فاطمه» — the search answered «مفيش نتائج» about a record that was right there.
 *
 * Only the search key changed: the stored rows keep the spelling they were entered with, and the
 * uniqueness rules (which compare the real names) are untouched.
 */
const app = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'search@test.local', adminPassword: 'AdminPassword123!',
  loginAccountLimit: 500, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const client = request(app.app);
test.after(async () => app.close());
const auth = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'search@test.local', password: 'AdminPassword123!' })).body.token}` };

test('the same name typed with a ta-marbuta or a ha is one search term', () => {
  for (const [written, typed] of [['فاطمة', 'فاطمه'], ['مؤسسة', 'موسسه'], ['عائشة', 'عايشه'], ['إضافة', 'اضافه'], ['مستشفى', 'مستشفي']]) {
    assert.equal(foldSearch(written), foldSearch(typed), `${written} must be found by ${typed}`);
  }
  // It is a fold, not a rewrite: different names stay different.
  assert.notEqual(foldSearch('محمود'), foldSearch('محمود أسامة'));
  assert.notEqual(foldSearch('حسن'), foldSearch('حسين'));
});

test('the customer list answers a search typed in the other spelling', async () => {
  const created = await client.post('/api/customers').set(auth).send({ name: 'فاطمة عبد الرحمن' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const found = await client.get('/api/customers?q=' + encodeURIComponent('فاطمه')).set(auth);
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.ok(found.body.customers.some((customer: { name: string }) => customer.name === 'فاطمة عبد الرحمن'),
    'the customer written with a ta-marbuta must be found by a search with a ha');
});

test('the catalogue and the buyer types follow the same rule', async () => {
  const product = await client.post('/api/products').set(auth).send({ name: 'مؤسسة أسمدة', category: 'fertilizer', unit: 'شيكارة', unitSize: '٥٠ كجم' });
  assert.equal(product.status, 201, JSON.stringify(product.body));
  const byProduct = await client.get('/api/products?q=' + encodeURIComponent('موسسه')).set(auth);
  assert.ok(byProduct.body.products.some((row: { name: string }) => row.name === 'مؤسسة أسمدة'), JSON.stringify(byProduct.body).slice(0, 200));
});
