import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

/**
 * The dashboard's service worker: the only place a browser push becomes a visible notification,
 * and the one file in the feature with no build step and no runner of its own. It is loaded
 * here in a sandbox that records what the worker would show and where a click would land —
 * the same handlers the browser will install from /sw.js.
 */
const source = readFileSync(fileURLToPath(new URL('../../dashboard/public/sw.js', import.meta.url)), 'utf8');

type Shown = { title: string; opts: { body: string; tag: string; data: Record<string, unknown> } };

function loadWorker(windows: Array<{ focus: () => Promise<void> }> = []) {
  const shown: Shown[] = [];
  const opened: string[] = [];
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  const sandbox = {
    self: {
      addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => { handlers.set(type, fn); },
      registration: {
        showNotification: async (title: string, opts: Shown['opts']) => { shown.push({ title, opts }); },
      },
      clients: {
        matchAll: async () => windows,
        openWindow: async (url: string) => { opened.push(url); },
      },
    },
  };
  vm.runInNewContext(source, sandbox, { filename: 'sw.js' });
  const fire = async (type: string, event: Record<string, unknown>) => {
    const handler = handlers.get(type);
    assert.ok(handler, `the worker listens for ${type}`);
    let settled: Promise<unknown> | undefined;
    handler({ ...event, waitUntil: (p: Promise<unknown>) => { settled = p; } });
    if (settled) await settled;
  };
  return { shown, opened, fire };
}

test('a push payload becomes one notification, and order alerts share their tag', async () => {
  const worker = loadWorker();
  await worker.fire('push', {
    data: {
      json: () => ({ title: 'طلبية جديدة من الميدان', body: 'مزرعة النور', data: { type: 'new_order', orderId: 'o1' } }),
      text: () => { throw new Error('json path must be taken'); },
    },
  });
  assert.equal(worker.shown.length, 1);
  assert.equal(worker.shown[0].title, 'طلبية جديدة من الميدان');
  assert.equal(worker.shown[0].opts.body, 'مزرعة النور');
  assert.equal(worker.shown[0].opts.tag, 'elhelp-new-order', 'a burst of orders stacks into one place');
  assert.deepEqual(worker.shown[0].opts.data, { type: 'new_order', orderId: 'o1' });
});

test('a non-JSON payload falls back to its text, with the quiet tag', async () => {
  const worker = loadWorker();
  await worker.fire('push', {
    data: {
      json: () => { throw new Error('not json'); },
      text: () => 'raw body from the push service',
    },
  });
  assert.equal(worker.shown.length, 1);
  assert.equal(worker.shown[0].title, 'الهلب جروب', 'the default title stands when the payload gives none');
  assert.equal(worker.shown[0].opts.body, 'raw body from the push service');
  assert.equal(worker.shown[0].opts.tag, 'elhelp-push', 'a test or fallback notice never replaces a real order');
});

test('an empty push still shows something readable instead of crashing', async () => {
  const worker = loadWorker();
  await worker.fire('push', { data: null });
  assert.equal(worker.shown.length, 1);
  assert.equal(worker.shown[0].title, 'الهلب جروب');
  assert.equal(worker.shown[0].opts.body, '');
});

test('clicking the notification focuses an open dashboard window', async () => {
  let focused = 0;
  const worker = loadWorker([{ focus: async () => { focused += 1; } }]);
  let closed = 0;
  await worker.fire('notificationclick', { notification: { close: () => { closed += 1; } } });
  assert.equal(closed, 1, 'the notification goes away once acted on');
  assert.equal(focused, 1, 'the existing window comes forward');
  assert.deepEqual(worker.opened, [], 'no second window when one is already open');
});

test('with no window open the click opens the dashboard', async () => {
  const worker = loadWorker([]);
  await worker.fire('notificationclick', { notification: { close: () => undefined } });
  assert.deepEqual(worker.opened, ['/']);
});
