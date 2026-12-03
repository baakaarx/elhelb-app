import type { Store } from './db.js';

/**
 * The most a customer may be credited above what he owes.
 *
 * A receipt is not an abstract transfer: it settles a debt, or it is a deposit for an order that is
 * about to be placed. A «٥٠٠٠» typed on a «٥٠» order becomes a credit that never existed, and nobody
 * notices until the statement. So the ceiling is what he owes, plus an allowance for that deposit —
 * and, for orders priced before the pricing route was shut down, whatever those orders came to. An
 * order placed today adds nothing to it; see the comment on `unbilledPounds`.
 *
 * The allowance is an environment value because offices differ: a shop that asks for a large deposit
 * before every order needs a bigger one than a contractor paid monthly. What it cannot be is
 * unlimited — that is the defect this replaced.
 */
export function advanceAllowancePiasters(override?: number): number {
  // An explicit figure wins, so a caller that already resolved configuration does not have to read
  // the environment a second time — and a test can state one without changing global state.
  if (override !== undefined) return override;
  const text = (process.env.ADVANCE_ALLOWANCE_PIASTERS ?? '').trim();
  // An unset or blank variable must fall back to the documented default — `Number('')` is 0, and 0 is
  // itself a valid allowance, so treating the absence as a number silently refused every deposit.
  if (!/^\d+$/.test(text)) return 1_000_000;
  const raw = Number(text);
  return Number.isSafeInteger(raw) ? raw : 1_000_000;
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
  // recorded as if nobody looked. A credit balance is room already spent, not room to spend again: the
  // ceiling is what is owed (a debt adds headroom, a credit subtracts it) plus the unbilled orders plus
  // the allowance. When the credit alone exceeds the allowance, every further deposit asks for a
  // confirmation — which is the right answer, because that is money the office is holding.
  const owed = customerBalancePiasters(store, customerId);
  /**
   * Orders the office has not billed yet.
   *
   * Read this for what it is today: **an order placed now adds nothing.** `orders.total` is written
   * only by pricing an order, and the pricing route returns 410 `ORDER_PRICING_DISABLED` — the price
   * lives with the accountant and reaches the system as an invoice, not as a priced order. So this
   * term is zero for every order created since, and the sentence «what he owes plus his unbilled
   * orders plus the allowance» describes the ceiling only in part.
   *
   * It is **not** dead code: orders priced before the route was shut down keep their `total`, and
   * dropping the term would narrow the ceiling for those customers overnight — a behaviour change
   * nobody asked for. Verified against a stored total of ٥٠٠٠: the ceiling on a zero-debt customer
   * becomes ١٥٬٠٠٠ and a ١٤٬٠٠٠ deposit passes, where without this term it would be refused.
   *
   * If pricing ever returns inside the system, this term starts counting again on its own. If the
   * answer is that it never returns, the honest ceiling is `owed + allowance` with this block removed
   * — but that is a decision for the office, not a refactor.
   */
  const unbilledPounds = Number(store.get(`SELECT COALESCE(SUM(o.total),0) AS total FROM orders o
    WHERE o.customer_id=? AND o.status IN ('sent','priced')
      AND NOT EXISTS(SELECT 1 FROM office_sales_v1 s WHERE s.order_id=o.id)`, customerId)?.total || 0);
  const ceiling = Math.round(unbilledPounds * 100) + advanceAllowancePiasters() + owed;
  if (amountPiasters > ceiling) return { ok: false, needsConfirmation: true, ceilingPiasters: ceiling, ceilingPounds: ceiling / 100 };
  return { ok: true };
}
