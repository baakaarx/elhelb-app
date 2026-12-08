import type { Incident, IncidentLogger } from './incidents.js';
import type { Request, Response, NextFunction } from 'express';

/**
 * Watches requests and turns the suspicious ones into incidents.
 *
 * Three rules, each chosen to be loud enough to find an attacker and quiet enough to ignore:
 *
 *   - **A refused request is one line.** 401, 403, 404, 429 — the server said no, and why.
 *     Someone mistyping a password is one line; a script trying a thousand is a thousand lines,
 *     which is exactly the pattern worth seeing.
 *   - **A 500 is one line with its stack.** It is the only kind the operator cannot fix from
 *     outside, so it keeps the frames.
 *   - **A burst is one line, not the burst.** Without this, a password-spraying run writes ten
 *     thousand lines and buries everything else in the file it wants read.
 *
 * What is never recorded: the request body, the password, the token, the cookie. A refused login
 * records the address it was attempted for — that is the attacker's input, and it is the one field
 * that makes the line useful — and nothing the attacker sent alongside it.
 */

export type WatchOptions = {
  /** Attempts on one account inside the window before the run is reported once as a burst. */
  burstThreshold?: number;
  /** How long a burst stays quiet after being reported. */
  burstWindowMs?: number;
  /** The clock, injected so a test does not have to wait a minute. */
  now?: () => number;
};

const DEFAULT_BURST_THRESHOLD = 20;
const DEFAULT_BURST_WINDOW_MS = 60_000;

export function createIncidentWatch(logger: IncidentLogger, options: WatchOptions = {}) {
  const threshold = options.burstThreshold ?? DEFAULT_BURST_THRESHOLD;
  const windowMs = options.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS;
  const now = options.now ?? Date.now;

  /*
   * `key → count` inside the current window, per counter. A Map, not the file: this is a
   * suppression decision made per request, and a file read per request would cost more than the
   * logging it guards. Losing the counters on restart is harmless — the first attempt after a
   * restart is one line, and the burst is re-detected within a minute.
   */
  type Counter = { count: number; resetAt: number };
  const counters = new Map<string, Counter>();
  const bump = (key: string): number => {
    const at = now();
    const current = counters.get(key);
    const next = current && current.resetAt > at ? { count: current.count + 1, resetAt: current.resetAt } : { count: 1, resetAt: at + windowMs };
    counters.set(key, next);
    if (counters.size > 5000) for (const [k, v] of counters) if (v.resetAt <= at) counters.delete(k);
    return next.count;
  };

  /** True on the request that crosses the threshold, false on the ones that follow. */
  const crosses = (key: string): boolean => bump(key) === threshold;

  const clientIp = (req: Request): string => {
    // `req.ip` reads the proxy headers only because `trust proxy` is set; a header read directly
    // would let anyone claim an address and spray from a thousand imaginary ones.
    const raw = req.ip || req.socket?.remoteAddress || '';
    return raw.replace(/^::ffff:/, '').slice(0, 45);
  };

  const base = (req: Request): Pick<Incident, 'at' | 'ip' | 'method' | 'path' | 'user'> => ({
    at: new Date(now()).toISOString(),
    ip: clientIp(req),
    method: req.method,
    /*
     * `req.path`, not `req.url`: inside a mounted router the first is relative to the mount point
     * (`/admin20` for `/api/admin20`), which drops the one word that says which surface was hit.
     * `originalUrl` keeps the full path and, split at `?`, still drops the query string — that
     * part is attacker-controlled and often carries a token.
     */
    path: (req.originalUrl || req.url || req.path || '').split('?')[0].slice(0, 200),
    user: (req as Request & { user?: { id?: string } }).user?.id,
  });

  return {
    /** Mounted before the routers, so it sees every response the server sends. */
    middleware(req: Request, res: Response, next: NextFunction): void {
      if (!logger.enabled) { next(); return; }
      res.on('finish', () => { observe(req, res, base, crosses, logger); });
      next();
    },
    /** Called by the error handler: the 500s are the ones with a stack worth keeping. */
    recordError(req: Request, error: unknown, status: number): void {
      logger.error(error, { ...base(req), status });
    },
  };
}

/**
 * The decision table. Kept as a function so a test drives it directly with a fake response rather
 * than starting a server and guessing which line came from which request.
 */
export function observe(
  req: Request,
  res: Response,
  base: (req: Request) => Pick<Incident, 'at' | 'ip' | 'method' | 'path' | 'user'>,
  crosses: (key: string) => boolean,
  logger: IncidentLogger,
): void {
  const status = res.statusCode;
  if (status < 400) return;

  const where = base(req);
  const at = where.at!;
  const ip = where.ip ?? '';
  const path = where.path ?? '';

  /*
   * A 404 is the loudest quiet signal there is: a normal client asks for a page that exists. A
   * sweep of `/wp-admin`, `/.env`, `/phpmyadmin` is somebody looking for a way in, and it is worth
   * one line per burst rather than per URL — the burst is the fact, not each path in it.
   */
  if (status === 404) {
    if (!crosses(`404:${ip}`)) return;
    logger.record({ at, kind: 'not_found', level: 'alert', ip, method: where.method, path, status,
      message: 'many unknown paths from one address in a minute — a scan' });
    return;
  }

  if (status === 429) {
    // Every limiter in the server lands here: the per-address one, the per-account login one, the
    // body gate. Reporting the first of a burst is the useful part; the rest is the same fact.
    if (!crosses(`429:${ip}`)) return;
    logger.record({ at, kind: 'rate_limited', level: 'alert', ip, method: where.method, path, status,
      message: 'requests refused by a rate limiter' });
    return;
  }

  if (status === 401) {
    /*
     * The login route answers 401 for a wrong password and for an address that does not exist,
     * and it deliberately answers them the same way so an attacker cannot enumerate accounts. The
     * log says which — it is read by the operator, not by the attacker.
     */
    const account = loginAccount(req);
    if (account) {
      if (!crosses(`401:${ip}:${account}`)) return;
      logger.record({ at, kind: 'login_failed', level: 'alert', ip, method: where.method, path, status,
        message: `repeated wrong passwords for ${account}`, user: account });
      return;
    }
    /*
     * Not a login attempt. A 401 on any other route is an expired session, a token the client
     * dropped, or somebody poking an API with nothing to present — all worth a line, none of them
     * the password story the login route tells.
     */
    if (!crosses(`401:${ip}`)) return;
    logger.record({ at, kind: 'unauthenticated', level: 'warn', ip, method: where.method, path, status,
      message: 'a request was refused for having no valid session' });
    return;
  }

  if (status === 403) {
    if (!crosses(`403:${ip}`)) return;
    logger.record({ at, kind: 'forbidden', level: 'warn', ip, method: where.method, path, status,
      message: 'a signed-in request was refused by a permission check' });
    return;
  }

  if (status >= 500) {
    // The error handler records these with a stack; this is the fallback for a response that
    // reached 5xx without passing through it.
    if (!crosses(`5xx:${ip}`)) return;
    logger.record({ at, kind: 'error', level: 'error', ip, method: where.method, path, status,
      message: `the server answered ${status}` });
    return;
  }
}

/** The address a failed login was aimed at, when the request body still has it. */
function loginAccount(req: Request): string | null {
  const body = req.body as { email?: unknown } | undefined;
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  return /^[^\s@]{1,160}@[^\s@]{1,160}$/.test(email) ? email : null;
}
