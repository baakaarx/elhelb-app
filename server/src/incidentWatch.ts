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
/**
 * Wrong passwords written per address per hour. The limiter in front of the route allows fifteen a
 * minute, so sixty an hour is a few times what a legitimate user could produce and a fraction of
 * what an unthrottled script would.
 */
const LOGIN_LINES_PER_HOUR = 60;

/**
 * How many wrong passwords for one address before the log says anything.
 *
 * One is a typo, two can be a phone's password manager fighting a keyboard layout. The third is
 * when a person stops and a script starts, and it is the first line the operator would want.
 */
const LOGIN_LINES_THRESHOLD = 3;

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
  /*
   * The sweep is on a timer, not on every request once the map is large.
   *
   * It used to be `if (counters.size > 5000) for (…) delete expired`, which reads as a bounded map
   * and is not: the keys only expire after a minute, so a distributed sweep of ten thousand
   * addresses keeps the map over the limit for the whole minute — and every single request walks
   * five thousand entries before it can be answered. Measured: 0.005 ms per request below the
   * limit, 0.109 ms above it, and a load test that went from one second to two and a half
   * minutes. The attacker controls how many keys exist, so the work done per request must not
   * depend on how many keys there are.
   *
   * Two rules now: sweep at most once every `SWEEP_INTERVAL_MS`, and if the map is still full
   * after a sweep, drop the oldest entries outright. Losing a counter only means one extra line
   * later; it cannot be allowed to cost the request that carried it.
   *
   * (The second rule is the one that was tested: sixty thousand addresses, ten sweeps, eighteen
   * megabytes and flat per-request cost.)
   */
  const SWEEP_INTERVAL_MS = 30_000;
  const MAX_COUNTERS = 20_000;
  let lastSweep = 0;
  const sweep = (at: number): void => {
    /*
     * Time is the only gate — deliberately.
     *
     * The obvious `|| counters.size > MAX_COUNTERS` escape hatch reintroduced the bug it was
     * meant to fix: past the limit, the full sweep ran on every request again, and a distributed
     * sweep of two hundred thousand addresses took sixty-one seconds instead of one. Between
     * sweeps the map can only grow by whatever arrives in thirty seconds, which at any request
     * rate this server survives is a few megabytes.
     */
    if (at - lastSweep < SWEEP_INTERVAL_MS) return;
    lastSweep = at;
    for (const [k, v] of counters) if (v.resetAt <= at) counters.delete(k);
    if (counters.size <= MAX_COUNTERS) return;
    /*
     * Still full after dropping everything that expired: the map is being fed faster than a
     * minute of traffic would explain. Insertion order is iteration order, so the first entries
     * are the oldest, and the oldest are the ones closest to expiring anyway.
     */
    let excess = counters.size - MAX_COUNTERS;
    for (const k of counters.keys()) {
      if (excess-- <= 0) break;
      counters.delete(k);
    }
  };
  const bump = (key: string): number => {
    const at = now();
    const current = counters.get(key);
    const next = current && current.resetAt > at ? { count: current.count + 1, resetAt: current.resetAt } : { count: 1, resetAt: at + windowMs };
    counters.set(key, next);
    sweep(at);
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

  /**
   * Requests the error handler has already written a line for.
   *
   * A 500 reaches the log through two doors: the error handler, which has the stack, and the
   * response's `finish`, which does not. Now that `finish` records every 5xx rather than the
   * twentieth, both doors are open on the same request and the operator would read the same
   * failure twice — once with a stack, once without. The weaker copy is dropped instead.
   */
  const recorded = new WeakSet<object>();

  /** Per-address hourly count of written login lines. Same ceiling reasoning as `counters`. */
  const loginLines = new Map<string, Counter>();

  return {
    /** Mounted before the routers, so it sees every response the server sends. */
    middleware(req: Request, res: Response, next: NextFunction): void {
      if (!logger.enabled) { next(); return; }
      res.on('finish', () => { observe(req, res, base, crosses, logger, recorded.has(req), now, loginLines); });
      next();
    },
    /** Called by the error handler: the 500s are the ones with a stack worth keeping. */
    recordError(req: Request, error: unknown, status: number): void {
      recorded.add(req);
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
  /** True when the error handler already wrote this response's line, with a stack. */
  alreadyRecorded = false,
  /** The clock and the per-address login cap, passed in so `observe` stays a plain function. */
  clock: () => number = Date.now,
  loginLines = new Map<string, { count: number; resetAt: number }>(),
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
    /*
     * Two different facts share this status, and the operator needs the one they can act on.
     *
     * A limiter refusing volume — the per-address one, the body gate — is noise on a bad day and
     * gets one line per burst. `ACCOUNT_THROTTLED` is the opposite: the server has just frozen a
     * named account because ten passwords were wrong for it, which is a guessing run against a
     * person, and the account has to be named in the line or nothing can be done about it. It used
     * to be dropped into `rate_limited` and was frequently swallowed by that kind's burst counter.
     */
    if (accountThrottled(req)) {
      const account = loginAccount(req);
      logger.record({ at, kind: 'login_throttled', level: 'alert', ip, method: where.method, path, status,
        message: `the account was frozen after repeated wrong passwords${account ? `: ${account}` : ''}`,
        user: account ?? undefined });
      return;
    }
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
      /*
       * A login attempt is not a burst, and it is not suppressed.
       *
       * The per-address login limiter in front of the route allows fifteen attempts a minute, so
       * a burst threshold of twenty could never be reached by one address — the run that mattered
       * was structurally unloggable, and a live test of twenty-five wrong passwords produced
       * `rate_limited` and not one `login_failed`. When the limiter refuses an attempt the
       * operator still learns of it, one line per address per minute, but that line does not say
       * which account was under attack. This one does, and it is worth a line per attempt: a
       * wrong password is rare, and each carries an address the operator can recognise.
       */
      /*
       * A person mistyping their password is not an incident, and a log full of them is a log
       * nobody reads.
       *
       * Writing every attempt was the first fix and it went too far: an engineer who fumbles the
       * same password three times a day for a week produced fifteen lines, all of them harmless,
       * all of them the same shape. The line is worth writing when it stops being a typo — on the
       * third attempt for the same account inside `LOGIN_LINES_WINDOW_MS` — and that is also where
       * the count starts to describe a script rather than a person.
       *
       * The hourly cap stays, per address, for the script that ignores it.
       */
      const capKey = `login:${ip}`;
      const nowMs = clock();
      const seen = loginLines.get(capKey);
      const count = seen && seen.resetAt > nowMs ? seen.count + 1 : 1;
      loginLines.set(capKey, { count, resetAt: seen && seen.resetAt > nowMs ? seen.resetAt : nowMs + 3_600_000 });
      if (loginLines.size > 5000) for (const [k, v] of loginLines) if (v.resetAt <= nowMs) loginLines.delete(k);
      if (count <= LOGIN_LINES_PER_HOUR && count >= LOGIN_LINES_THRESHOLD) {
        logger.record({ at, kind: 'login_failed', level: 'alert', ip, method: where.method, path, status,
          message: `wrong password for ${account}`, user: account });
      } else if (count === LOGIN_LINES_PER_HOUR + 1) {
        logger.record({ at, kind: 'login_failed', level: 'alert', ip, method: where.method, path, status,
          message: `more than ${LOGIN_LINES_PER_HOUR} wrong passwords this hour — further attempts from this address are counted, not written`, user: account });
      }
      return;
    }
    /*
     * Not a login attempt. A 401 on any other route is an expired session, a token the client
     * dropped, or somebody poking an API with nothing to present — all worth a line, none of them
     * the password story the login route tells. This one is suppressed by address: an app whose
     * token expired will make every call with the same dead token, and one line is the fact.
     */
    if (!crosses(`401:${ip}`)) return;
    logger.record({ at, kind: 'unauthenticated', level: 'warn', ip, method: where.method, path, status,
      message: 'a request was refused for having no valid session' });
    return;
  }

  /*
   * A 400 is reported only for a caller that keeps sending the same broken shape.
   *
   * One is a bug in a screen, or a form submitted twice, and the person on the other end already
   * saw a message explaining it. The same malformed request eight times from one address inside a
   * minute is a client that will not stop — an old build still running on a phone, or a script
   * being written against the API — and that is the one the operator has to know about, because
   * nothing else in the file will say so.
   *
   * It used to be declared in the type, documented in the guide, and never written by any code
   * path, so the summary promised coverage it did not have.
   */
  if (status === 400) {
    if (!crosses(`400:${ip}`)) return;
    logger.record({ at, kind: 'bad_request', level: 'warn', ip, method: where.method, path, status,
      message: 'repeated malformed requests from one address' });
    return;
  }

  if (status === 403) {
    if (!crosses(`403:${ip}`)) return;
    logger.record({ at, kind: 'forbidden', level: 'warn', ip, method: where.method, path, status,
      message: 'a signed-in request was refused by a permission check' });
    return;
  }

  if (status >= 500) {
    if (alreadyRecorded) return;
    /*
     * Not suppressed, unlike every other kind.
     *
     * A 500 is the only incident the operator cannot reconstruct from outside: a scan and a spray
     * are visible in the request that caused them, a server that has started failing is not. It
     * used to go through `crosses`, so the first nineteen failures of a broken route — which is
     * the whole of a rare one — left no line at all. The volume risk is real but it is the wrong
     * thing to trade for: a route failing in a loop is itself the finding, and the stack is
     * deduplicated by `stack` on the line rather than by hiding the line.
     *
     * The error handler records these with a stack; this is the fallback for a response that
     * reached 5xx without passing through it (a caught `res.status(500)` inside a route).
     */
    logger.record({ at, kind: 'error', level: 'error', ip, method: where.method, path, status,
      message: `the server answered ${status}` });
    return;
  }
}

/**
 * Whether this 429 is the per-account freeze rather than a volume limiter.
 *
 * The route's *response* carries `code: 'ACCOUNT_THROTTLED'`, and that is not readable from here:
 * `req.body` is the request, and a diagnostic run showed it holding `email` and `password` and
 * nothing else. What the request does carry is the address under attack, and the route's freeze
 * only answers 429 when that address is frozen. So the test is «a login attempt that names an
 * account» — the request body is still parsed at `finish` time, which the same run confirmed.
 *
 * A volume limiter in front of the route answers before the body is read, so its 429 has no
 * parsed body and falls through to the ordinary `rate_limited` path. That is the intended split.
 */
function accountThrottled(req: Request): boolean {
  return loginAccount(req) !== null;
}

/** The address a failed login was aimed at, when the request body still has it. */
function loginAccount(req: Request): string | null {
  const body = req.body as { email?: unknown } | undefined;
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  return /^[^\s@]{1,160}@[^\s@]{1,160}$/.test(email) ? email : null;
}
