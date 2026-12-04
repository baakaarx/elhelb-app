import type { Store } from './db.js';

/**
 * The most a customer may be credited above what he owes.
 *
 * A receipt is not an abstract transfer: it settles a debt, or it is a deposit for an order that is
 * about to be placed. A «٥٠٠٠» typed on a «٥٠» order becomes a credit that never existed, and nobody
 * notices until the statement. So the ceiling is what he owes plus an allowance for that deposit. An
 * order the field sends adds nothing to it, because orders are stored unpriced here — the price lives
 * with the accountant.
 *
 * The allowance is an environment value because offices differ: a shop that asks for a large deposit
 * before every order needs a bigger one than a contractor paid monthly. What it cannot be is
 * unlimited — that is the defect this replaced.
 */
export const DEFAULT_ADVANCE_ALLOWANCE_PIASTERS = 1_000_000;

export function advanceAllowancePiasters(override?: number): number {
  // An explicit figure wins, so a caller that already resolved configuration does not have to read
  // the environment a second time — and a test can state one without changing global state.
  if (override !== undefined) return override;
  // Validated at startup by `readConfig`, which refuses to start on a malformed value; the read
  // stays here rather than being snapshotted so a running server picks up a changed setting the
  // way the tests and the deployment guide assume. The fallback below is for a reader that never
  // went through the config at all (a script, a test), not a second opinion about validity.
  const text = (process.env.ADVANCE_ALLOWANCE_PIASTERS ?? '').trim();
  if (!/^\d+$/.test(text)) return DEFAULT_ADVANCE_ALLOWANCE_PIASTERS;
  const raw = Number(text);
  return Number.isSafeInteger(raw) ? raw : DEFAULT_ADVANCE_ALLOWANCE_PIASTERS;
}

/**
 * What the customer owes: debts and unpaid invoices, less receipts and corrections.
 *
 * Lifted verbatim from the sales router rather than rewritten — two definitions of «what he owes»
 * would disagree, and the whole point of this module is that both callers share one rule.
 */
export function customerBalancePiasters(store: Store, customerId: string): number {
  return Number(store.get(`SELECT
    COALESCE((SELECT SUM(amount_piasters) FROM office_debts_v1 WHERE customer_id=?),0)
    + COALESCE((SELECT SUM(total_piasters-paid_piasters) FROM office_sales_v1 WHERE customer_id=?),0)
    - COALESCE((SELECT SUM(amount_piasters) FROM office_receipts_v1 WHERE customer_id=?),0)
    - COALESCE((SELECT SUM(cl.amount_piasters) FROM office_correction_lines_v1 cl JOIN office_corrections_v1 x ON x.id=cl.correction_id JOIN office_sales_v1 s ON s.id=x.sale_id WHERE s.customer_id=?),0)
    + COALESCE((SELECT SUM(x.cash_piasters) FROM office_sales_v1 s JOIN office_corrections_v1 x ON x.sale_id=s.id WHERE s.customer_id=?),0)
    + COALESCE((SELECT SUM(x.cash_piasters) FROM office_receipts_v1 r JOIN office_corrections_v1 x ON x.receipt_id=r.id WHERE r.customer_id=?),0)
    + COALESCE((SELECT SUM(amount_piasters) FROM office_debt_corrections_v1 WHERE customer_id=?),0) AS amount`,
    customerId, customerId, customerId, customerId, customerId, customerId, customerId)?.amount || 0);
}

/**
 * `ok` — inside the ceiling, nothing to ask.
 * `needsConfirmation` — over it, but this is a threshold and not a wall: the money may already be in
 *   the engineer's pocket, and refusing it outright leaves it unrecorded. The caller reports the
 *   figures and asks the operator to send the same request again with `confirmExcess: true`.
 */
export type PaymentCheck =
  | { ok: true }
  | { ok: false; needsConfirmation: true; ceilingPiasters: number; ceilingPounds: number };

/**
 * Whether `amountPiasters` may be credited to this customer right now.
 *
 * Shared by the office's receipt route and the field-collection approval: the same customer, the same
 * money, so the same rule. They had separate arithmetic and only one of them had a ceiling at all,
 * which meant the field could turn a zero-debt customer into a credit balance that the office route
 * would have refused.
 */
export function assertPaymentAllowed(store: Store, customerId: string, amountPiasters: number, isAdvance: boolean, confirmExcess = false): PaymentCheck {
  // Only a deposit needs headroom. An ordinary receipt settles an invoice that already exists, and
  // capping it would refuse the payment that clears the debt.
  if (!isAdvance) return { ok: true };
  // The operator has seen the figures and chosen to accept them. The caller writes the amount and the
  // ceiling to the audit log, so the decision is attributable rather than invisible.
  if (confirmExcess) return { ok: true };
  // The balance keeps its sign. `Math.max(0, …)` threw away credit the customer already holds, so a
  // deposit of ٨٠٠٠ made the next ١٠٠٠٠ pass with no question at all — ١٨٠٠٠ of the customer's money
  // recorded as if nobody looked. A credit balance is room already spent, not room to spend again:
  // the ceiling is what he owes (a debt adds headroom, a credit subtracts it) plus the allowance, and
  // when the credit alone exceeds the allowance every further deposit asks for a confirmation — the
  // right answer, because that is money the office is holding.
  const owed = customerBalancePiasters(store, customerId);
  /**
   * There is no term here for orders the office has not billed yet, and that is deliberate.
   *
   * There used to be one, reading `orders.total`. That column is written only by pricing an order, and
   * the pricing route returns 410 `ORDER_PRICING_DISABLED`: the price lives with the accountant and
   * reaches this system as an invoice. So an order the field sends contributes nothing to the ceiling
   * — and could not be computed from `order_lines` either, which are stored unpriced (`price` is null
   * on every line this system writes). Keeping the term meant the ceiling claimed headroom that no
   * data could produce.
   *
   * It was dropped with the office's decision that this is a clean system: customers are entered with
   * a zero balance, and no previous work is migrated into it. An order priced under the old route
   * therefore cannot exist for a customer of this system, and keeping the term only to serve rows that
   * will never be written is a promise the code cannot keep.
   *
   * If pricing ever returns inside the system, compute the headroom from the order's own lines — with
   * their prices — rather than resurrecting a read of a column nothing writes.
   */
  const ceiling = advanceAllowancePiasters() + owed;
  if (amountPiasters > ceiling) {
    // A negative ceiling is the honest arithmetic — the customer holds more credit than the allowance
    // — but «the amount is larger than −٤٥٬٠٠٠» is a sentence no operator can act on. Zero is the floor
    // the refusal names: no further deposit fits, and every one needs a decision.
    return { ok: false, needsConfirmation: true, ceilingPiasters: ceiling, ceilingPounds: Math.max(0, ceiling) / 100 };
  }
  return { ok: true };
}
