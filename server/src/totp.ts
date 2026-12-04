import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Store } from './db.js';

/**
 * Time-based one-time passwords (RFC 6238) for the manager account.
 *
 * The manager can see every engineer's trail, delete accounts and read every collection. A
 * password alone protects all of that, and a password is the one thing that leaks from a shared
 * laptop, a screenshot or an old database. A six-digit code from any authenticator app costs the
 * owner ten seconds a day.
 *
 * No dependency: the whole algorithm is an HMAC over a counter, and adding a package for it would
 * be a supply-chain risk in exchange for forty lines.
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

/** Tolerant of what people paste: spaces, dashes, lowercase, and the `=` padding some apps add. */
export function base32Decode(secret: string): Buffer {
  const clean = String(secret).toUpperCase().replace(/[\s\-=]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) throw new Error('المفتاح السري مش base32 صحيح.');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** The six digits an authenticator app shows for this moment. */
export function totpCode(secret: string, at: number = Date.now(), stepSeconds = 30, digits = 6): string {
  const counter = Math.floor(at / 1000 / stepSeconds);
  const buffer = Buffer.alloc(8);
  buffer.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buffer.writeUInt32BE(counter % 2 ** 32, 4);
  const digest = createHmac('sha1', base32Decode(secret)).update(buffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/**
 * Accepts the current code and its two neighbours: phones drift, and a person who types the code
 * as it changes should not be told he is wrong. The window is deliberately one step, not ten.
 */
export function verifyTotp(secret: string, code: string, at: number = Date.now(), stepSeconds = 30): boolean {
  const given = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(given)) return false;
  for (const offset of [-1, 0, 1]) {
    const expected = totpCode(secret, at + offset * stepSeconds * 1000, stepSeconds);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(given))) return true;
  }
  return false;
}

/** A fresh 160-bit secret, the size the RFC recommends. */
/**
 * Which time-step a code belongs to, or null when it is not valid at `at`.
 *
 * Split out from `verifyTotp` so a caller can record the step it consumed. The step — not the code
 * — is the replay key: all three accepted windows collapse to one integer, and the check survives a
 * code being different digits for the same step.
 */
export function matchingTotpStep(secret: string, code: string, at: number = Date.now(), stepSeconds = 30): number | null {
  const given = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  for (const offset of [-1, 0, 1]) {
    const expected = totpCode(secret, at + offset * stepSeconds * 1000, stepSeconds);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(given))) {
      return Math.floor((at + offset * stepSeconds * 1000) / (stepSeconds * 1000));
    }
  }
  return null;
}

/**
 * Check a code and burn its time-step, in one transaction.
 *
 * Verifying and then recording separately is the whole bug: two requests carrying the same code
 * both verify, and both succeed. The `UPDATE … WHERE totp_last_step < ?` is the compare-and-swap —
 * `changes === 0` means another request already spent this step, whatever the order the two
 * arrived in.
 *
 * `afterSuccess` runs inside the same transaction, so a caller that creates a session cannot have a
 * session from a use of the code that lost the race.
 *
 * Returns 'ok', or the reason the code was refused: 'invalid' (wrong digits) or 'replayed' (this
 * step was already spent). The caller reports them differently, because «that code was already
 * used» is actionable and «wrong code» is not.
 */
export function consumeTotpCode(store: Store, userId: string, secret: string, code: string, options: {
  at?: number; stepSeconds?: number; afterSuccess?: () => void;
} = {}): 'ok' | 'invalid' | 'replayed' {
  const at = options.at ?? Date.now();
  const stepSeconds = options.stepSeconds ?? 30;
  const step = matchingTotpStep(secret, code, at, stepSeconds);
  if (step === null) return 'invalid';
  /*
   * The mark is the step of the **code**, and the guard is `>=`, not `>`.
   *
   * Two failure modes pulled in opposite directions and both are real:
   *
   * - Receiving an old window (the step before) and storing it as «now» refuses the person's
   *   current code afterwards, because the current step is not above the mark. A lockout dressed up
   *   as replay protection.
   * - Accepting a *later* window and storing only it leaves the earlier codes of that same ±1
   *   spread still spendable.
   *
   * `>=` closes both. A code at or below the highest step ever accepted is refused — so the same
   * code cannot be used twice, and an older window cannot slip in after a newer one — while a newer
   * step is always accepted, so nobody is locked out of the code their phone shows next. The cost
   * is that a person who signs in twice within one thirty-second window must wait for the next one,
   * which is the correct behaviour for a one-time password.
   *
   * The comparison is one atomic statement: SQLite serialises the write, so exactly one of two
   * racing requests carrying the same code sees a row change.
   */
  let outcome: 'ok' | 'replayed' = 'replayed';
  store.transaction(() => {
    const result = store.run('UPDATE users SET totp_last_step=? WHERE id=? AND totp_last_step<?', step, userId, step);
    if (Number(result.changes) === 0) return;
    options.afterSuccess?.();
    outcome = 'ok';
  });
  return outcome;
}

export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function otpauthUrl(secret: string, account: string, issuer = 'الهلب جروب'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
