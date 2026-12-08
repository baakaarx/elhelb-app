import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The incident log: one JSON line per thing that went wrong or looked like an attempt.
 *
 * `journald` already holds stdout, and it is not enough for this. journald rotates itself by size
 * and age — a fortnight to a month on a 50 GB box — so the failure that explains a bad week has
 * usually been evicted by the time anybody reads it. The audit table holds *actions* and is tiny
 * on purpose; a failed password, a 403 and a 404 sweep are not actions, and writing them there
 * would put attacker-controlled volume into a table nothing prunes.
 *
 * So: a file, on the persistent disk, rotated by hand. It is written synchronously because an
 * incident is rare — a few lines a minute at worst — and a line that is buffered when the process
 * dies is a line that never existed.
 *
 * What is deliberately absent: request bodies, passwords, tokens, cookies. A log that is safe to
 * read is a log that can be copied and handed over.
 */

export type IncidentKind =
  | 'error' | 'login_failed' | 'unauthenticated' | 'login_throttled'
  | 'forbidden' | 'not_found' | 'rate_limited' | 'bad_request';

export type Incident = {
  /** ISO 8601, UTC. The file is read by a person and by a summariser; both want it unambiguous. */
  at: string;
  kind: IncidentKind;
  /** `warn` for a refused request, `error` for a server fault, `alert` for a burst. */
  level: 'warn' | 'error' | 'alert';
  ip?: string;
  user?: string;
  method?: string;
  path?: string;
  status?: number;
  message: string;
  /** Only on `error`. The frame is what makes a bug fixable; the rest of the trace rarely is. */
  stack?: string;
};

export type IncidentLoggerOptions = {
  /** Absolute path of the file. Defaults beside the database, under `logs/`. */
  file: string;
  /** Rotate when the live file passes this size. */
  maxBytes?: number;
  /** How many rotated files to keep. The cap on disk is `maxBytes × (keep + 1)`. */
  keep?: number;
  /** Silence entirely (tests, and a deployment that asked for it). */
  enabled?: boolean;
};

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_KEEP = 10;
/**
 * A stack is the useful half of a trace and this much of it is already long. The first frames are
 * the ones that point at the code; the tail is node internals repeated on every error.
 */
const STACK_LIMIT = 4000;

export class IncidentLogger {
  readonly file: string;
  readonly enabled: boolean;
  private readonly maxBytes: number;
  private readonly keep: number;
  private failed = false;

  constructor(options: IncidentLoggerOptions) {
    this.file = options.file;
    this.enabled = options.enabled !== false;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.keep = options.keep ?? DEFAULT_KEEP;
    if (!this.enabled) return;
    /*
     * `mode: 0o750` on the directory as well as the file.
     *
     * The file is created 0640, but `mkdirSync` without a mode takes the process umask — 0755 on
     * a default Ubuntu — which leaves the directory listable by every account on the box. The
     * contents stay unreadable, and the filenames still say «there is an incident log here» to a
     * user who has no business knowing. Both are closed by making the directory 0750, and the
     * service account's group is what keeps it readable to the operator.
     */
    try { mkdirSync(dirname(this.file), { recursive: true, mode: 0o750 }); } catch { this.failed = true; }
  }

  record(incident: Incident): void {
    if (!this.enabled) return;
    /*
     * Writing to the log must never be the reason a request fails.
     *
     * A full disk, a directory that was removed under a running process, a permission changed by
     * hand — every one of them would otherwise turn a `console.error` into a thrown exception
     * inside the error handler. It is reported once to stderr and then the logger goes quiet: a
     * server that is shouting the same sentence on every request is worse than one that says it
     * once.
     */
    /*
     * Rotation and the write are separate attempts on purpose.
     *
     * They shared one `try`, which meant a rotation that could not rename — a file held open by
     * an editor, a directory that had become read-only — silently skipped the write as well. The
     * incident that pushed the file over its limit was exactly the one lost. Rotation failing is
     * not a reason to stop recording: the file grows past its cap, and that is the lesser fault.
     */
    try { this.rotateIfNeeded(); }
    catch { /* the file grows past its cap; recording continues */ }
    try {
      appendFileSync(this.file, JSON.stringify(incident) + '\n', { mode: 0o640 });
    } catch (error) {
      if (!this.failed) {
        this.failed = true;
        console.error(`[incidents] cannot write ${this.file}: ${(error as Error).message}`);
      }
    }
  }

  /** Records a server fault from a thrown value, keeping the frames. */
  error(error: unknown, context: Partial<Incident> = {}): void {
    const err = error instanceof Error ? error : new Error(String(error));
    this.record({
      at: new Date().toISOString(),
      kind: 'error',
      level: 'error',
      message: err.message || err.name || 'unknown error',
      stack: err.stack ? err.stack.slice(0, STACK_LIMIT) : undefined,
      ...context,
    });
  }

  private rotateIfNeeded(): void {
    if (!existsSync(this.file)) return;
    if (statSync(this.file).size < this.maxBytes) return;
    /*
     * Shift `errors.log.1` → `.2` → … and drop the last. Done by hand rather than with a library:
     * the whole operation is five renames, it runs once every few weeks, and a dependency that
     * exists to do it is a dependency to keep patched.
     */
    for (let index = this.keep - 1; index >= 1; index--) {
      const from = `${this.file}.${index}`;
      if (existsSync(from)) renameSync(from, `${this.file}.${index + 1}`);
    }
    renameSync(this.file, `${this.file}.1`);
  }

  /** What is on disk right now, newest first — shown by the summary script. */
  files(): Array<{ path: string; bytes: number }> {
    const found: Array<{ path: string; bytes: number }> = [];
    if (existsSync(this.file)) found.push({ path: this.file, bytes: statSync(this.file).size });
    try {
      for (const name of readdirSync(dirname(this.file)).sort()) {
        if (!name.startsWith(`${this.file.split('/').pop()}.`)) continue;
        const path = join(dirname(this.file), name);
        if (existsSync(path)) found.push({ path, bytes: statSync(path).size });
      }
    } catch { /* the directory is gone; nothing to report */ }
    return found;
  }

  /** Removes one rotated file — used by the summary script's `--trim` option and by tests. */
  remove(path: string): void { if (existsSync(path)) unlinkSync(path); }
}
