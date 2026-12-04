import { Router } from 'express';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Store } from './db.js';
import { assertPaymentAllowed } from './paymentCeiling.js';

/**
 * «الفلوس اللي المهندس قبضها في الميدان».
 *
 * The field collects cash and the office records it, so the two numbers drift: an engineer hands
 * over 2,000 and the office writes 200, and nothing on the screen can tell which is right. The
 * engineer now files a request — amount, customer, note, and a photo of the paper the customer
 * signed — and the office either confirms it or rejects it with a reason.
 *
 * Three rules this module keeps, because money is involved:
 *   - a pending request changes **nothing**: the customer's balance is untouched until the office
 *     confirms, so a wrong request cannot move a debt;
 *   - confirming writes one normal office receipt under the request's own id, so the balance moves
 *     exactly once and every existing statement, export and correction sees it as an ordinary
 *     payment — no parallel money path;
 *   - the engineer can only file for his own customer, and sees only his own requests.
 *
 * The image is bounded (a data URL, at most ~400 KB). The server has no object store and adding
 * one for a photo of a receipt would mean a second place where customer data lives; this keeps it
 * in the database that is already backed up, and it is never sent anywhere else.
 */

const MAX_IMAGE_CHARS = 560_000; // ~400 KB of JPEG/PNG after base64
const IMAGE = /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

const money = z.number().finite().positive().max(1_000_000_000);

const createBody = z.object({
  id: z.uuid(),
  // Not `z.uuid()`: the sales routes accept any non-empty text as a customer id, and a business that
  // has been running for years has ids that predate the uuid helper. A stricter parser here would
  // refuse a rep's collection against a perfectly valid old customer, for no reason the rep can fix.
  customerId: z.string().trim().min(1).max(64),
  amount: money,
  note: z.string().trim().max(500).default(''),
  /**
   * The photo is optional on purpose: a phone with a cracked camera should still be able to report
   * that a customer paid, and the office can always ask for the paper. A string that is not an
   * image data URL is refused rather than stored as a broken picture.
   */
  receiptImage: z.string().max(MAX_IMAGE_CHARS).refine(value => IMAGE.test(value), {
    message: 'صورة الإيصال لازم تكون صورة صحيحة (PNG أو JPEG أو WebP).',
  }).nullish(),
}).strict();

const decideBody = z.object({
  decision: z.enum(['approve', 'reject']), reason: z.string().trim().max(500).default(''),
  method: z.enum(['cash', 'transfer', 'cheque']).nullish(),
  /** «I saw the amount is above the ceiling and I accept it» — a second, deliberate send. */
  confirmExcess: z.boolean().optional(),
}).strict();

/** Integer piasters, the same scale every other money column uses. */
const cents = (amount: number) => Math.round(amount * 100);

export function createFieldCollectionsRouter(store: Store) {
  const router = Router();

  const row = (id: string) => store.get(`SELECT f.id,f.customer_id AS customerId,f.rep_id AS repId,f.rep_name AS repName,
    f.amount_piasters AS amount,f.note,f.status,f.receipt_image AS receiptImage,f.decided_by_name AS decidedByName,
    f.decision_reason AS reason,f.decided_at AS decidedAt,f.receipt_id AS receiptId,f.created_at AS createdAt,c.name AS customerName,
    f.receipt_image IS NOT NULL AS hasImage
    FROM field_collections_v1 f JOIN customers c ON c.id=f.customer_id WHERE f.id=?`, id);
  /** Everything the app shows: piasters out, pounds in, and the photo as a boolean (not the bytes). */
  const shape = (record: any) => record && {
    id: record.id, customerId: record.customerId, customerName: record.customerName,
    amount: Number(record.amount) / 100, note: record.note, status: record.status,
    // The engineer reads this on his own phone; it is empty on anything still pending.
    reason: record.reason ?? '', decidedByName: record.decidedByName, decidedAt: record.decidedAt, receiptId: record.receiptId,
    createdAt: record.createdAt,
    // The bytes are never in a list response; only whether there is a photo to open.
    hasImage: record.hasImage !== undefined ? Number(record.hasImage) === 1 : !!record.receiptImage,
  };
  const mine = (res: any) => String(res.locals.user.id);
  const isAdmin = (res: any) => res.locals.user.role === 'admin';

  /** File a request. Replaying the same id is the same request; reusing it differently is a conflict. */
  router.post('/', (req, res) => {
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'راجع بيانات التحصيل.', code: 'INVALID' }); return; }
    const data = parsed.data;
    if (cents(data.amount) <= 0) { res.status(400).json({ error: 'اكتب مبلغ التحصيل بالجنيه والقرش.' }); return; }
    if (!Number.isSafeInteger(cents(data.amount))) { res.status(400).json({ error: 'المبلغ كبير جدًا.' }); return; }
    const actor = res.locals.user;
    type Outcome = 'created' | 'replay' | 'conflict' | 'cancelled' | 'customer';
    let outcome = 'created' as Outcome;
    let id = data.id;
    try {
      store.transaction(() => {
        const previous = store.get('SELECT rep_id,amount_piasters,customer_id,receipt_image FROM field_collections_v1 WHERE id=?', data.id);
        if (previous) {
          // The same request replayed: same rep, same customer, same amount. The note and image may
          // differ only because the phone retried after the office already saw it — that is a replay.
          outcome = String(previous.rep_id) === actor.id && String(previous.customer_id) === data.customerId
            && Number(previous.amount_piasters) === cents(data.amount) ? 'replay' : 'conflict';
          return;
        }
        if (store.get('SELECT 1 FROM cancelled_field_collections_v1 WHERE id=?', data.id)) { outcome = 'cancelled'; return; }
        const customer = store.get('SELECT id,rep_id AS repId,active FROM customers WHERE id=?', data.customerId);
        if (!customer || Number(customer.active) !== 1) { outcome = 'customer'; return; }
        // The office decides who serves whom; an engineer cannot file against a colleague's customer.
        if (String(customer.repId) !== actor.id) { outcome = 'customer'; return; }
        store.run(`INSERT INTO field_collections_v1(id,customer_id,rep_id,rep_name,amount_piasters,note,receipt_image,created_at)
          VALUES(?,?,?,?,?,?,?,?)`, data.id, data.customerId, actor.id, actor.name, cents(data.amount), data.note, data.receiptImage ?? null, Date.now());
        store.audit(actor.id, 'collection.request', { collectionId: data.id, customerId: data.customerId, amountPiasters: cents(data.amount) });
      });
    } catch (error) { throw error; }
    if (outcome === 'conflict') { res.status(409).json({ error: 'رقم العملية مستخدم لبيانات مختلفة.', code: 'REQUEST_CONFLICT' }); return; }
    if (outcome === 'cancelled') { res.status(409).json({ error: 'طلب التحصيل ده اتوقف؛ اعمله من جديد.', code: 'REQUEST_CANCELLED' }); return; }
    if (outcome === 'customer') { res.status(403).json({ error: 'العميل مش من قائمتك أو مش نشِط؛ راجع المكتب.', code: 'CUSTOMER_NOT_YOURS' }); return; }
    res.status(outcome === 'replay' ? 200 : 201).json({ ok: true, duplicate: outcome === 'replay', requestId: id, collection: shape(row(id)) });
  });

  /** The engineer's own list — never anyone else's, whatever he asks for. */
  router.get('/mine', (req, res) => {
    const status = req.query.status === 'pending' || req.query.status === 'approved' || req.query.status === 'rejected' ? req.query.status : undefined;
    const rows = store.all(`SELECT f.id,f.customer_id AS customerId,f.rep_id AS repId,f.rep_name AS repName,f.amount_piasters AS amount,f.note,
      f.status,f.decision_reason AS reason,f.receipt_id AS receiptId,f.decided_by_name AS decidedByName,f.decided_at AS decidedAt,f.created_at AS createdAt,c.name AS customerName,
      f.receipt_image IS NOT NULL AS hasImage
      FROM field_collections_v1 f JOIN customers c ON c.id=f.customer_id WHERE f.rep_id=?${status ? ' AND f.status=?' : ''} ORDER BY f.created_at DESC,f.rowid DESC LIMIT 100`,
      ...(status ? [mine(res), status] : [mine(res)]));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ collections: rows.map(record => shape(record)) });
  });

  /** The office queue. Pending first: that is the work that is actually waiting. */
  router.get('/', (req, res) => {
    // Express matches routes in declaration order, so /mine is already handled above; this guard
    // is what keeps an engineer away from the whole office queue if the order ever changes.
    if (!isAdmin(res)) { res.status(403).json({ error: 'للمكتب فقط.' }); return; }
    const status = req.query.status === 'pending' || req.query.status === 'approved' || req.query.status === 'rejected' ? req.query.status : 'pending';
    const repId = typeof req.query.repId === 'string' ? req.query.repId : undefined;
    const rows = store.all(`SELECT f.id,f.customer_id AS customerId,f.rep_id AS repId,f.rep_name AS repName,f.amount_piasters AS amount,f.note,
      f.status,f.decision_reason AS reason,f.receipt_id AS receiptId,f.decided_by_name AS decidedByName,f.decided_at AS decidedAt,f.created_at AS createdAt,c.name AS customerName,
      f.receipt_image IS NOT NULL AS hasImage
      FROM field_collections_v1 f JOIN customers c ON c.id=f.customer_id
      WHERE f.status=?${repId ? ' AND f.rep_id=?' : ''} ORDER BY f.created_at,f.rowid LIMIT 200`, ...(repId ? [status, repId] : [status]));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ collections: rows.map(record => shape(record)) });
  });

  /** The photo is fetched only when the office opens one request. */
  router.get('/:id/image', (req, res) => {
    const record = store.get('SELECT rep_id AS repId,receipt_image AS image FROM field_collections_v1 WHERE id=?', String(req.params.id));
    if (!record) { res.status(404).json({ error: 'طلب التحصيل غير موجود.' }); return; }
    if (!isAdmin(res) && String(record.repId) !== mine(res)) { res.status(403).json({ error: 'الطلب ده مش بتاعك.' }); return; }
    if (!record.image) { res.status(404).json({ error: 'الطلب ده من غير صورة إيصال.' }); return; }
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ image: record.image });
  });

  /**
   * The office's decision. Approving writes an ordinary office receipt under the request's id, in
   * the same transaction that marks the request approved — so the money and the paperwork cannot
   * disagree, and the unique index on receipt_id makes a double approval impossible even if two
   * managers click at once.
   */
  router.patch('/:id', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'للمكتب فقط.' }); return; }
    const parsed = decideBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'راجع قرار التحصيل.' }); return; }
    const { decision, reason, method } = parsed.data;
    if (decision === 'reject' && reason.length < 3) { res.status(400).json({ error: 'اكتب سبب الرفض عشان المهندس يعرف.', code: 'REASON_REQUIRED' }); return; }
    const id = String(req.params.id), actor = res.locals.user;
    type State = 'ok' | 'missing' | 'decided' | 'conflict' | 'over_ceiling';
    let state = 'ok' as State;
    // Set only when the amount is refused: the officer needs the number to know what to ask for.
    let ceiling = 0;
    try {
      store.transaction(() => {
        const record = store.get('SELECT id,customer_id AS customerId,rep_id AS repId,amount_piasters AS amount,status,decided_by AS decidedBy FROM field_collections_v1 WHERE id=?', id);
        if (!record) { state = 'missing'; return; }
        if (String(record.status) !== 'pending') {
          // Repeating the same decision is not an error; a different one on a decided request is.
          state = String(record.decidedBy) === actor.id && String(record.status) === (decision === 'approve' ? 'approved' : 'rejected') ? 'ok' : 'decided';
          return;
        }
        // Two managers can click at the same instant. The UPDATE is the gate: only the caller whose
        // UPDATE actually matched a pending row writes the receipt, so «تم» is said once, to one
        // person — the other is told the request was already decided instead of being told «تمّت»
        // for money he did not record.
        const now = Date.now();
        if (decision === 'reject') {
          const changed = store.run("UPDATE field_collections_v1 SET status='rejected',decided_by=?,decided_by_name=?,decision_reason=?,decided_at=? WHERE id=? AND status='pending'", actor.id, actor.name, reason, now, id);
          if (!Number((changed as any)?.changes)) { state = 'decided'; return; }
          store.audit(actor.id, 'collection.reject', { collectionId: id, reason });
          return;
        }
        // Approving: a plain office receipt, so every existing statement, export and correction
        // already understands it. Its id is the request's id, which is what makes it idempotent.
        const customer = store.get('SELECT id,active FROM customers WHERE id=?', record.customerId);
        if (!customer || Number(customer.active) !== 1) { state = 'conflict'; return; }
        if (store.get('SELECT 1 FROM office_receipts_v1 WHERE id=?', id)) { state = 'conflict'; return; }
        // The money is typed by the engineer and approved by the office, so the ceiling that guards
        // the office's own receipt route has to guard this one too — otherwise a zero-debt customer
        // becomes a credit balance through the field, which is the exact defect the ceiling was for.
        // A threshold, not a wall: the engineer may already be holding the money, and refusing it
        // outright would leave cash unrecorded. The first attempt states the figures; a second send
        // with `confirmExcess` accepts them, and the decision is written to the audit log.
        // Field money is always a deposit against a balance, never the settlement of a specific
        // invoice: the engineer collects what the customer hands over, and no invoice is named.
        // Stating that here (instead of a bare `true`) is what keeps this route honest with the
        // office one, where `advance:false` means «this pays an existing invoice» and skips the
        // ceiling. A collection that skipped it could turn a zero-debt customer into a credit
        // balance from the field — the defect the ceiling exists for.
        const FIELD_IS_ADVANCE = true;
        const allowed = assertPaymentAllowed(store, record.customerId, Number(record.amount), FIELD_IS_ADVANCE, parsed.data.confirmExcess === true);
        if (!allowed.ok) { state = 'over_ceiling'; ceiling = allowed.ceilingPounds; return; }
        if (parsed.data.confirmExcess === true) {
          // The ceiling is recomputed from the same inputs the check used, so the audit line reports
          // what was actually overridden rather than a copy that could drift.
          const check = assertPaymentAllowed(store, record.customerId, Number(record.amount), FIELD_IS_ADVANCE, false);
          store.audit(actor.id, 'collection.excess_confirmed', {
            collectionId: id, customerId: record.customerId, amountPiasters: Number(record.amount),
            ceilingPiasters: check.ok ? Number(record.amount) : check.ceilingPiasters,
          });
        }
        store.run(`INSERT INTO office_receipts_v1(id,customer_id,amount_piasters,actor_id,actor_name,request_json,created_at,method)
          VALUES(?,?,?,?,?,?,?,?)`, id, record.customerId, Number(record.amount), actor.id, actor.name,
          // `advance` is recorded because the ceiling was applied as one: a reader of this receipt
          // must be able to tell it apart from a settlement of an existing invoice, which is
          // checked differently. Leaving it off made the marker a property of the route that
          // happened to write the row rather than of the money it records.
          JSON.stringify({ source: 'field-collection', collectionId: id, approvedBy: actor.id, advance: FIELD_IS_ADVANCE }), now, method ?? null);
        const changed = store.run("UPDATE field_collections_v1 SET status='approved',decided_by=?,decided_by_name=?,decided_at=?,receipt_id=? WHERE id=? AND status='pending'", actor.id, actor.name, now, id, id);
        if (!Number((changed as any)?.changes)) { state = 'decided'; throw new Error('COLLECTION_TAKEN'); }
        store.audit(actor.id, 'collection.approve', { collectionId: id, receiptId: id, amountPiasters: Number(record.amount) });
      });
    } catch (error) {
      if ((error as any)?.message !== 'COLLECTION_TAKEN') throw error;
      state = 'decided';
    }
    if (state === 'missing') { res.status(404).json({ error: 'طلب التحصيل غير موجود.' }); return; }
    if (state === 'decided') { res.status(409).json({ error: 'الطلب ده اتقرر قبل كده بقرار مختلف.', code: 'ALREADY_DECIDED' }); return; }
    if (state === 'conflict') { res.status(409).json({ error: 'تعذر تأكيد التحصيل: العميل موقوف أو فيه دفعة بنفس المعرّف. راجع المكتب.', code: 'CONFLICT' }); return; }
    if (state === 'over_ceiling') {
      res.status(409).json({
        error: `المبلغ ده أكبر من المسموح للعميل: أقصى مبلغ ${ceiling.toLocaleString('ar-EG')} جنيه (مديونيته + طلبياته غير المفوترة + العربون المسموح). راجع المبلغ مع المهندس.`,
        code: 'PAYMENT_OVER_CEILING', ceiling,
      });
      return;
    }
    res.json({ ok: true, collection: shape(row(id)), receiptId: decision === 'approve' ? id : null });
  });

  /**
   * The engineer cancels his own pending request — «كتبت الرقم غلط». An approved one is money that
   * already moved, so it is corrected from the sales screen, not deleted here.
   */
  router.delete('/:id', (req, res) => {
    const id = String(req.params.id), actor = res.locals.user;
    type CancelState = 'ok' | 'missing' | 'notmine' | 'decided';
    let state = 'ok' as CancelState;
    store.transaction(() => {
      const record = store.get('SELECT rep_id AS repId,status FROM field_collections_v1 WHERE id=?', id);
      if (!record) { state = 'missing'; return; }
      if (!isAdmin(res) && String(record.repId) !== actor.id) { state = 'notmine'; return; }
      if (String(record.status) !== 'pending') { state = 'decided'; return; }
      store.run('DELETE FROM field_collections_v1 WHERE id=?', id);
      // Remember the cancelled id so a phone retrying the original request cannot bring it back.
      store.run('INSERT OR IGNORE INTO cancelled_field_collections_v1(id,actor_id,created_at) VALUES(?,?,?)', id, actor.id, Date.now());
      store.audit(actor.id, 'collection.cancel', { collectionId: id });
    });
    if (state === 'missing') { res.status(404).json({ error: 'طلب التحصيل غير موجود.' }); return; }
    if (state === 'notmine') { res.status(403).json({ error: 'الطلب ده مش بتاعك.' }); return; }
    if (state === 'decided') { res.status(409).json({ error: 'الطلب اتقرر خلاص؛ أي تصحيح من شاشة المبيعات.', code: 'ALREADY_DECIDED' }); return; }
    res.json({ ok: true, state: 'cancelled', requestId: id });
  });

  return router;
}
