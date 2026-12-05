import assert from 'node:assert/strict';
import test from 'node:test';
import { haversine, identicalRun, implausibleMove, IMPOSSIBLE_SPEED_MPS } from '../src/geo.js';

/*
 * Mock-location detection on the phone rests on `mocked`, a flag Android and iOS may simply not
 * provide — and `undefined` is accepted, deliberately, because refusing it would block honest
 * engineers on devices that do not report it. Nothing on the server looked at whether a fix was
 * physically possible, so a device with a spoofer installed could put its engineer anywhere.
 *
 * The detector here is deliberately narrow. Every test below that expects a rejection is something
 * no vehicle can do; every test that expects acceptance is something a real phone does every day.
 * Getting that balance wrong is worse than not having the check: a false rejection loses a real
 * engineer's tracking, and the fix for that is switching the feature off.
 */
const alexandria = { lat: 31.2001, lng: 29.9187, accuracy: 8 };
const cairo = { lat: 30.0444, lng: 31.2357, accuracy: 8 }; // ~180 km away
const at = (base: { lat: number; lng: number; accuracy: number | null }, secondsLater: number) => ({ ...base, recordedAt: secondsLater * 1000 });

test('a jump no vehicle could make is refused', () => {
  // Alexandria to Cairo is about 180 km; at 324 km/h that is still over half an hour.
  const move = implausibleMove({ ...alexandria, recordedAt: 0 }, { ...cairo, recordedAt: 120 * 1000 });
  assert.equal(move?.code, 'IMPOSSIBLE_SPEED');
  assert.ok(move!.distanceMeters > 150000, `distance was ${move!.distanceMeters} m`);
});

test('a fast car on a highway is not refused', () => {
  // 130 km/h for ten minutes: a real, if unwise, drive. 90 m/s is the ceiling for a reason.
  const metres = (130 * 1000 / 3600) * 600;
  const north = { lat: alexandria.lat + metres / 111320, lng: alexandria.lng, accuracy: 8 };
  assert.equal(implausibleMove({ ...alexandria, recordedAt: 0 }, { ...north, recordedAt: 600 * 1000 }), null);
});

test('a fix that admits to poor accuracy cannot prove a jump', () => {
  // A 3 km cell-tower fix, two minutes later, is normal in a village and is not evidence of anything.
  const far = { lat: 31.23, lng: 29.95, accuracy: 2000 };
  assert.equal(implausibleMove({ ...alexandria, recordedAt: 0 }, { ...far, recordedAt: 120 * 1000 }), null);
});

test('a clock that went backwards does not produce a speed', () => {
  // The phone's clock is the phone's problem; the clock-skew rule owns that, not this one.
  assert.equal(implausibleMove({ ...alexandria, recordedAt: 600000 }, { ...cairo, recordedAt: 0 }), null);
});

test('the same spot twice is not, by itself, a jump', () => {
  // Standing still is reported as IDENTICAL_COORDINATES, and the caller decides — a single repeat is
  // what a red light looks like.
  const move = implausibleMove({ ...alexandria, recordedAt: 0 }, { ...alexandria, recordedAt: 30000 });
  assert.equal(move?.code, 'IDENTICAL_COORDINATES');
  assert.ok(move!.distanceMeters < 1);
});

test('a gap too short to measure a speed is never refused', () => {
  /*
   * The regression this rule exists for: the first fix after a shift starts is recorded a fraction
   * of a second after the start's own fix, a few metres away. Dividing a metre by 0.2 s produces a
   * speed no vehicle reaches, and the honest fix was being refused as spoofed. Metres of GPS noise
   * over a tenth of a second is rounding, not a vehicle.
   */
  const moved = { lat: alexandria.lat + 0.0001, lng: alexandria.lng, accuracy: 12 }; // ~11 m
  assert.equal(implausibleMove({ ...alexandria, accuracy: 8, recordedAt: 0 }, { ...moved, recordedAt: 200 }), null);
  assert.equal(implausibleMove({ ...alexandria, accuracy: 8, recordedAt: 0 }, { ...moved, recordedAt: 1000 }), null);
});

test('a long flat line at one spot with one accuracy is what a pinned mock looks like', () => {
  const pinned = Array.from({ length: 25 }, (_, index) => ({ ...alexandria, recordedAt: index * 1000 }));
  assert.equal(identicalRun(pinned), true);
});

test('a parked phone under open sky is not a flat line', () => {
  // A real receiver keeps re-solving and the answer wobbles by a few metres.
  const parked = Array.from({ length: 25 }, (_, index) => ({ lat: 31.2001 + (index % 3) * 0.00003, lng: 29.9187, accuracy: 6, recordedAt: index * 1000 }));
  assert.equal(identicalRun(parked), false);
});

test('a short stop is not a flat line', () => {
  // Ten identical fixes is a traffic light, not a spoofer.
  const stopped = Array.from({ length: 10 }, (_, index) => ({ ...alexandria, recordedAt: index * 1000 }));
  assert.equal(identicalRun(stopped), false);
});

test('the speed ceiling is above anything a car does', () => {
  // 324 km/h. Written down so nobody lowers it to «reasonable» and starts refusing honest drives.
  assert.equal(IMPOSSIBLE_SPEED_MPS, 90);
  assert.ok(haversine(alexandria, cairo) > 150000);
});
