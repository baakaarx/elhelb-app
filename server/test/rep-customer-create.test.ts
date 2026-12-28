import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { createApp } from '../src/app.js';

/**
 * Item 4 of the pending list: the field engineer adds the customer he brings, and the office
 * dashboard's «المهندس» column is the attribution — the row is born assigned to its maker.
 * The office's own powers are unchanged: it still assigns anywhere, still owns the price list.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, retentionDays: 365, timezone: 'Africa/Cairo',
  adminEmail: 'admin@repcust.test', adminPassword: 'TestPassword123!', allowedOrigins: [], port: 0,
  trustProxy: false, loginAccountLimit: 50, loginRateLimit: { windowMs: 60000, limit: 5000 },
  apiRateLimit: { windowMs: 60000, limit: 5000 },
});
const client = request(instance.app);
test.after(async () => { await instance.close(); });
const headers = (token: string, role: 'admin' | 'rep') => ({ 'X-Mandoub-Token': token, 'X-Mandoub-Client': role });

async function login(email: string, password: string) {
  const result = await client.post('/api/auth/login').send({ email, password });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.token as string;
}

async function addRep(adminToken: string, name: string, email: string) {
  const result = await client.post('/api/reps').set(headers(adminToken, 'admin'))
    .send({ region: 'منطقة اختبار', name, email, password: 'RepPassword123!' });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body.user.id as string;
}

let admin = headers('', 'admin');
let repA = headers('', 'rep');
let repB = headers('', 'rep');
let repAId = '';
let repBId = '';

test('set the installation up: a manager and two engineers', async () => {
  const adminToken = await login('admin@repcust.test', 'TestPassword123!');
  admin = headers(adminToken, 'admin');
  repAId = await addRep(adminToken, 'مهندس ألفا', 'rep.a@repcust.test');
  repBId = await addRep(adminToken, 'مهندس بيتا', 'rep.b@repcust.test');
  repA = headers(await login('rep.a@repcust.test', 'RepPassword123!'), 'rep');
  repB = headers(await login('rep.b@repcust.test', 'RepPassword123!'), 'rep');
});

test('an engineer adds the customer he brings, born assigned to himself', async () => {
  const created = await client.post('/api/customers').set(repA)
    .send({ name: 'مزرعة ياسمين', phone: '01000000011', governorate: 'الغربية', district: 'طنطا', village: 'محلة كبيرة' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.customer.repId, repAId, 'the customer is his — that is the attribution');

  // He sees it on the next load; his colleague never does.
  const mine = await client.get('/api/customers').set(repA);
  assert.equal(mine.status, 200);
  assert.ok(mine.body.customers.some((c: { name: string }) => c.name === 'مزرعة ياسمين'), 'his own list has it');
  const theirs = await client.get('/api/customers').set(repB);
  assert.ok(!theirs.body.customers.some((c: { name: string }) => c.name === 'مزرعة ياسمين'), "a colleague's list does not");

  // The office list names him in the «المهندس» column — the clear assignment the request asked for.
  const office = await client.get('/api/customers').set(admin);
  const row = office.body.customers.find((c: { name: string }) => c.name === 'مزرعة ياسمين');
  assert.ok(row, 'the office sees the customer the field added');
  assert.equal(row.repId, repAId);
  assert.equal(row.repName, 'مهندس ألفا');
});

test('the office keeps its decisions: price tier, assignment, duplicates', async () => {
  // The price list is the office's call, so the field cannot stamp a tier on the way in.
  const tiered = await client.post('/api/customers').set(repA)
    .send({ name: 'عميل بسعر', priceTierId: randomUUID() });
  assert.equal(tiered.status, 403, JSON.stringify(tiered.body));
  assert.equal(tiered.body.code, 'PRICE_TIER_FORBIDDEN');

  // Nor can he hand the customer to a colleague: a body naming someone else is refused, not
  // quietly reassigned — reassignment is a separate office decision with its own screen.
  const handed = await client.post('/api/customers').set(repA)
    .send({ name: 'عميل لبيتا', repId: repBId });
  assert.equal(handed.status, 403, JSON.stringify(handed.body));
  assert.equal(handed.body.code, 'CUSTOMER_ASSIGN_FORBIDDEN');

  // A double tap must not leave two rows with one name in his own list.
  const again = await client.post('/api/customers').set(repA)
    .send({ name: 'مزرعة ياسمين' });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.code, 'CUSTOMER_EXISTS');

  // An unassigned company customer is the office's to assign — the field asks, he does not copy.
  const company = await client.post('/api/customers').set(admin).send({ name: 'عميل الشركة' });
  assert.equal(company.status, 201, JSON.stringify(company.body));
  assert.equal(company.body.customer.repId, null);
  const copy = await client.post('/api/customers').set(repB).send({ name: 'عميل الشركة' });
  assert.equal(copy.status, 409, JSON.stringify(copy.body));
  assert.equal(copy.body.code, 'CUSTOMER_EXISTS');

  // Pipeline state is the office's column too: a crafted body cannot birth a customer as
  // «lost» — his row starts at «new» exactly as the office's edit screens expect.
  const staged = await client.post('/api/customers').set(repA)
    .send({ name: 'عميل مصطنع المرحلة', stage: 'lost', lostReason: 'محاولة تزوير' });
  assert.equal(staged.status, 201, JSON.stringify(staged.body));
  assert.equal(staged.body.customer.stage, 'new', 'the field cannot stamp a pipeline stage');
  assert.equal(staged.body.customer.lostReason, '');
});

test('the office path itself is unchanged', async () => {
  // Assigning on create, for any engineer, still works — that is the office's own screen.
  const assigned = await client.post('/api/customers').set(admin)
    .send({ name: 'عميل بيتا الجديد', repId: repBId });
  assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
  assert.equal(assigned.body.customer.repId, repBId);

  // And a warehouse account still cannot reach the customer book at all.
  const staff = await client.post('/api/staff').set(admin)
    .send({ name: 'أمين', email: 'wh@repcust.test', password: 'Warehouse12345!', accessScope: 'warehouse' });
  assert.equal(staff.status, 201, JSON.stringify(staff.body));
  const wh = headers(await login('wh@repcust.test', 'Warehouse12345!'), 'admin');
  const refused = await client.post('/api/customers').set(wh).send({ name: 'عميل مخزن' });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
});

test('the app sheet shape — untouched optional fields sent as empty strings — is accepted', async () => {
  // NewCustomerSheet sends every field on every submit, blanks included. The schema must keep
  // accepting that shape: tightening an optional field to non-empty would refuse every engineer
  // who only typed a name, with a validation error that reads like a permission problem.
  const created = await client.post('/api/customers').set(repA)
    .send({ name: 'عميل الورقة الفاضية', phone: '', governorate: '', district: '', village: '', notes: '' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.customer.repId, repAId);
});
