/**
 * The server as the office will receive it: nothing but built files.
 *
 * `e2e-server.ts` is the development server — it mounts `mobile/dist` but serves the dashboard
 * through Vite, so the suite drives TypeScript modules rather than the bundle. That is the right
 * tool for testing behaviour during development and it is the wrong tool for the one question
 * delivery asks: does `dashboard/dist`, as built, open and work?
 *
 * This server mounts the built directories only, exactly the way `server/src/index.ts` does in
 * production, on its own port. No Vite, no source. If the build is stale, missing an asset, built
 * in development mode, or the SPA fallback answers a missing script with HTML, a browser test
 * against this server says so before the office does.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/src/app.js';
import { mountWebClients } from '../server/src/web-clients.js';

if (process.env.NODE_ENV !== 'development' || !process.env.DB_PATH || !process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD) {
  throw new Error('The delivery server requires development mode and an explicitly configured disposable database and admin.');
}

const root = fileURLToPath(new URL('..', import.meta.url));
const dashboard = resolve(root, 'dashboard/dist');
const engineer = resolve(root, 'mobile/dist');
if (!existsSync(resolve(dashboard, 'index.html'))) throw new Error(`dashboard/dist is not built: ${dashboard}`);
if (!existsSync(resolve(engineer, 'index.html'))) throw new Error(`mobile/dist is not built: ${engineer}`);

const instance = createApp({ apiRateLimit: { windowMs: 60000, limit: 5000 }, loginRateLimit: { windowMs: 60000, limit: 5000 } });

// The same function `server/src/index.ts` calls, in the same order. Duplicating the mounts here
// would let the test pass against its own copy while production served something else.
mountWebClients(instance.app, { dashboard, engineer, recordError: instance.watch.recordError });

instance.httpServer.listen(instance.config.port, '127.0.0.1', () => console.log(`Delivery server listening on ${instance.config.port}`));
let closing = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => {
  if (closing) return;
  closing = true;
  void instance.close().finally(() => process.exit(0));
});
