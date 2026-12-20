import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { mountWebClients } from './web-clients.js';
import { webPushConfigured } from './webPush.js';

// The content-security policy is applied inside createApp (see csp.ts), before the routes.
const instance = createApp();
const dashboard = fileURLToPath(new URL('../../dashboard/dist', import.meta.url));
const engineerWeb = fileURLToPath(new URL('../../mobile/dist', import.meta.url));

// The iPhone engineer client is a separate static export; / remains the manager dashboard.
// The iPhone deployment guide points this web client at a distinct subdomain so localStorage
// cannot share a manager session across the two user surfaces.
mountWebClients(instance.app, { dashboard, engineer: engineerWeb, recordError: instance.watch.recordError });

// `HOST` exists so a deployment can close the port to everything but the local proxy. Binding to
// 0.0.0.0 and relying on `trust proxy = loopback` is only safe while the port cannot be reached
// directly — an operator who cannot promise that sets HOST=127.0.0.1 and the question goes away.
instance.httpServer.listen(instance.config.port, instance.config.host, () => {
  console.log(`Elhelb engineer server is listening on ${instance.config.host}:${instance.config.port}`);
  // The manager address comes from ADMIN_EMAIL; never print the password.
  console.log(`Manager account: ${instance.config.adminEmail}`);
  // Printed at start so an operator can see the ceiling the server actually resolved — the value
  // used to be read deep inside a module with nothing reporting it, and «I set the variable» was
  // impossible to check without making a deposit.
  console.log(`Advance allowance: ${instance.config.advanceAllowancePiasters} piastres (${instance.config.advanceAllowancePiasters / 100} EGP)`);
  // Said out loud at start: an operator who set the VAPID pair sees it take effect, and one who
  // did not sees exactly why the dashboard's subscribe button is missing instead of guessing.
  console.log(webPushConfigured()
    ? 'Browser notifications: enabled (VAPID keys present)'
    : 'Browser notifications: disabled — run `npm run -w @mandoub/server webpush:generate` and set VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY');
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await instance.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
