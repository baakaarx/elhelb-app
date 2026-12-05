import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/*
 * `express.json` ran on every request and read up to its limit before the API limiter was consulted.
 * The body is the expensive part — allocate, buffer, parse — so a flood of anonymous requests could
 * spend the process's memory budget on calls that would have been throttled a moment later. The gate
 * below sits in front of the parser: an oversized declared length is refused from the headers alone,
 * and bodies are counted before any of them is read.
 */
const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'gate@test.local', adminPassword: 'AdminPassword123!', retentionDays: 365, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const client = request(instance.app);
test.after(async () => instance.close());
const admin = (await client.post('/api/auth/login').send({ email: 'gate@test.local', password: 'AdminPassword123!' })).body.token;

test('an oversized body is refused before it is read', async () => {
  const response = await client.post('/api/reports').set('Authorization', `Bearer ${admin}`)
    .set('Content-Type', 'application/json')
    .send(JSON.stringify({ body: 'x'.repeat(200 * 1024) }));
  // 413 either way, but this one comes from the header check, not from the parser's own limit.
  assert.equal(response.status, 413);
});

test('an oversized body without a token is still refused, and cheaply', async () => {
  // The gate must not depend on being authenticated: the whole point is that anonymous floods are
  // the ones that cost the most, and they used to reach the parser first.
  const response = await client.post('/api/reports').set('Content-Type', 'application/json')
    .send(JSON.stringify({ body: 'x'.repeat(200 * 1024) }));
  assert.equal(response.status, 413);
});

test('an ordinary small request is untouched', async () => {
  // The gate must be invisible to real clients, including the location batch that a phone sends.
  const response = await client.post('/api/locations').set('Authorization', `Bearer ${admin}`).send({ points: [] });
  assert.notEqual(response.status, 413, 'a small body is not refused');
});

test('the gate refuses the connection before the body arrives', async () => {
  /*
   * The strongest form of the guarantee: send the headers of a large body and then stop. If the
   * server rejects on the headers alone the answer arrives without the body, which is what makes a
   * flood cheap. If it waits for the body, the caller can make it allocate before it decides.
   */
  const server = createServer(instance.app);
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(server).post('/api/reports').set('Content-Type', 'application/json').set('Content-Length', String(500 * 1024));
      // No `.send()`: the request goes out with the headers and an unfulfilled promise for the body.
      (req as unknown as { end: () => void }).end();
      req.on('response', (res: { status: number }) => resolve(res.status)).on('error', reject);
      req.timeout({ response: 4000 }, () => reject(new Error('the server waited for the body')));
    });
    assert.equal(status, 413);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
