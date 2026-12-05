import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { haversine } from '../src/geo.js';

/*
 * A visit recorded where the engineer stood and nothing else. The office read «وصل الساعة ١٠:٤٢» and
 * had no way to tell a farm gate from a café across town, because there was no customer coordinate to
 * compare with — and no column to hold one.
 *
 * The distance is recorded on the visit and never used to refuse it. A building, a mall and a market
 * stall share a coordinate and have different doors; a radius tight enough to catch a fake would
 * refuse honest visits, and an engineer who is refused for arriving learns to press the button from
 * further away. The office decides.
 */
const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'arrive@test.local', adminPassword: 'AdminPassword123!', retentionDays: 365, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const client = request(instance.app);
test.after(async () => instance.close());
const adminToken = (await client.post('/api/auth/login').send({ email: 'arrive@test.local', password: 'AdminPassword123!' })).body.token;
const admin = { Authorization: `Bearer ${adminToken}` };

async function makeRep(tag: string) {
  const email = `arrive-${tag}-${randomUUID().slice(0, 6)}@test.local`;
  const created = await client.post('/api/reps').set(admin).send({ name: `مهندس ${tag}`, email, password: 'RepPassword123!', region: 'الاسكندرية' });
  const token = (await client.post('/api/auth/login').send({ email, password: 'RepPassword123!' })).body.token;
  return { id: created.body.user.id as string, auth: { Authorization: `Bearer ${token}` } };
}

async function startShift(rep: { auth: Record<string, string> }, tag: string) {
  const started = await client.post('/api/shifts/start').set(rep.auth).send({ consentVersion: '1.0', deviceId: `arrive-${tag}`, location: { lat: 31.2, lng: 29.9, accuracy: 8 } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
}

test('the arrival distance is recorded when the customer has a coordinate', async () => {
  const rep = await makeRep('near');
  await startShift(rep, 'near');
  const shop = { lat: 31.21, lng: 29.92 };
  const customer = await client.post('/api/customers').set(admin).send({ name: 'عميل بإحداثيات', governorate: 'الاسكندرية', repId: rep.id, ...shop });
  assert.ok([200, 201].includes(customer.status), JSON.stringify(customer.body));
  const customerId = customer.body.customer.id;
  const stand = { lat: shop.lat + 0.0018, lng: shop.lng, accuracy: 6 }; // ~200 m north
  const visit = await client.post('/api/visits/check-in').set(rep.auth).send({ id: randomUUID(), customerId, purpose: 'visit', location: stand });
  assert.ok([200, 201].includes(visit.status), JSON.stringify(visit.body));
  const row = instance.store.get('SELECT arrival_distance_m FROM visits WHERE customer_id=?', customerId)!;
  const expected = Math.round(haversine(shop, stand));
  assert.ok(row.arrival_distance_m != null, 'the distance was stored');
  assert.ok(Math.abs(Number(row.arrival_distance_m) - expected) <= 2, `stored ${row.arrival_distance_m}, expected about ${expected}`);
});

test('a far check-in is recorded, not refused', async () => {
  // The whole point of «record, do not enforce»: the visit still counts, and the office sees the
  // number. A refusal here would teach engineers to press the button somewhere else.
  const rep = await makeRep('far');
  await startShift(rep, 'far');
  const shop = { lat: 31.21, lng: 29.92 };
  const customer = await client.post('/api/customers').set(admin).send({ name: 'عميل بعيد', governorate: 'الاسكندرية', repId: rep.id, ...shop });
  const customerId = customer.body.customer.id;
  const elsewhere = { lat: 31.30, lng: 29.95, accuracy: 6 }; // ~11 km away
  const visit = await client.post('/api/visits/check-in').set(rep.auth).send({ id: randomUUID(), customerId, purpose: 'visit', location: elsewhere });
  assert.ok([200, 201].includes(visit.status), `a distant check-in must still be accepted: ${JSON.stringify(visit.body)}`);
  const row = instance.store.get('SELECT arrival_distance_m FROM visits WHERE customer_id=?', customerId)!;
  assert.ok(Number(row.arrival_distance_m) > 10000, `the distance was recorded as ${row.arrival_distance_m} m`);
});

test('a customer without a coordinate records no distance at all', async () => {
  // Null is the normal case for a book that predates the column, and it must stay normal: no
  // distance is not a distance of zero.
  const rep = await makeRep('nocoord');
  await startShift(rep, 'nocoord');
  const customer = await client.post('/api/customers').set(admin).send({ name: 'عميل بلا إحداثيات', governorate: 'الاسكندرية', repId: rep.id });
  const customerId = customer.body.customer.id;
  const visit = await client.post('/api/visits/check-in').set(rep.auth).send({ id: randomUUID(), customerId, purpose: 'visit', location: { lat: 31.2, lng: 29.9, accuracy: 6 } });
  assert.ok([200, 201].includes(visit.status));
  const row = instance.store.get('SELECT arrival_distance_m FROM visits WHERE customer_id=?', customerId)!;
  assert.equal(row.arrival_distance_m, null, 'no coordinate means no claim about distance');
});
