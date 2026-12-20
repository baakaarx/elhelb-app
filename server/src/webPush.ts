/**
 * Browser push (the Web Push protocol) for the office dashboard.
 *
 * The phone already reaches the manager through Expo; the browser needs its own channel because
 * a closed tab cannot receive an Expo token's message. This module is deliberately shaped like
 * `push.ts`: it never throws into a request, it reports endpoints the service says are gone so
 * the caller can delete them (an uninstalled browser is the normal case, and a stale row would
 * be retried for ever), and the network call sits behind a seam the tests replace.
 *
 * Without a VAPID key pair nothing is configured: every send is a no-op and the dashboard's
 * subscribe button stays hidden. That is the default for an installation that never set the two
 * environment variables — notifications for the phone do not depend on them.
 */
import webpush from 'web-push';

export interface WebSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface WebPushMessage {
  title: string;
  body: string;
  /** What the service worker attaches to the notification; must be JSON-serialisable. */
  data?: Record<string, unknown>;
}

export interface WebPushResult {
  delivered: number;
  /** Endpoints the service reports as gone; the caller should delete them. */
  invalid: string[];
  failed: number;
}

let configured = false;

/**
 * Both keys or neither. A half pair (public without private, or the wrong shape) leaves the
 * feature off rather than half-working at send time.
 */
export function configureWebPush(publicKey: string, privateKey: string, subject: string): boolean {
  if (!publicKey || !privateKey) { configured = false; return false; }
  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    configured = true;
  } catch (error) {
    configured = false;
    console.warn('[web-push] VAPID details were rejected; browser push stays off:', error);
  }
  return configured;
}

export function webPushConfigured(): boolean { return configured; }

/**
 * A seam for the tests, like `setPushTransport` in push.ts. It replaces the network call, not
 * the status mapping — 404/410 → invalid is what the tests exercise through it.
 */
type Sender = (subscription: WebSubscription, payload: string) => Promise<{ statusCode: number }>;
let sender: Sender | null = null;
export function setWebPushSender(next: Sender | null) { sender = next; }

async function deliver(subscription: WebSubscription, payload: string): Promise<{ statusCode: number }> {
  if (sender) return sender(subscription, payload);
  const response = await webpush.sendNotification(
    { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
    payload,
    { timeout: 8000, TTL: 60 * 60 },
  );
  return { statusCode: response.statusCode };
}

/** Fire one message at a list of subscriptions. Never rejects. */
export async function sendWebPush(subscriptions: WebSubscription[], message: WebPushMessage): Promise<WebPushResult> {
  const result: WebPushResult = { delivered: 0, invalid: [], failed: 0 };
  if (!configured || !subscriptions.length) return result;
  // The contract above is «never rejects», and JSON.stringify is the one line here that can
  // still throw on a caller's malformed data — so it gets the same treatment as the network.
  let payload: string;
  try { payload = JSON.stringify(message); }
  catch { console.warn('[web-push] message could not be serialised; nothing was sent'); return result; }
  for (const subscription of subscriptions) {
    try {
      const response = await deliver(subscription, payload);
      if (response.statusCode >= 200 && response.statusCode < 300) result.delivered += 1;
      else if (response.statusCode === 404 || response.statusCode === 410) result.invalid.push(subscription.endpoint);
      else result.failed += 1;
    } catch (error) {
      // web-push raises WebPushError carrying the status; anything else is a transport failure.
      const status = (error as { statusCode?: number })?.statusCode;
      if (status === 404 || status === 410) result.invalid.push(subscription.endpoint);
      else result.failed += 1;
    }
  }
  return result;
}
