import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import request from 'supertest';
import {createApp} from '../src/app.js';

/**
 * The assistant's field alerts must judge the same engineer by the same rule as the live board.
 * `fieldAlerts` had its own copy of the numbers (15 minutes without a fix, 60 without a visit),
 * while the board and `/api/health` used STALE_GPS_MINUTES and IDLE_REASON_MINUTES. An
 * installation that widened the GPS grace for a weak-signal area kept receiving «انقطاع GPS»
 * from the assistant minutes after the fix arrived.
 */
function instance(staleGpsMinutes: number, idleReasonMinutes: number) {
  return createApp({dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'alerts@test.local',
    adminPassword: 'AdminPassword123!', loginAccountLimit: 500, loginRateLimit: {windowMs: 60000, limit: 5000},
    staleGpsMinutes, idleReasonMinutes});
}
const run = async (app: ReturnType<typeof instance>, admin: string) =>
  (await request(app.app).post('/api/agent/run').set({Authorization: `Bearer ${admin}`}).send({task: 'field-alerts'})).body.result;

test('a widened GPS grace applies to the assistant alerts too, and the default still fires', async () => {
  for (const [staleGpsMinutes, expected] of [[45, false], [15, true]] as const) {
    const app = instance(staleGpsMinutes, 60);
    try {
      const client = request(app.app);
      const admin = (await client.post('/api/auth/login').send({email: 'alerts@test.local', password: 'AdminPassword123!'})).body.token;
      const created = await client.post('/api/reps').set({Authorization: `Bearer ${admin}`})
        .send({name: 'مهندس تنبيه', email: `alert-${staleGpsMinutes}@test.local`, password: 'Password12345!', region: 'طنطا'});
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const repToken = (await client.post('/api/auth/login').send({email: `alert-${staleGpsMinutes}@test.local`, password: 'Password12345!'})).body.token;
      const rep = {Authorization: `Bearer ${repToken}`, 'X-Mandoub-Client': 'rep'};
      const location = {lat: 30.7, lng: 31.1, accuracy: 8};
      const started = await client.post('/api/shifts/start').set(rep).send({consentVersion: '1.0', deviceId: `device-alerts-${staleGpsMinutes}`, location});
      assert.equal(started.status, 200, JSON.stringify(started.body));
      // One fix 20 minutes old: stale under the default 15, fresh under a configured 45. The
      // shift — and the fix its own start recorded — is dated an hour back first: a client cannot
      // send a fix that precedes its shift, and the start fix would otherwise be the newer one.
      const beganAt = Date.now() - 3600000;
      app.store.run('UPDATE shifts SET started_at=? WHERE id=?', beganAt, started.body.shift.id);
      app.store.run('UPDATE locations SET recorded_at=? WHERE shift_id=?', beganAt, started.body.shift.id);
      const fixAt = Date.now() - 20 * 60000;
      const pushed = await client.post('/api/locations').set(rep).send({points: [{
        id: randomUUID(), shiftId: started.body.shift.id, ...location, speed: 0, heading: 0, battery: 70, recordedAt: fixAt,
      }]});
      assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
      const alerts = (await run(app, admin)).details.alerts as Array<{code: string}>;
      assert.equal(alerts.some(alert => alert.code === 'stale_gps'), expected,
        `staleGpsMinutes=${staleGpsMinutes} must ${expected ? '' : 'not '}raise stale_gps: ${JSON.stringify(alerts)}`);
      // The route now keeps its configuration for signed-in callers; the manager reads it with his
      // token exactly as the dashboard does.
      assert.equal((await client.get('/api/health').set({Authorization: `Bearer ${admin}`})).body.staleGpsMinutes, staleGpsMinutes);
    } finally { app.close(); }
  }
});
