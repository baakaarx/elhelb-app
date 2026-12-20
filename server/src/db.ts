import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { foldSearch } from './search.js';

export type Row = Record<string, any>;
/** An open shift with no fixes for this long is treated as left behind, not as still running. */
const STALE_SHIFT_MS = 18 * 3600000;
/** The value `users.color` defaults to, shared by every account created before this migration. */
const DEFAULT_REP_COLOR = '#28745b';
/** Written into `visits.outcome` when the system closed a visit nobody ended. */
/**
 * The buyer types an installation starts with, in the order the office reads them.
 *
 * They are a development starting point, not a fixed list: production installs start with an empty
 * price list, and the office names and adds its own rates.
 */
export const DEFAULT_PRICE_TIERS = ['جملة', 'نصف جملة', 'تجزئة'];
export const AUTO_CLOSED_OUTCOME = 'أُغلقت تلقائيًا: انتهت الوردية قبل تسجيل النتيجة';
/**
 * The reserved owner of a deleted account's approved collections.
 *
 * It exists because the foreign key on `field_collections_v1.rep_id` is checked against `users`, so
 * the paperwork cannot simply be pointed at a made-up string. Nothing may ever sign in as it, list
 * it as an engineer, or delete the row — the money records would lose their owner.
 */
export const DELETED_REP_ID = '00000000-0000-4000-8000-000000000000';
/**
 * Audit actions whose metadata used to carry personal data — coordinates, a handset id, or a reason
 * a person typed — and which therefore must not outlive the retention window. See `sweep`.
 */
const AUDIT_PERSONAL_METADATA_ACTIONS = ['shift.start', 'shift.idle_report'];
/**
 * The hourly sweep, and the reason it may fail.
 *
 * cleanup runs unattended at three in the morning inside a timer: a full disk, a lock held past
 * busy_timeout, or a corrupt index makes it throw — and an exception inside a timer is an
 * uncaught exception, so Node exits and the whole installation goes dark until someone notices.
 * Losing one sweep costs nothing (the next one is an hour later); losing the process costs the
 * manager the day's trail. So the error is logged and the server keeps serving.
 */
export function runCleanup(store: Pick<Store, 'cleanup'>, retentionDays: number): boolean {
  try { store.cleanup(retentionDays); return true; }
  catch (error) { console.error('[cleanup] the sweep failed, the server keeps running:', error); return false; }
}

/**
 * Hand the disk back what the sweep freed.
 *
 * `cleanup` deletes rows; SQLite marks their pages free *inside* the file and never shrinks it.
 * A year of GPS trails therefore leaves a database that is almost entirely empty pages: a probe
 * with 100,000 fixes reached 37.5 MB, the sweep emptied it, and 36.6 MB of that — 97.6% — was
 * still on disk. On a VPS with a fixed volume the file only ever grows, and the day it fills is
 * the day the whole installation stops writing.
 *
 * Deliberately not part of the sweep: `VACUUM` rewrites the entire database into a new file and
 * holds an exclusive lock for the whole rewrite, so a sweep every hour would stall every request
 * behind a job that gets slower as the file grows. This runs on its own slower cadence, only when
 * there is something worth reclaiming, and — like the sweep — a failure is logged rather than
 * thrown: a full disk must not take the server down with it.
 */
export function runReclaim(store: Pick<Store, 'reclaim'>, minimumFreeBytes: number): boolean {
  try { store.reclaim(minimumFreeBytes); return true; }
  catch (error) { console.error('[reclaim] compaction skipped, the server keeps running:', error); return false; }
}

export class Store {
  db: DatabaseSync;
  /**
   * Called after a sweep has touched the database. Caches derived from rows (the KPI register,
   * the per-day distances) are owned by the router, and every sweep — the hourly one and the boot
   * one — must evict them: a report deleted by retention stayed counted for the rest of the cache
   * window, and a stale figure is indistinguishable from a real one on screen.
   *
   * The hook lives here, not in the timer, because the timer is not the only caller: tests and
   * operations scripts run `cleanup()` directly, and a rule that only the timer remembers is a
   * rule that is missing from the next caller.
   */
  onSweep: (() => void) | null = null;
  /**
   * Where the file lives, so the free space can be asked of the filesystem the file is on.
   *
   * `storage()` reports the free *pages* inside the file — space a VACUUM would give back, not space
   * the disk has left. The two read the same on a report and mean opposite things, so the path is
   * kept and `diskFreeBytes` answers the other question separately.
   */
  readonly path: string;
  constructor(path: string, options: { seedDefaultPriceTiers?: boolean } = {}) {
    this.path = path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // Register per connection so stored values and search terms use the same Unicode rules.
    this.db.function('fold_search', { deterministic: true }, value => foldSearch(String(value ?? '')));
    // Keep only a one-way fingerprint of a deleted report ID, never the report contents or owner.
    this.db.function('report_id_digest', { deterministic: true }, value => createHash('sha256').update(String(value)).digest('hex'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      /*
       * FULL, stated rather than inherited.
       *
       * WAL's usual companion is NORMAL, which skips the fsync at each commit: a power cut can then
       * lose the last transactions even though the file is not corrupt. This server records receipts
       * and inventory movements — a committed receipt that vanishes after a power cut is money the
       * office believes it holds. The cost is one fsync per commit on a box recording a few hundred
       * operations a day.
       *
       * node:sqlite currently reports FULL here by default, which is why nothing looked wrong; an
       * inherited default is not a decision, and it can change between versions. Stating it makes the
       * choice reviewable and keeps it true.
       */
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','rep')),
        phone TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#28745b',
        active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_seen INTEGER
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shifts (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        started_at INTEGER NOT NULL, ended_at INTEGER,
        consent_version TEXT NOT NULL, consent_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS locations (
        point_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shift_id TEXT NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
        lat REAL NOT NULL, lng REAL NOT NULL, accuracy REAL, speed REAL, heading REAL, battery REAL,
        recorded_at INTEGER NOT NULL, received_at INTEGER NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('gps')),
        PRIMARY KEY(user_id, point_id)
      );
      CREATE INDEX IF NOT EXISTS locations_user_time ON locations(user_id, recorded_at);
      -- Retention now keeps a year of fixes; without this the hourly cleanup scans the whole
      -- table, and it is the only query that filters on time alone.
      CREATE INDEX IF NOT EXISTS locations_recorded ON locations(recorded_at);
      -- Retention also asks «does this shift still have fixes?» once per candidate shift, and
      -- without this it answers by scanning the whole locations table — one row per fix per
      -- engineer. A year of history turns a daily cleanup into repeated full scans. The index also
      -- covers the foreign-key cascade when a shift is deleted.
      CREATE INDEX IF NOT EXISTS locations_shift ON locations(shift_id);
      CREATE INDEX IF NOT EXISTS shifts_user_start ON shifts(user_id, started_at);
      CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
        action TEXT NOT NULL, created_at INTEGER NOT NULL, metadata TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS audit_log_time ON audit_log(created_at);
      -- Two queries filter the audit log by action — the deleted-report replay barrier and the
      -- order-notification lookup. audit_log grows with every operation and has no retention, so
      -- it is the table most likely to outgrow the database; filtering it by action without an
      -- index means reading all of it, every time.
      CREATE INDEX IF NOT EXISTS audit_log_action ON audit_log(action);
      CREATE INDEX IF NOT EXISTS audit_order_notice ON audit_log(id) WHERE action='order.notification';
      -- Guard malformed imported audit JSON while migrating retained legacy deletions.
      CREATE INDEX IF NOT EXISTS audit_deleted_report_id ON audit_log(action,
        CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.reportId') END)
        WHERE action IN ('report.delete', 'daily_report.delete');
      -- Minimal permanent replay guards, independent of the audit and report retention windows.
      CREATE TABLE IF NOT EXISTS report_deletion_guards (
        action TEXT NOT NULL CHECK(action IN ('report.delete','daily_report.delete')),
        id_digest TEXT NOT NULL,
        PRIMARY KEY(action, id_digest)
      );
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
        type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
        customer TEXT NOT NULL DEFAULT '', amount REAL,
        lat REAL, lng REAL, accuracy REAL,
        status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewed')),
        created_at INTEGER NOT NULL, reviewed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS reports_user_time ON reports(user_id, created_at);
      CREATE INDEX IF NOT EXISTS reports_time ON reports(created_at);
      -- Daily engineer reports (the uploaded paper form). Legacy reports rows are left untouched.
      CREATE TABLE IF NOT EXISTS daily_reports (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
        engineer_name TEXT NOT NULL, report_date TEXT NOT NULL, day_name TEXT NOT NULL,
        left_at TEXT NOT NULL DEFAULT '', returned_at TEXT NOT NULL DEFAULT '',
        circumstances TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewed')),
        created_at INTEGER NOT NULL, reviewed_at INTEGER,
        signed_name TEXT NOT NULL, signed_at INTEGER NOT NULL,
        lat REAL, lng REAL, accuracy REAL
      );
      CREATE TABLE IF NOT EXISTS daily_report_visits (
        id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES daily_reports(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, customer_name TEXT NOT NULL,
        governorate TEXT NOT NULL DEFAULT '', district TEXT NOT NULL DEFAULT '', village TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '', area_feddan REAL, crops TEXT NOT NULL DEFAULT '',
        recommendations TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL DEFAULT '',
        UNIQUE(report_id, position)
      );
      CREATE INDEX IF NOT EXISTS daily_reports_user_time ON daily_reports(user_id, created_at);
      CREATE INDEX IF NOT EXISTS daily_reports_date ON daily_reports(report_date);
      CREATE INDEX IF NOT EXISTS daily_reports_time ON daily_reports(created_at);
      CREATE INDEX IF NOT EXISTS daily_report_visits_report ON daily_report_visits(report_id, position);
      -- The same minimal replay barrier applies to office deletes, retention sweeps, and
      -- ON DELETE CASCADE when an account is erased. Trigger work rolls back with the delete.
      CREATE TRIGGER IF NOT EXISTS guard_deleted_report BEFORE DELETE ON reports BEGIN
        INSERT OR IGNORE INTO report_deletion_guards(action,id_digest) VALUES('report.delete',report_id_digest(OLD.id));
      END;
      CREATE TRIGGER IF NOT EXISTS guard_deleted_daily_report BEFORE DELETE ON daily_reports BEGIN
        INSERT OR IGNORE INTO report_deletion_guards(action,id_digest) VALUES('daily_report.delete',report_id_digest(OLD.id));
      END;
      -- ---- What the company sells: the price list and the items -------------------------------
      --
      -- The types of buyer, named by the office. This is what «same farm, two prices» means in this
      -- database: a customer carries one of these, and an item carries one price per type.
      CREATE TABLE IF NOT EXISTS price_tiers (
        id TEXT PRIMARY KEY,
        -- A type is named or it is not a type: this name is what the price list header reads and what an
        -- invoice explains itself with, and an empty one is a row no screen can label. The route asks for
        -- the same thing; a CHECK is what keeps a hand-edited row from becoming the bug instead.
        name TEXT NOT NULL CHECK(length(trim(name)) >= 2),
        -- The order the columns are shown in. Prices are read left to right — from the man who buys the
        -- most to the one who buys one bottle — so the office decides it, not the alphabet.
        position INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      -- Two types with the same name would make «سعر الجملة» mean two different numbers. The indexes of
      -- these three tables are created after the migrations (see ensureIndexes), not here.

      -- Pesticides and fertilizers, sold by the pack. The unit column has no default on purpose: a «كرتونة»
      -- guessed for an item that ships in bottles is a price read as twelve times its value, and the
      -- invoice looks finished while the number is wrong. An item cannot be entered without saying what
      -- one unit of it is.
      CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'other' CHECK(category IN ('pesticide','fertilizer','other')),
        unit TEXT NOT NULL,
        -- What is inside that pack — «٥٠٠ مل»، «٥٠ كجم». Text, and never used in arithmetic: it is what
        -- a man reads on the screen to know he is pricing the bag he is standing next to.
        unit_size TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      -- «يوريا ٥٠ كجم – شيكارة» and «يوريا ٢٥ كجم – شيكارة» are two items; the same item entered twice
      -- under one pack is the duplicate that double-counts a sale. The route trims the text before it
      -- gets here, because this index compares what it is given.

      -- One price per item per buyer type. There is no single price column on the item on purpose: one
      -- number there is what gets quoted from memory to a man who buys at another rate. An item with no
      -- price for a type is a normal state — the office prices that order by hand.
      CREATE TABLE IF NOT EXISTS warehouses (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS warehouse_stock (
        warehouse_id TEXT NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        milli_qty INTEGER NOT NULL DEFAULT 0 CHECK(milli_qty >= 0),
        PRIMARY KEY (warehouse_id, product_id)
      );
      CREATE TABLE IF NOT EXISTS inventory_movements (
        -- count is a stocktake result, adjust its correction, supplier_return goods sent back.
        -- Existing rows keep their meaning; the rebuild below widens the old three-kind constraint.
        id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('opening','in','out','transfer','count','adjust','supplier_return')),
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        from_warehouse_id TEXT REFERENCES warehouses(id) ON DELETE RESTRICT,
        to_warehouse_id TEXT REFERENCES warehouses(id) ON DELETE RESTRICT,
        milli_qty INTEGER NOT NULL CHECK(milli_qty >= 0), note TEXT NOT NULL DEFAULT '',
        -- What put the stock where it is. kind says which way the goods moved; this says who
        -- decided, and without it a sale and a hand-balanced shelf were both just out — so the
        -- corrections screen could not tell one from the other, and a manual write-down never
        -- appeared there at all. 'unknown' is reserved for rows that predate the column and whose
        -- note matches nothing the server writes; see the backfill for the patterns it recognises.
        -- The default is 'unknown', not 'manual': a writer that forgets the column must not put a
        -- plausible-looking «somebody wrote this down by hand» entry on the loss screen. Being
        -- absent from that screen is the safe failure; a false entry there is not.
        source TEXT NOT NULL DEFAULT 'unknown'
          CHECK(source IN ('opening','in','out','transfer','sale','sale_correction','count','supplier_return','lot_receipt','manual','unknown')),
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inventory_movements_time ON inventory_movements(created_at DESC);
      -- «مشتريات»: goods arriving with what they cost.
      --
      -- This is the leg every other figure in the system was missing. Stock went in through a bare
      -- movement that carried no price, so the office could see how much it *sold* and never what the
      -- goods cost — a shop that knows its revenue and not its margin is not an ERP, it is a till.
      -- A receipt is kept separate from inventory_movements on purpose: a movement is a shelf
      -- event, and a purchase is a priced document with a supplier, an invoice number and a price per
      -- unit. The movement stays the single source of «how many units are on the shelf»; this table
      -- records what they cost, and the running average is derived from it.
      CREATE TABLE IF NOT EXISTS purchase_receipts_v1 (
        id TEXT PRIMARY KEY,
        warehouse_id TEXT NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        supplier TEXT NOT NULL,
        -- The supplier's own invoice number, typed as printed. Not unique: they reuse numbers.
        supplier_invoice TEXT NOT NULL DEFAULT '',
        -- Per unit, not per pack: the same arithmetic as a sale price, so a margin is a subtraction.
        unit_cost_piasters INTEGER NOT NULL CHECK(unit_cost_piasters >= 0),
        milli_qty INTEGER NOT NULL CHECK(milli_qty > 0),
        -- What was paid up front. The rest is what the shop owes the supplier.
        paid_piasters INTEGER NOT NULL DEFAULT 0 CHECK(paid_piasters >= 0),
        note TEXT NOT NULL DEFAULT '',
        request_json TEXT NOT NULL DEFAULT '',
        movement_id TEXT REFERENCES inventory_movements(id) ON DELETE SET NULL,
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS purchase_receipts_v1_time ON purchase_receipts_v1(created_at DESC);
      CREATE INDEX IF NOT EXISTS purchase_receipts_v1_product ON purchase_receipts_v1(product_id, created_at);
      CREATE INDEX IF NOT EXISTS purchase_receipts_v1_warehouse ON purchase_receipts_v1(warehouse_id, created_at);
      -- Permanent fence for a purchase the office cancelled before it reached the shelf.
      CREATE TABLE IF NOT EXISTS cancelled_purchases_v1 (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      -- An order that was sent and then did not become a sale: the customer changed his mind before
      -- the office wrote the invoice, or the engineer sent it to the wrong customer. The status
      -- CHECK cannot learn a new value without rebuilding the table, so the cancellation lives
      -- beside the order exactly as a cancelled purchase does — one row, and the order is out of
      -- the queue from then on. The reason is kept with the actor: a promise going away is a
      -- decision somebody signs, not a row that disappears.
      CREATE TABLE IF NOT EXISTS cancelled_orders_v1 (
        order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        reason TEXT NOT NULL CHECK(length(trim(reason)) >= 5),
        created_at INTEGER NOT NULL
      );
      -- «دفعات الموردين»: buying on credit is the normal case, and until this table existed the only
      -- way to record a later payment was a receipt with no purchase behind it — which reduces the
      -- customer's debt, not the supplier's. The amount is kept whole; what a supplier is owed is
      -- their purchases minus these payments, computed at read time from both tables so the two can
      -- never disagree.
      CREATE TABLE IF NOT EXISTS supplier_payments_v1 (
        id TEXT PRIMARY KEY,
        supplier TEXT NOT NULL,
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters > 0),
        method TEXT CHECK(method IS NULL OR method IN ('cash','transfer','cheque')),
        note TEXT NOT NULL DEFAULT '',
        request_json TEXT NOT NULL DEFAULT '',
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS supplier_payments_v1_supplier ON supplier_payments_v1(supplier, created_at);
      -- «المصروفات»: rent, wages, diesel, the electric bill.
      --
      -- Gross profit is what is left after the goods; it is not what the shop made. Everything the
      -- shop spends that is not stock belongs here, or the owner is comparing a margin against rent
      -- and calling the difference profit. Kept as its own table with a category rather than folded
      -- into the warehouse, because an expense does not move a single unit and must never touch a
      -- balance.
      CREATE TABLE IF NOT EXISTS expenses_v1 (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK(category IN ('rent','wages','transport','utilities','maintenance','other')),
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters > 0),
        note TEXT NOT NULL DEFAULT '',
        -- Local calendar date the money went out, YYYY-MM-DD. Chosen by the office, because a bill
        -- paid on the 3rd for the previous month belongs to the month it was for, and the person
        -- entering it knows which.
        spent_on TEXT NOT NULL,
        method TEXT CHECK(method IS NULL OR method IN ('cash','transfer','cheque')),
        request_json TEXT NOT NULL DEFAULT '',
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS expenses_v1_day ON expenses_v1(spent_on);
      CREATE INDEX IF NOT EXISTS expenses_v1_category ON expenses_v1(category, spent_on);
      -- What each invoice line actually cost, fixed at confirmation.
      --
      -- The margin of a sale must not move later because stock was bought again at another price.
      -- The unit cost is copied from the running average at the moment the invoice commits, the same
      -- way the line price is copied: both are facts about that sale, not about today. A line with
      -- no row here was sold from stock whose cost was never recorded, and the margin report says so
      -- rather than counting it as pure profit.
      CREATE TABLE IF NOT EXISTS office_sale_line_costs_v1 (
        sale_id TEXT NOT NULL REFERENCES office_sales_v1(id) ON DELETE RESTRICT,
        line_id TEXT NOT NULL,
        unit_cost_milli_piasters INTEGER NOT NULL CHECK(unit_cost_milli_piasters >= 0),
        PRIMARY KEY(sale_id, line_id)
      );
      CREATE TABLE IF NOT EXISTS inventory_migrations (name TEXT PRIMARY KEY);
      -- Permanent fence for rejected stock-item and movement requests.
      CREATE TABLE IF NOT EXISTS cancelled_warehouse_requests_v1 (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS warehouse_item_requests_v1 (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, request_json TEXT NOT NULL, product_id TEXT NOT NULL
      );
      -- «رقم التشغيلة والصلاحية». A shelf can hold the same product from two deliveries that expire
      -- on different dates, so the batch lives on the receipt, not on the product. Quantities are in
      -- thousandths like every other stock column. A lot is written when goods come in (kind in or
      -- opening); selling records which lot it took from, which is what makes a recall possible.
      -- One row per identity-provider ID token that has been exchanged for a session. An ID token is
      -- a bearer credential valid for about an hour; without this a replay mints a new session each
      -- time, and revoking sessions becomes whack-a-mole. Only a fingerprint is kept.
      CREATE TABLE IF NOT EXISTS oauth_consumed_tokens_v1 (
        token_digest TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        user_id TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS oauth_consumed_tokens_v1_age ON oauth_consumed_tokens_v1(issued_at);
      -- Stock that was on the shelf before anyone recorded deliveries can be given a batch name. The
      -- row records that decision, so a retried request is the same assignment and never a second one.
      CREATE TABLE IF NOT EXISTS stock_lot_assignments_v1 (
        id TEXT PRIMARY KEY,
        warehouse_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        lot_id TEXT NOT NULL,
        milli_qty INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS stock_lot_assignments_lot ON stock_lot_assignments_v1(lot_id);
      CREATE TABLE IF NOT EXISTS stock_lots_v1 (
        id TEXT PRIMARY KEY,
        warehouse_id TEXT NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        -- The supplier's own batch number, as printed on the bag or the tin.
        batch TEXT NOT NULL,
        -- Local calendar date, YYYY-MM-DD, and null when the delivery carries no expiry.
        expires_on TEXT,
        milli_qty INTEGER NOT NULL CHECK(milli_qty >= 0),
        movement_id TEXT REFERENCES inventory_movements(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS stock_lots_v1_lookup ON stock_lots_v1(warehouse_id, product_id, expires_on);
      -- The expiring-soon screen asks «which lots expire by this date?» across every warehouse, which
      -- the composite index above cannot serve: it starts with warehouse_id, and this query does not
      -- name one. Without this the screen reads every lot ever received.
      CREATE INDEX IF NOT EXISTS stock_lots_v1_expiry ON stock_lots_v1(expires_on);
      -- What each invoice line actually took, so «متبقي في التشغيلة» is a subtraction, not a guess.
      CREATE TABLE IF NOT EXISTS stock_lot_takes_v1 (
        sale_id TEXT NOT NULL,
        lot_id TEXT NOT NULL REFERENCES stock_lots_v1(id) ON DELETE RESTRICT,
        milli_qty INTEGER NOT NULL CHECK(milli_qty > 0),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (sale_id, lot_id)
      );
      -- How much of a lot has been sold is a SUM over this table filtered by lot_id, once per lot
      -- on the screen and once per row of every report. The primary key starts with sale_id, so it
      -- cannot serve a lookup by lot: every sale scanned the whole history of takes, inside the
      -- transaction holding the write lock. It does not hurt at a few hundred rows and it stops
      -- being usable at a few hundred thousand, which is where a business is after two seasons.
      CREATE INDEX IF NOT EXISTS stock_lot_takes_v1_lot ON stock_lot_takes_v1(lot_id);
      -- A stocktake is counted on paper, then confirmed: one row holds what the book said and what
      -- the counter found, so the reason for a correction is readable months later. The stock change
      -- itself is an ordinary inventory movement, which is what the warehouse history already shows.
      CREATE TABLE IF NOT EXISTS stocktakes_v1 (
        id TEXT PRIMARY KEY,
        warehouse_id TEXT NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        count_milli_qty INTEGER NOT NULL CHECK(count_milli_qty >= 0),
        book_milli_qty INTEGER NOT NULL,
        -- Difference in thousandths: positive when the counter found more than the book.
        diff_milli_qty INTEGER NOT NULL,
        reason TEXT NOT NULL,
        -- The whole request, so a phone retry of the same count is recognised as a replay and a
        -- different payload under the same id is a conflict.
        request_json TEXT NOT NULL DEFAULT '',
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS stocktakes_v1_warehouse_time ON stocktakes_v1(warehouse_id, created_at DESC);
      -- Goods going back to the supplier leave the warehouse; who they went back to and why is kept
      -- next to the movement so the paper trail does not depend on a note field.
      CREATE TABLE IF NOT EXISTS supplier_returns_v1 (
        id TEXT PRIMARY KEY,
        warehouse_id TEXT NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        milli_qty INTEGER NOT NULL CHECK(milli_qty > 0),
        supplier TEXT NOT NULL,
        reason TEXT NOT NULL,
        request_json TEXT NOT NULL DEFAULT '',
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS supplier_returns_v1_time ON supplier_returns_v1(created_at DESC);
      -- «تكلفة الفاقد»: what stock was worth when it left the shelf without a sale.
      --
      -- Sold goods carry a cost line, so their margin is real. Goods that left another way — written
      -- off, counted missing, or moved to the damaged shelf — carried nothing at all, so their cost
      -- simply vanished from the books. The shop paid for that crate; the money is gone whether or
      -- not an invoice explains it. Without a row here, «الربح» is a number about the goods that sold
      -- and says nothing about the goods that were lost, which is the half of the story an owner
      -- most wants.
      --
      -- source names what took it: a stocktake difference, a manual write-off, or goods sent back
      -- to a supplier and written down as damaged. movement_id is the inventory movement that
      -- caused it, so the loss screen and the warehouse history point at the same event.
      CREATE TABLE IF NOT EXISTS inventory_loss_values_v1 (
        movement_id TEXT PRIMARY KEY REFERENCES inventory_movements(id) ON DELETE CASCADE,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        warehouse_id TEXT NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
        milli_qty INTEGER NOT NULL CHECK(milli_qty > 0),
        unit_cost_milli_piasters INTEGER NOT NULL CHECK(unit_cost_milli_piasters >= 0),
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters >= 0),
        source TEXT NOT NULL CHECK(source IN ('stocktake','manual','supplier_return','damaged')),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inventory_loss_values_v1_time ON inventory_loss_values_v1(created_at DESC);
      CREATE INDEX IF NOT EXISTS inventory_loss_values_v1_product ON inventory_loss_values_v1(product_id, created_at);
      -- What goods sent back to a supplier were worth.
      --
      -- A return is not just stock leaving: it is a credit against what the shop owes that supplier.
      -- Without a value on the row, the supplier's balance counted the delivery and not the return,
      -- so a shop that returned half a delivery went on showing the whole debt — the figure an owner
      -- picks up the phone about. The value is the product's average cost at the moment of the
      -- return, and it is recorded, not recomputed: what a crate was worth in October is a fact.
      CREATE TABLE IF NOT EXISTS supplier_return_values_v1 (
        return_id TEXT PRIMARY KEY REFERENCES supplier_returns_v1(id) ON DELETE RESTRICT,
        unit_cost_milli_piasters INTEGER NOT NULL CHECK(unit_cost_milli_piasters >= 0),
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters >= 0)
      );
      -- Confirmed sales and customer balances are independent of priced orders and old collection reports.
      CREATE TABLE IF NOT EXISTS office_sales_v1 (
        id TEXT PRIMARY KEY, order_id TEXT UNIQUE, customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
        warehouse_id TEXT NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
        total_piasters INTEGER NOT NULL CHECK(total_piasters >= 0), paid_piasters INTEGER NOT NULL CHECK(paid_piasters >= 0),
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL, actor_name TEXT NOT NULL,
        request_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS office_sales_v1_customer_time ON office_sales_v1(customer_id,created_at);
      -- The period reports («مبيعات الفترة») filter and sort by time without naming a customer. The
      -- index above starts with customer_id, so it cannot serve them and they read every sale ever.
      CREATE INDEX IF NOT EXISTS office_sales_v1_time ON office_sales_v1(created_at);
      -- An invoice fenced after rejection must not be created by a delayed request.
      CREATE TABLE IF NOT EXISTS cancelled_sales_v1 (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      -- A stable invoice number is assigned once when a confirmed sale commits.
      CREATE TABLE IF NOT EXISTS office_invoice_numbers_v1 (
        number INTEGER PRIMARY KEY AUTOINCREMENT,
        sale_id TEXT NOT NULL UNIQUE REFERENCES office_sales_v1(id) ON DELETE RESTRICT
      );
      CREATE TABLE IF NOT EXISTS office_sales_lines_v1 (
        id TEXT PRIMARY KEY, sale_id TEXT NOT NULL REFERENCES office_sales_v1(id) ON DELETE RESTRICT,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        product_name TEXT NOT NULL, unit TEXT NOT NULL, unit_size TEXT NOT NULL,
        milli_qty INTEGER NOT NULL CHECK(milli_qty > 0), price_piasters INTEGER NOT NULL CHECK(price_piasters >= 0),
        line_piasters INTEGER NOT NULL CHECK(line_piasters >= 0)
      );
      CREATE INDEX IF NOT EXISTS office_sales_lines_v1_sale ON office_sales_lines_v1(sale_id);
      -- Attribution is fixed at confirmation, never derived from today's customer assignment.
      -- A missing row means a sale from before attribution existed; a row with a NULL rep is deliberate.
      CREATE TABLE IF NOT EXISTS office_sale_rep_v1 (
        sale_id TEXT PRIMARY KEY REFERENCES office_sales_v1(id) ON DELETE RESTRICT,
        rep_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        rep_name TEXT NOT NULL DEFAULT '', source TEXT NOT NULL CHECK(source IN ('order','direct','none'))
      );
      CREATE INDEX IF NOT EXISTS office_sale_rep_v1_rep ON office_sale_rep_v1(rep_id);

      CREATE TABLE IF NOT EXISTS office_debts_v1 (
        id TEXT PRIMARY KEY, customer_id TEXT NOT NULL UNIQUE REFERENCES customers(id) ON DELETE RESTRICT,
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters >= 0), actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL, request_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );

      -- The old balance could be recorded once and never corrected. Each row here is one signed
      -- change to it (a mistyped digit is -450000), never an overwrite: the history is the proof.
      CREATE TABLE IF NOT EXISTS office_debt_corrections_v1 (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters<>0),
        reason TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        request_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS office_debt_corrections_v1_customer ON office_debt_corrections_v1(customer_id, created_at);
      -- A correction the office gave up waiting for; a late retry must not resurrect it.
      CREATE TABLE IF NOT EXISTS cancelled_debt_corrections_v1 (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      -- A rejected opening may still arrive late; keep only the guard identity and office actor.
      CREATE TABLE IF NOT EXISTS cancelled_openings_v1 (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS office_receipts_v1 (
        id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters > 0), actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL, request_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      -- Prevent a delayed receipt request from arriving after its rejection was settled.
      /*
       * Money an engineer says he collected in the field. It is a *request*: nothing here touches
       * the customer's balance. The office confirms it, which writes a normal row in
       * office_receipts_v1 under the request's own id — so the balance moves exactly once, and a
       * confirmed request can never be confirmed a second time.
       */
      CREATE TABLE IF NOT EXISTS field_collections_v1 (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
        -- RESTRICT, not CASCADE: an approved collection is the paperwork behind a real office
        -- receipt, and the receipt's request_json points back at this row. Deleting the engineer
        -- used to erase the request — including the approved ones — leaving a receipt that cited a
        -- request nobody could produce. The name is snapshotted beside the id so the row still
        -- reads correctly if the account is ever removed.
        rep_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        rep_name TEXT NOT NULL,
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters > 0),
        note TEXT NOT NULL DEFAULT '',
        -- The paper the customer signed, as a data URL. Bounded by the route; the office reads it
        -- from the review screen and it is never sent to a third party.
        receipt_image TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
        decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        decided_by_name TEXT NOT NULL DEFAULT '',
        -- Why the office said no. It cannot live only in the audit log: the engineer who filed the
        -- request has to read the reason on his own phone, and he has no access to the audit log.
        decision_reason TEXT NOT NULL DEFAULT '',
        decided_at INTEGER,
        -- Set when approved: the id of the office receipt that carries the money.
        receipt_id TEXT,
        created_at INTEGER NOT NULL
      );
      -- The indexes on this table are created in ensureIndexes, after the migration that rebuilds
      -- it: a database from before the rep_id column existed cannot index a column it does not
      -- have, and the whole startup would abort on the way to the migration that adds it.
      -- A rejection the engineer already saw; a late retry must not resurrect the request.
      CREATE TABLE IF NOT EXISTS cancelled_field_collections_v1 (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      -- Permanent, like receipt identities; it contains no amount or customer details.
      CREATE TABLE IF NOT EXISTS cancelled_receipts_v1 (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS office_receipts_v1_customer ON office_receipts_v1(customer_id,created_at);
      -- Corrections are append-only; their original sale or receipt remains intact.
      CREATE TABLE IF NOT EXISTS office_invoice_snapshots_v1 (
        sale_id TEXT PRIMARY KEY REFERENCES office_sales_v1(id) ON DELETE RESTRICT,
        customer_name TEXT NOT NULL, phone TEXT NOT NULL, governorate TEXT NOT NULL, district TEXT NOT NULL,
        village TEXT NOT NULL, warehouse_name TEXT NOT NULL, rep_name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS office_corrections_v1 (
        id TEXT PRIMARY KEY, sale_id TEXT REFERENCES office_sales_v1(id) ON DELETE RESTRICT,
        receipt_id TEXT REFERENCES office_receipts_v1(id) ON DELETE RESTRICT,
        reason TEXT NOT NULL, cash_kind TEXT CHECK(cash_kind IN ('error','refund')),
        cash_piasters INTEGER NOT NULL CHECK(cash_piasters >= 0),
        actor_id TEXT REFERENCES users(id) ON DELETE SET NULL, actor_name TEXT NOT NULL,
        request_json TEXT NOT NULL, created_at INTEGER NOT NULL,
        CHECK((sale_id IS NULL) <> (receipt_id IS NULL)),
        CHECK((cash_kind IS NULL AND cash_piasters=0) OR (cash_kind IS NOT NULL AND cash_piasters>0))
      );
      -- Permanent fence for rejected corrections, including returned stock and refunds.
      CREATE TABLE IF NOT EXISTS cancelled_corrections_v1 (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS office_corrections_sale ON office_corrections_v1(sale_id);
      CREATE INDEX IF NOT EXISTS office_corrections_receipt ON office_corrections_v1(receipt_id);
      CREATE TABLE IF NOT EXISTS office_correction_lines_v1 (
        correction_id TEXT NOT NULL REFERENCES office_corrections_v1(id) ON DELETE RESTRICT,
        line_id TEXT NOT NULL REFERENCES office_sales_lines_v1(id) ON DELETE RESTRICT,
        corrected_milli INTEGER NOT NULL CHECK(corrected_milli>=0),
        returned_milli INTEGER NOT NULL CHECK(returned_milli>=0),
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters>=0),
        stock_kind TEXT CHECK(stock_kind IN ('returned','error')),
        PRIMARY KEY(correction_id,line_id), CHECK(corrected_milli>0 OR returned_milli>0),
        CHECK((returned_milli=0 AND stock_kind IS NULL) OR (returned_milli>0 AND stock_kind IS NOT NULL))
      );
      CREATE INDEX IF NOT EXISTS office_correction_lines_line ON office_correction_lines_v1(line_id);
      -- A dedicated, non-sellable warehouse and an append-only split of returned quantities.
      CREATE TABLE IF NOT EXISTS damaged_warehouse_v1 (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        warehouse_id TEXT NOT NULL UNIQUE REFERENCES warehouses(id) ON DELETE RESTRICT
      );
      CREATE TABLE IF NOT EXISTS damaged_return_lines_v1 (
        correction_id TEXT NOT NULL, line_id TEXT NOT NULL,
        warehouse_id TEXT NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
        milli_qty INTEGER NOT NULL CHECK(milli_qty>0),
        PRIMARY KEY(correction_id,line_id),
        FOREIGN KEY(correction_id,line_id) REFERENCES office_correction_lines_v1(correction_id,line_id) ON DELETE RESTRICT
      );
      CREATE VIEW IF NOT EXISTS office_sales_lines_net_v1 AS
        SELECT l.id,l.sale_id,l.product_id,l.product_name,l.unit,l.unit_size,l.price_piasters,
          l.milli_qty-COALESCE((SELECT SUM(corrected_milli) FROM office_correction_lines_v1 cl WHERE cl.line_id=l.id),0) AS milli_qty,
          l.line_piasters-COALESCE((SELECT SUM(amount_piasters) FROM office_correction_lines_v1 cl WHERE cl.line_id=l.id),0) AS line_piasters
        FROM office_sales_lines_v1 l;
      CREATE VIEW IF NOT EXISTS office_sales_net_v1 AS
        SELECT s.id,s.order_id,s.customer_id,s.warehouse_id,s.paid_piasters,s.actor_id,s.actor_name,s.request_json,s.created_at,
          COALESCE((SELECT SUM(line_piasters) FROM office_sales_lines_net_v1 l WHERE l.sale_id=s.id),0) AS total_piasters
        FROM office_sales_v1 s WHERE EXISTS(SELECT 1 FROM office_sales_lines_net_v1 l WHERE l.sale_id=s.id AND l.milli_qty>0);



      CREATE TABLE IF NOT EXISTS product_prices (
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        tier_id TEXT NOT NULL REFERENCES price_tiers(id) ON DELETE CASCADE,
        -- A negative line is either a mistake or a discount hiding where a discount needs a reason.
        price REAL NOT NULL CHECK(price >= 0),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (product_id, tier_id)
      );

      -- ---- The company's customer book ---------------------------------------------------------
      -- Master data of the sales office: the manager and his team enter it from the dashboard, and an
      -- engineer never adds a customer from his phone. rep_id is the man the office handed him to,
      -- and it is deliberately nullable — a name the office typed before deciding who drives that
      -- area is a real customer, not a half-row waiting for an owner. ON DELETE SET NULL and not
      -- CASCADE: an engineer leaving the company must not delete his customers, they are the
      -- company's, and they come back to the unassigned pool to be handed out again.
      -- One name per owner is enforced by the unique index below (a duplicated customer is a duplicated
      -- sales figure); the unassigned pool gets the same rule checked in the API instead of an index,
      -- because a UNIQUE index over rep_id IS NULL would make deleting an engineer fail — his rows
      -- land in that pool on their way out, and a collision there is a fact to merge, not an error.
      -- This table is deliberately absent from Store.cleanup(): it is the list, not the log, and
      -- RETENTION_DAYS must not sweep it.
      CREATE TABLE IF NOT EXISTS customers (
        id TEXT PRIMARY KEY,
        rep_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        governorate TEXT NOT NULL DEFAULT '',
        district TEXT NOT NULL DEFAULT '',
        village TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        -- Where the relationship stands. «lost» without a reason is how a refused customer becomes
        -- nobody's mistake, so the reason is required by the route, not by a CHECK.
        stage TEXT NOT NULL DEFAULT 'new' CHECK(stage IN ('new','following','active','dormant','lost')),
        lost_reason TEXT NOT NULL DEFAULT '',
        -- Which column of the price list this man buys at. Deliberately not the stage above: «جديد» or
        -- «برّد» says where the relationship stands, «جملة» says what he pays. Null is normal — a
        -- customer with no type is priced by hand, and the invoice keeps what was chosen.
        price_tier_id TEXT REFERENCES price_tiers(id) ON DELETE SET NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS customers_rep_name ON customers(rep_id, name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS customers_rep_active ON customers(rep_id, active, name COLLATE NOCASE);
      -- The office splits the list by place — «عملاء طنطا لمهندس طنطا» — so an area is a lookup path of
      -- its own here, not a filter people scroll past.
      CREATE INDEX IF NOT EXISTS customers_area ON customers(governorate, district, active);

      -- Field visits: a rep checks in at a customer, then checks out. The pair is the
      -- auditable record used by the manager timeline and the daily KPIs.
      CREATE TABLE IF NOT EXISTS visits (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        -- The name as it was written on the day. It is copied from the chosen customer rather than
        -- typed by hand, so the row keeps telling the truth after the office renames the farm — and an
        -- older visit, whose name was typed freely, still reads the same as it did.
        customer_name TEXT NOT NULL,
        -- Which row of the company's customer book this visit belongs to. Nullable because the visits
        -- recorded before the book existed have no row to point at, and rewriting them by name would be
        -- a guess: «محمود» and «محمود عبد الله» are not proof of one man.
        customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
        governorate TEXT NOT NULL DEFAULT '',
        district TEXT NOT NULL DEFAULT '',
        village TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        purpose TEXT NOT NULL DEFAULT 'visit' CHECK(purpose IN ('visit','order','collection','note','issue','other')),
        notes TEXT NOT NULL DEFAULT '',
        outcome TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
        checked_in_at INTEGER NOT NULL,
        checked_out_at INTEGER,
        duration_seconds INTEGER,
        -- 1 when the shift ended (or the cleanup ran) before the engineer recorded a result,
        -- so the row is a real check-in but its duration is an artifact, not a measured visit.
        auto_closed INTEGER NOT NULL DEFAULT 0,
        -- 1 when the row was typed on the phone with no signal and sent later, so its times come
        -- from the engineer's clock: the manager sees the difference instead of guessing.
        recorded_offline INTEGER NOT NULL DEFAULT 0,
        in_lat REAL, in_lng REAL, in_accuracy REAL,
        out_lat REAL, out_lng REAL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS visits_user_time ON visits(user_id, checked_in_at);
      CREATE INDEX IF NOT EXISTS visits_open ON visits(user_id, status);
      CREATE INDEX IF NOT EXISTS visits_created ON visits(created_at);
      CREATE TABLE IF NOT EXISTS visit_checkout_requests_v1 (
        visit_id TEXT PRIMARY KEY REFERENCES visits(id) ON DELETE CASCADE,
        request_id TEXT, captured_at INTEGER, recorded_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS visits_revision_v1 (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO visits_revision_v1(id,revision) VALUES (1,0);
      CREATE TRIGGER IF NOT EXISTS visits_revision_insert_v1 AFTER INSERT ON visits BEGIN UPDATE visits_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS visits_revision_update_v1 AFTER UPDATE ON visits BEGIN UPDATE visits_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS visits_revision_delete_v1 AFTER DELETE ON visits BEGIN UPDATE visits_revision_v1 SET revision=revision+1 WHERE id=1; END;


      -- ---- What the engineer agreed to sell: the order ------------------------------------------
      --
      -- An order is the promise made in the yard, before anybody put a number on it. The office prices it
      -- and the phone never does, so there is no price a field could fill in here, and no rate travelling
      -- to a screen where it would be read as an offer. The team's move is to price these rows and close
      -- them; an invoice is a different document on top of a closed order, not a rename of one.
      --
      -- It is written against a row of the customer book — the same rule as a visit: a name typed by hand
      -- is a customer who may not exist. visit_id is a link and not a parent, because the man who takes
      -- an order by phone from the road must not have to check himself in at his own gate to make the
      -- paperwork work, and the man who agrees it in the field gets the connection the manager wants.
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        -- Who agreed it, kept beside the customer because «مين قال للمزارع الكمية دي؟» gets asked.
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        rep_name_snapshot TEXT NOT NULL DEFAULT '',
        -- RESTRICT, never CASCADE: an order is money-talk, and deleting a customer must not quietly un-make
        -- a promise the company made to him. The office stops the row instead, and the sentence it is
        -- refused with names what is holding him.
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
        -- Nullable, and SET NULL rather than CASCADE: cleanup() sweeps visits under RETENTION_DAYS, and a
        -- promise made inside a swept visit is still a promise. The order survives; it only stops claiming
        -- a visit it can no longer point at.
        visit_id TEXT REFERENCES visits(id) ON DELETE SET NULL,
        -- draft: on the phone, not sent. sent: the office's turn. priced: RETIRED.
        --
        -- The value priced is a legacy one, kept because CHECK constraints cannot be narrowed in SQLite
        -- and
        -- an old installation may still hold such rows. Nothing in this server writes it: the pricing
        -- route returns 410 ORDER_PRICING_DISABLED, because the price now lives with the accountant
        -- and reaches this system as an invoice. Every read that mentions it does so to keep those
        -- legacy rows visible to the office, not to support the flow. If pricing ever returns here,
        -- revive it deliberately — total, priced_at and priced_by are likewise only read.
        --
        -- There is no «cancelled» on purpose — a field order going away is a decision somebody
        -- signs, not a row that disappears, and it will be added with its reason when it is needed.
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','sent','priced')),
        notes TEXT NOT NULL DEFAULT '',
        -- The engineer's free-text recommendation, preserved separately from the office's invoice.
        recommendation TEXT NOT NULL DEFAULT '',
        -- The phone's own clock on a replayed order, exactly as visits carry it, so the office can tell
        -- «أُرسلت من المزرعة» from «أُرسلت لما الشبكة رجعت» instead of guessing.
        recorded_offline INTEGER NOT NULL DEFAULT 0,
        -- Written once by the office and never recomputed afterwards: it is what the team said the order
        -- came to, so editing a catalogue price next month must not silently change a closed agreement.
        total REAL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        sent_at INTEGER, priced_at INTEGER,
        -- Which account closed it. A number written into the company's book carries a name with it.
        priced_by TEXT REFERENCES users(id) ON DELETE SET NULL
      );
      -- The original request fingerprint survives edits to a draft, for safe create retries.
      -- Older orders have no fingerprint and retain their historical replay behavior.
      CREATE TABLE IF NOT EXISTS order_create_requests_v1 (
        order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
        request_hash TEXT NOT NULL
      );
      -- Durable inbox: created with the invoice transaction and scoped to its engineer.
      CREATE TABLE IF NOT EXISTS order_invoice_notices_v1 (
        order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        read_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS order_invoice_notices_unread_v1 ON order_invoice_notices_v1(user_id, read_at, created_at);
      -- One line per item per order. Two lines for the same item are not two agreements — they are one
      -- agreement counted twice, which is exactly what a replayed offline send would do to the numbers.
      CREATE TABLE IF NOT EXISTS order_lines (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        -- The order the phone showed, kept rather than re-derived, because «٣ شيكارة يوريا» written under
        -- «١ شيكارة مبيد» is the sentence the office reads in that order.
        position INTEGER NOT NULL,
        -- RESTRICT again: the item the office priced against cannot disappear under the line. With this in
        -- place, the guard on deleting an item — which reads the schema instead of a list — starts refusing
        -- on its own the day orders exist, and names the rows that hold it.
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        -- The name and the pack as they were when the quantity was agreed. A pack is the only thing that
        -- makes a quantity mean something, and the office is allowed to change «عبوة» to «كرتونة» tomorrow
        -- without rewriting what was promised in the yard.
        product_name TEXT NOT NULL,
        unit TEXT NOT NULL,
        unit_size TEXT NOT NULL DEFAULT '',
        -- Zero is a line nobody needs and a negative is a refund wearing a costume; the ceiling is there
        -- for the fat finger («٣٠» typed as «٣٠٠٠٠٠») that no screen notices before the warehouse does.
        qty REAL NOT NULL CHECK(qty > 0 AND qty <= 100000),
        notes TEXT NOT NULL DEFAULT '',
        -- ---- what the office fills in, and NULL until it does ----
        -- Which column of the price list was used, so «ليه السعر ده؟» has an answer. Null together with a
        -- price means it was typed by hand — the normal state for a customer with no buyer type.
        tier_id TEXT REFERENCES price_tiers(id) ON DELETE SET NULL,
        price REAL CHECK(price IS NULL OR price >= 0),
        created_at INTEGER NOT NULL
      );
      -- Deliberately absent from Store.cleanup(): a promise outlives the GPS trail it was made in, and
      -- RETENTION_DAYS is a promise about locations, not about the company's sales history.
      -- Pending approval for OAuth social login (manager must approve)
      CREATE TABLE IF NOT EXISTS idle_reports (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shift_id TEXT REFERENCES shifts(id) ON DELETE SET NULL,
        lat REAL, lng REAL, accuracy REAL, reason TEXT NOT NULL,
        duration_minutes INTEGER NOT NULL, device_id TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      -- Expo tokens are scoped to a user and device. They can be rotated at each install, so one
      -- device may replace its token without leaving stale credentials behind.
      CREATE TABLE IF NOT EXISTS push_tokens (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        platform TEXT NOT NULL CHECK(platform IN ('ios','android')),
        device_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(user_id, device_id)
      );
      CREATE INDEX IF NOT EXISTS push_tokens_user ON push_tokens(user_id);
      -- Browser subscriptions ride the same notification path as push_tokens: notifyUser reads
      -- both tables in one place and cleans dead endpoints from both. A parallel system would
      -- mean two places to debug when a manager says he got nothing.
      CREATE TABLE IF NOT EXISTS web_push_subscriptions (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, endpoint)
      );
      CREATE INDEX IF NOT EXISTS web_push_subscriptions_user ON web_push_subscriptions(user_id);
      -- A single OS-flagged simulated-location event per shift is enough for the manager to
      -- investigate, and prevents a fast GPS stream from turning detection into an event flood.
      CREATE TABLE IF NOT EXISTS mock_location_events (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shift_id TEXT NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(shift_id)
      );
      CREATE INDEX IF NOT EXISTS mock_location_events_time ON mock_location_events(created_at);
      -- How much field work a phone is holding that the office cannot see. Written by the presence
      -- call the app already makes, read by the team card. Counts only: the payloads stay on the
      -- device, where the person who owns them can review them.
      CREATE TABLE IF NOT EXISTS outbox_status_v1 (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        pending INTEGER NOT NULL CHECK(pending >= 0),
        rejected INTEGER NOT NULL CHECK(rejected >= 0),
        reported_at INTEGER NOT NULL
      );
    `);
    // The product no longer ships simulated engineers. Deleting the marker without deleting
    // the rows would have left fake people inside a live account, so the rows go first.
    if (this.all('PRAGMA table_info(users)').some((column: any) => column.name === 'is_demo')) {
      this.run('DELETE FROM users WHERE is_demo=1');
      this.db.exec('ALTER TABLE users DROP COLUMN is_demo');
    }
    /*
     * One reserved row that owns the paperwork of deleted accounts.
     *
     * `field_collections_v1.rep_id` is `ON DELETE RESTRICT`, and SQLite enforces a foreign key on
     * the value being written: pointing an approved collection at a synthetic id such as
     * `deleted:abc123` fails with `FOREIGN KEY constraint failed`, so a deleted engineer's receipt
     * had nowhere to go. Self-service deletion answered 500 for anyone who had ever filed one, which
     * is exactly what Google Play and Apple test.
     *
     * The row is a real user so the key stays satisfied, and it is inert so it can never be used:
     * `active=0` keeps it out of every login and every rep list, the role is `rep` (the narrowest
     * that satisfies the CHECK), and the id and email are fixed and filtered wherever users are
     * listed. It owns money records, so it must never be deleted or reused — see DELETED_REP_ID.
     */
    this.run(`INSERT OR IGNORE INTO users(id,name,email,password_hash,role,phone,region,color,active,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
      DELETED_REP_ID, 'حساب محذوف', 'deleted-account@invalid.local', 'x', 'rep', '', '', '#94a3b8', 0, 0);
    // The legacy SQLite table allowed an additional location source. Rebuild it with the
    // GPS-only constraint and keep only genuine GPS rows.
    const locationsSql = String(this.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='locations'")?.sql || '');
    if (locationsSql.includes("'demo'")) {
      this.db.exec(`
        CREATE TABLE locations_rebuilt (
          point_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          shift_id TEXT NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
          lat REAL NOT NULL, lng REAL NOT NULL, accuracy REAL, speed REAL, heading REAL, battery REAL,
          recorded_at INTEGER NOT NULL, received_at INTEGER NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('gps')),
          PRIMARY KEY(user_id, point_id)
        );
        INSERT INTO locations_rebuilt
          SELECT point_id, user_id, shift_id, lat, lng, accuracy, speed, heading, battery, recorded_at, received_at, source
          FROM locations WHERE source='gps';
        DROP TABLE locations;
        ALTER TABLE locations_rebuilt RENAME TO locations;
        CREATE INDEX IF NOT EXISTS locations_user_time ON locations(user_id, recorded_at);
        CREATE INDEX IF NOT EXISTS locations_recorded ON locations(recorded_at);
      `);
    }
    // A filed collection must outlive the account that filed it. SQLite cannot alter a foreign
    // key in place, so the table is rebuilt: ids and every column are preserved. Row ids stay the
    // same, which matters because office_receipts_v1.request_json names them.
    const collectionSql = String(this.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='field_collections_v1'")?.sql || '');
    if (collectionSql.includes('field_collections_v1') && /rep_id[^,]*ON DELETE CASCADE/.test(collectionSql)) {
      this.db.exec(`
        CREATE TABLE field_collections_v1_rebuilt (
          id TEXT PRIMARY KEY,
          customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          rep_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
          rep_name TEXT NOT NULL,
          amount_piasters INTEGER NOT NULL CHECK(amount_piasters > 0),
          note TEXT NOT NULL DEFAULT '',
          receipt_image TEXT,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
          decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          decided_by_name TEXT NOT NULL DEFAULT '',
          decision_reason TEXT NOT NULL DEFAULT '',
          decided_at INTEGER,
          receipt_id TEXT,
          created_at INTEGER NOT NULL
        );
        INSERT INTO field_collections_v1_rebuilt
          SELECT id, customer_id, rep_id, rep_name, amount_piasters, note, receipt_image, status,
                 decided_by, decided_by_name, decision_reason, decided_at, receipt_id, created_at
          FROM field_collections_v1;
        DROP TABLE field_collections_v1;
        ALTER TABLE field_collections_v1_rebuilt RENAME TO field_collections_v1;
        CREATE INDEX IF NOT EXISTS field_collections_rep ON field_collections_v1(rep_id, created_at);
        CREATE INDEX IF NOT EXISTS field_collections_status ON field_collections_v1(status, created_at);
      `);
    }
    // What produced each movement. Added after the fact because kind alone cannot answer it: a
    // sale writes out with a free-text note saying so, and a hand-balanced shelf writes the same
    // out with whatever the operator typed — so the corrections screen had no way to show a
    // manual write-down, and the office could not tell «sold» from «somebody dropped the count».
    //
    // The backfill reads the notes this server has actually written. Anything unrecognised becomes
    // 'unknown' rather than 'manual': guessing that an old row was hand-entered would put a
    // plausible-looking entry on a screen where the office reviews losses.
    const movementColumns = new Set(this.all('PRAGMA table_info(inventory_movements)').map(column => column.name));
    if (movementColumns.size && !movementColumns.has('source')) {
      this.db.exec(`
        ALTER TABLE inventory_movements ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown';
        UPDATE inventory_movements SET source = CASE
          WHEN kind = 'opening' THEN 'opening'
          WHEN kind = 'count' THEN 'count'
          WHEN kind = 'supplier_return' THEN 'supplier_return'
          WHEN kind = 'transfer' THEN 'transfer'
          WHEN kind = 'sale' THEN 'sale'
          WHEN kind = 'out' AND note LIKE 'صرف للفاتورة رقم %' THEN 'sale'
          WHEN kind = 'in' AND note LIKE 'مرتجع تالف لـ%' THEN 'sale_correction'
          WHEN kind = 'in' AND note LIKE '% لـ% - مرجع التصحيح %' THEN 'sale_correction'
          WHEN kind = 'in' AND note LIKE 'تشغيلة %' THEN 'lot_receipt'
          WHEN kind = 'in' THEN 'in'
          WHEN kind = 'out' THEN 'unknown'
          ELSE 'unknown'
        END;
      `);
      this.run("INSERT OR IGNORE INTO inventory_migrations(name) VALUES ('movement_source_v1')");
      // The rebuild below recreates the table from an explicit column list; now that the list has a
      // new member, a database that needs both must not lose what this block just filled in.
    }
    // Stocktakes, their corrections and supplier returns are ordinary inventory movements so they
    // appear in the same warehouse history, but the original table's CHECK allowed four kinds only.
    // Rebuilding is the only way to widen a CHECK in SQLite; ids and every column are preserved.
    const movementSql = String(this.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='inventory_movements'")?.sql || '');
    if (!movementSql.includes("'supplier_return'")) {
      this.db.exec(`
        CREATE TABLE inventory_movements_rebuilt (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('opening','in','out','transfer','count','adjust','supplier_return')),
          product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
          from_warehouse_id TEXT REFERENCES warehouses(id) ON DELETE RESTRICT,
          to_warehouse_id TEXT REFERENCES warehouses(id) ON DELETE RESTRICT,
          milli_qty INTEGER NOT NULL CHECK(milli_qty >= 0), note TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT 'unknown',
          actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          actor_name TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        -- The column list is explicit, so it must name the new column too: an INSERT with fewer
        -- values than the table has columns fails here rather than shifting anything.
        INSERT INTO inventory_movements_rebuilt(id, kind, product_id, from_warehouse_id, to_warehouse_id, milli_qty, note, source, actor_id, actor_name, created_at)
          SELECT id, kind, product_id, from_warehouse_id, to_warehouse_id, milli_qty, note,
            COALESCE(source, 'unknown'), actor_id, actor_name, created_at
          FROM inventory_movements;
        DROP TABLE inventory_movements;
        ALTER TABLE inventory_movements_rebuilt RENAME TO inventory_movements;
        CREATE INDEX IF NOT EXISTS inventory_movements_time ON inventory_movements(created_at DESC);
      `);
    }
    // A customer list cannot safely combine OFFSET pages across assignment/name changes.
    this.db.exec(`CREATE TABLE IF NOT EXISTS customers_revision_v1 (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO customers_revision_v1(id,revision) VALUES(1,0);
      CREATE TRIGGER IF NOT EXISTS customers_revision_insert_v1 AFTER INSERT ON customers BEGIN UPDATE customers_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS customers_revision_update_v1 AFTER UPDATE ON customers BEGIN UPDATE customers_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS customers_revision_delete_v1 AFTER DELETE ON customers BEGIN UPDATE customers_revision_v1 SET revision=revision+1 WHERE id=1; END;
      -- The customer projection also includes visit counts and names from these joined tables.
      -- Only invalidate on fields that affect the projection, not last_seen on every GPS batch.
      CREATE TRIGGER IF NOT EXISTS customers_revision_visit_insert_v1 AFTER INSERT ON visits WHEN NEW.customer_id IS NOT NULL BEGIN UPDATE customers_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS customers_revision_visit_delete_v1 AFTER DELETE ON visits WHEN OLD.customer_id IS NOT NULL BEGIN UPDATE customers_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS customers_revision_visit_update_v1 AFTER UPDATE OF customer_id,status,checked_in_at ON visits
        WHEN (OLD.customer_id IS NOT NULL OR NEW.customer_id IS NOT NULL) AND (OLD.customer_id IS NOT NEW.customer_id OR OLD.status IS NOT NEW.status OR OLD.checked_in_at IS NOT NEW.checked_in_at)
        BEGIN UPDATE customers_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS customers_revision_rep_update_v1 AFTER UPDATE OF name,color ON users
        WHEN (OLD.name IS NOT NEW.name OR OLD.color IS NOT NEW.color) AND EXISTS(SELECT 1 FROM customers WHERE rep_id=NEW.id)
        BEGIN UPDATE customers_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS customers_revision_tier_update_v1 AFTER UPDATE OF name ON price_tiers
        WHEN OLD.name IS NOT NEW.name AND EXISTS(SELECT 1 FROM customers WHERE price_tier_id=NEW.id)
        BEGIN UPDATE customers_revision_v1 SET revision=revision+1 WHERE id=1; END;`);
    // Detect concurrent catalogue changes while a client assembles multiple pages.
    this.db.exec(`CREATE TABLE IF NOT EXISTS products_revision_v1 (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO products_revision_v1(id,revision) VALUES(1,0);
      CREATE TRIGGER IF NOT EXISTS products_revision_insert_v1 AFTER INSERT ON products BEGIN UPDATE products_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS products_revision_update_v1 AFTER UPDATE ON products BEGIN UPDATE products_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS products_revision_delete_v1 AFTER DELETE ON products BEGIN UPDATE products_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS product_prices_revision_insert_v1 AFTER INSERT ON product_prices BEGIN UPDATE products_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS product_prices_revision_update_v1 AFTER UPDATE ON product_prices BEGIN UPDATE products_revision_v1 SET revision=revision+1 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS product_prices_revision_delete_v1 AFTER DELETE ON product_prices BEGIN UPDATE products_revision_v1 SET revision=revision+1 WHERE id=1; END;`);
    // Preserve the original point for safe duplicate checks even when the stored timestamp was
    // adjusted for clock skew. Old points have no fingerprint and are checked conservatively.
    this.db.exec(`CREATE TABLE IF NOT EXISTS location_requests_v1 (
      user_id TEXT NOT NULL, point_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      PRIMARY KEY(user_id,point_id),
      FOREIGN KEY(user_id,point_id) REFERENCES locations(user_id,point_id) ON DELETE CASCADE
    )`);
    // Every representative used to be created with the same default colour, so the live map
    // drew identical pins for the whole team. Give each one its own colour once; an explicit
    // colour is never touched, and the second run finds nothing to do.
    // The reserved row for deleted accounts is not an engineer: counting it would make two engineers
    // on a fresh installation look like a shared-colour team and get recoloured for no reason.
    const repColors = this.all("SELECT id, color FROM users WHERE role='rep' AND id<>? ORDER BY created_at, id", DELETED_REP_ID);
    const shared = repColors.filter(rep => String(rep.color || '').toLowerCase() === DEFAULT_REP_COLOR).length;
    if (shared > 1) {
      const palette = ['#28745b', '#1f6feb', '#b8611a', '#7a3ea8', '#0f766e', '#b02a37', '#3f6212', '#a16207'];
      let index = 0;
      for (const rep of repColors) {
        if (String(rep.color || '').toLowerCase() !== DEFAULT_REP_COLOR) continue;
        this.run('UPDATE users SET color=? WHERE id=?', palette[index % palette.length], rep.id);
        index += 1;
      }
    }
    // Lightweight migrations for international/enterprise requirements
    for (const migration of [
      { table:'shifts', column:'device_id', sql:"ALTER TABLE shifts ADD COLUMN device_id TEXT NOT NULL DEFAULT ''" },
      { table:'shifts', column:'device_name', sql:"ALTER TABLE shifts ADD COLUMN device_name TEXT NOT NULL DEFAULT ''" },
      { table:'shifts', column:'start_lat', sql:'ALTER TABLE shifts ADD COLUMN start_lat REAL' },
      { table:'shifts', column:'start_lng', sql:'ALTER TABLE shifts ADD COLUMN start_lng REAL' },
      { table:'shifts', column:'start_accuracy', sql:'ALTER TABLE shifts ADD COLUMN start_accuracy REAL' },
      // Where the customer actually is, so a check-in can be compared with it.
      //
      // A visit recorded the engineer's position and nothing else, so «وصل للعميل» could be pressed
      // from anywhere — there was no coordinate to compare against and no way for the office to see
      // that the visit happened a city away. Null is normal and stays normal: most customers were
      // entered before this column existed, and the office decides when to fill it in.
      { table:'customers', column:'lat', sql:'ALTER TABLE customers ADD COLUMN lat REAL' },
      { table:'customers', column:'lng', sql:'ALTER TABLE customers ADD COLUMN lng REAL' },
      // A per-account second factor. The installation-wide ADMIN_TOTP_SECRET still works as a
      // fallback for the one account that predates this, but a secret shared by an installation is a
      // secret every operator who reads the environment file holds.
      { table:'users', column:'totp_secret', sql:"ALTER TABLE users ADD COLUMN totp_secret TEXT NOT NULL DEFAULT ''" },
      { table:'users', column:'totp_confirmed_at', sql:"ALTER TABLE users ADD COLUMN totp_confirmed_at INTEGER" },
      // The time-step a code was last accepted for. A TOTP code is valid for one whole step (and
      // `verifyTotp` accepts the step either side, so about ninety seconds). Without this, a code
      // read over somebody's shoulder — or off a screen — signed in twice, and `confirm` could be
      // replayed the same way. Storing the step rather than the code makes the check O(1) and
      // survives the code being different digits for the same step.
      { table:'users', column:'totp_last_step', sql:'ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0' },
      { table:'users', column:'oauth_provider', sql:"ALTER TABLE users ADD COLUMN oauth_provider TEXT NOT NULL DEFAULT ''" },
      { table:'users', column:'oauth_subject', sql:"ALTER TABLE users ADD COLUMN oauth_subject TEXT NOT NULL DEFAULT ''" },
      { table:'users', column:'approval_status', sql:"ALTER TABLE users ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'approved'" },
      { table:'users', column:'device_id', sql:"ALTER TABLE users ADD COLUMN device_id TEXT NOT NULL DEFAULT ''" },
      { table:'users', column:'access_scope', sql:"ALTER TABLE users ADD COLUMN access_scope TEXT NOT NULL DEFAULT 'full' CHECK(access_scope IN ('full','warehouse'))" },
      // «أقل من ١٠٠» was the same number for a 100 kg sack, 100 bottles and 100 tonnes. Each item
      // now carries its own reorder point, in thousandths of its unit; null keeps the old default
      // so an untouched catalogue behaves exactly as before.
      { table:'products', column:'min_milli_qty', sql:'ALTER TABLE products ADD COLUMN min_milli_qty INTEGER' },
      // The running average purchase cost per one unit, in thousandths of a piaster, so a cheap unit
      // bought in bulk does not round to zero. Null means «no purchase has ever been priced», which
      // is a different fact from «it costs nothing» — the margin screen must say which one it sees
      // rather than printing a 100% profit on a product nobody has ever bought.
      { table:'products', column:'avg_cost_milli_piasters', sql:'ALTER TABLE products ADD COLUMN avg_cost_milli_piasters INTEGER' },
      // Cash, transfer or cheque. Nullable with no default: the receipts already on file were
      // recorded before the office asked the question, and a null means «not recorded», not «cash».
      { table:'office_receipts_v1', column:'method', sql:"ALTER TABLE office_receipts_v1 ADD COLUMN method TEXT CHECK(method IS NULL OR method IN ('cash','transfer','cheque'))" },
      // Requests recorded before the replay check existed have no stored payload; the empty default
      // keeps them readable, and a replay of them is treated as a conflict rather than a duplicate.
      { table:'stocktakes_v1', column:'request_json', sql:"ALTER TABLE stocktakes_v1 ADD COLUMN request_json TEXT NOT NULL DEFAULT ''" },
      { table:'supplier_returns_v1', column:'request_json', sql:"ALTER TABLE supplier_returns_v1 ADD COLUMN request_json TEXT NOT NULL DEFAULT ''" },
      // Rejections filed before the reason was stored on the request itself: the audit row is the
      // only copy, so the column starts empty and the screen just shows nothing rather than a lie.
      { table:'field_collections_v1', column:'decision_reason', sql:"ALTER TABLE field_collections_v1 ADD COLUMN decision_reason TEXT NOT NULL DEFAULT ''" },
      { table:'visits', column:'auto_closed', sql:'ALTER TABLE visits ADD COLUMN auto_closed INTEGER NOT NULL DEFAULT 0' },
      { table:'visits', column:'recorded_offline', sql:'ALTER TABLE visits ADD COLUMN recorded_offline INTEGER NOT NULL DEFAULT 0' },
      { table:'visits', column:'customer_id', sql:'ALTER TABLE visits ADD COLUMN customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL' },
      // How far the check-in was from the customer's own coordinate, in metres, when the customer has
      // one. Recorded, never enforced: a mall and a farm gate can share a coordinate.
      { table:'visits', column:'arrival_distance_m', sql:'ALTER TABLE visits ADD COLUMN arrival_distance_m INTEGER' },
      // The buyer type a customer is quoted at. Nullable, and null means «nobody decided yet» rather
      // than «جملة by default»: an order for such a customer is priced by hand.
      { table:'customers', column:'price_tier_id', sql:'ALTER TABLE customers ADD COLUMN price_tier_id TEXT REFERENCES price_tiers(id) ON DELETE SET NULL' },
    ]) {
      const columns = new Set(this.all(`PRAGMA table_info(${migration.table})`).map(column => String(column.name)));
      if (columns.has(migration.column)) continue;
      try {
        this.db.exec(migration.sql);
      } catch (error) {
        this.db.close();
        throw new Error(`تعذر ترقية قاعدة البيانات: فشل إضافة ${migration.table}.${migration.column}. راجع النسخة الاحتياطية وأصلح المخطط قبل تشغيل السيرفر.`, { cause:error });
      }
      if (!this.all(`PRAGMA table_info(${migration.table})`).some(column => String(column.name) === migration.column)) {
        this.db.close();
        throw new Error(`تعذر ترقية قاعدة البيانات: عمود ${migration.table}.${migration.column} غير موجود بعد محاولة الترقية.`);
      }
    }
    // Some old installations have an unrelated table called orders. Do not alter it; the existing
    // schema diagnostics explain how to repair it. Only migrate our own recognizable order schema.
    const orderColumns = new Set(this.all('PRAGMA table_info(orders)').map(column => String(column.name)));
    const ownOrderShape = ['id','user_id','customer_id','visit_id','status','notes','recorded_offline','created_at','updated_at','sent_at','priced_by'].every(column => orderColumns.has(column));
    if (ownOrderShape && !orderColumns.has('recommendation')) {
      this.db.exec("ALTER TABLE orders ADD COLUMN recommendation TEXT NOT NULL DEFAULT ''");
    }
    if (ownOrderShape) {
      try { this.preserveOrdersOnAccountDeletion(); } catch (error) { this.db.close(); throw error; }
    }
    if (!this.all('PRAGMA table_info(users)').some(column => column.name === 'access_scope')) {
      throw new Error('تعذر إضافة صلاحيات حساب المخازن؛ السيرفر لن يعمل قبل إصلاح قاعدة البيانات.');
    }
    // Older databases can contain an unrelated stock_movements table. Preserve it untouched.
    // Only the previous version of this inventory feature has these exact columns; its movements
    // can be copied once into the separate ledger without assuming old signed entries are balances.
    const oldMovementColumns = new Set(this.all('PRAGMA table_info(stock_movements)').map(column => column.name));
    const inventoryColumns = ['id','kind','product_id','from_warehouse_id','to_warehouse_id','milli_qty','note','actor_id','actor_name','created_at'];
    if (inventoryColumns.every(column => oldMovementColumns.has(column)) && !this.get("SELECT 1 FROM inventory_migrations WHERE name='copy_v1_movements'")) {
      this.transaction(() => {
        this.db.exec(`INSERT INTO inventory_movements (${inventoryColumns.join(',')}) SELECT ${inventoryColumns.join(',')} FROM stock_movements`);
        this.run("INSERT INTO inventory_migrations(name) VALUES ('copy_v1_movements')");
      });
    }
    // Backfill still-retained office deletions before any cleanup can remove their audit rows.
    // Repeat safely at startup, including after a previous interrupted startup. JSON is guarded
    // because old/imported audit metadata may be malformed or not contain a string report ID.
    this.transaction(() => {
      this.db.exec(`INSERT OR IGNORE INTO report_deletion_guards(action,id_digest)
        SELECT action, report_id_digest(CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.reportId') END)
        FROM audit_log WHERE action IN ('report.delete','daily_report.delete')
          AND CASE WHEN json_valid(metadata) THEN json_type(metadata,'$.reportId') END='text'`);
    });
    // Assign pre-existing test/legacy sales in their recorded order, atomically and only once.
    // BEGIN IMMEDIATE also serializes startup with another process writing confirmed sales.
    this.transaction(() => {
      this.db.exec(`INSERT INTO office_invoice_numbers_v1(sale_id)
        SELECT s.id FROM office_sales_v1 s WHERE NOT EXISTS
        (SELECT 1 FROM office_invoice_numbers_v1 n WHERE n.sale_id=s.id)
        ORDER BY s.created_at,s.rowid`);
    });
    this.ensureIndexes();
    try {this.ensureProductPacks();} catch (error) {this.db.close();throw error;}
    this.checkCatalogueLinks();

    // The check is made here, at seeding time, and not from a flag read before the schema block ran: an
    // installation whose boot died between creating this table and filling it has to end up with a list
    // the next time it comes up.
    if (options.seedDefaultPriceTiers !== false && !this.get('SELECT 1 AS x FROM price_tiers LIMIT 1')) {
      const now = Date.now();
      for (const [position, name] of DEFAULT_PRICE_TIERS.entries()) {
        this.run('INSERT INTO price_tiers(id,name,position,created_at,updated_at) VALUES (?,?,?,?,?)', randomUUID(), name, position, now, now);
      }
    }
  }
  /**
   * Every index that touches a column a migration may still be adding, or a table an old installation
   * can already own under the same name with a different shape.
   *
   * Two failures, one rule: the index is asked for after the migrations, and only when the columns it
   * needs are actually there. On a database that already had the table, the CREATE above is skipped, so
   * a column that arrives with an ALTER does not exist when the schema block runs — and an installation
   * that once ran an abandoned version of this file owns a table with the right name and the wrong
   * columns. In both cases SQLite refuses the index, and a refusal inside this constructor is not a
   * warning somebody notices: it is a server that never starts. So the mismatch is logged with the
   * column it is about, and the installation keeps serving.
   */
  /** Rebuild the recognized legacy orders schema atomically; child tables keep their references. */
  private preserveOrdersOnAccountDeletion() {
    this.db.exec('PRAGMA foreign_keys=OFF');
    try {
      this.transaction(() => {
        const columns = this.all('PRAGMA table_info(orders)');
        const user = columns.find(c => c.name === 'user_id');
        const fk = this.all('PRAGMA foreign_key_list(orders)').find(f => f.from === 'user_id');
        if (!user || !fk || fk.table !== 'users') throw new Error('Cannot safely migrate the orders account reference.');
        if (Number(user.notnull) !== 0 || String(fk.on_delete).toUpperCase() !== 'SET NULL') {
          const original = String(this.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='orders'")?.sql ?? '');
          const columnPattern = /user_id\s+TEXT\s+NOT NULL\s+REFERENCES\s+users\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i;
          const namePattern = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`\[]?orders["`\]]?/i;
          if (!columnPattern.test(original) || !namePattern.test(original)) throw new Error('Unknown orders schema: refusing unsafe migration.');
          const before = this.all('PRAGMA foreign_key_check').map(r => JSON.stringify(r)).sort().join('\n');
          const objects = this.all("SELECT sql FROM sqlite_master WHERE tbl_name='orders' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name").map(r => String(r.sql));
          this.db.exec(original.replace(namePattern, 'CREATE TABLE orders_preserve_migration_v1').replace(columnPattern, 'user_id TEXT REFERENCES users(id) ON DELETE SET NULL'));
          this.db.exec('INSERT INTO orders_preserve_migration_v1 SELECT * FROM orders');
          this.db.exec('DROP TABLE orders; ALTER TABLE orders_preserve_migration_v1 RENAME TO orders');
          for (const sql of objects) this.db.exec(sql);
          const after = this.all('PRAGMA foreign_key_check').map(r => JSON.stringify(r)).sort().join('\n');
          if (before !== after) throw new Error('Orders migration would change foreign key integrity.');
        }
        if (!this.all('PRAGMA table_info(orders)').some(c => c.name === 'rep_name_snapshot')) {
          this.db.exec("ALTER TABLE orders ADD COLUMN rep_name_snapshot TEXT NOT NULL DEFAULT ''");
        }
      });
    } finally { this.db.exec('PRAGMA foreign_keys=ON'); }
  }
  private ensureIndexes() {
    const defs: Array<{ table: string; index: string; stmt: string; needs: string[] }> = [
      { table: 'visits', index: 'visits_customer', stmt: 'CREATE INDEX IF NOT EXISTS visits_customer ON visits(customer_id)', needs: ['customer_id'] },
      { table: 'locations', index: 'locations_shift', stmt: 'CREATE INDEX IF NOT EXISTS locations_shift ON locations(shift_id)', needs: ['shift_id'] },
      { table: 'price_tiers', index: 'price_tiers_name', stmt: 'CREATE UNIQUE INDEX IF NOT EXISTS price_tiers_name ON price_tiers(name COLLATE NOCASE)', needs: ['name'] },
      { table: 'price_tiers', index: 'price_tiers_active', stmt: 'CREATE INDEX IF NOT EXISTS price_tiers_active ON price_tiers(active, position)', needs: ['active', 'position'] },
      { table: 'products', index: 'products_active_category', stmt: 'CREATE INDEX IF NOT EXISTS products_active_category ON products(active, category, name COLLATE NOCASE)', needs: ['active', 'category', 'name'] },
      { table: 'product_prices', index: 'product_prices_tier', stmt: 'CREATE INDEX IF NOT EXISTS product_prices_tier ON product_prices(tier_id, price)', needs: ['tier_id', 'price'] },
      { table: 'orders', index: 'orders_rep_time', stmt: 'CREATE INDEX IF NOT EXISTS orders_rep_time ON orders(user_id, created_at)', needs: ['user_id', 'created_at'] },
      // These live here rather than in the schema block because the table is rebuilt by a startup
      // migration: an older database without `rep_id` must reach that migration instead of aborting.
      { table: 'field_collections_v1', index: 'field_collections_rep', stmt: 'CREATE INDEX IF NOT EXISTS field_collections_rep ON field_collections_v1(rep_id, created_at)', needs: ['rep_id', 'created_at'] },
      { table: 'field_collections_v1', index: 'field_collections_status', stmt: 'CREATE INDEX IF NOT EXISTS field_collections_status ON field_collections_v1(status, created_at)', needs: ['status', 'created_at'] },
      { table: 'field_collections_v1', index: 'field_collections_receipt', stmt: 'CREATE UNIQUE INDEX IF NOT EXISTS field_collections_receipt ON field_collections_v1(receipt_id) WHERE receipt_id IS NOT NULL', needs: ['receipt_id'] },
      { table: 'orders', index: 'orders_customer_time', stmt: 'CREATE INDEX IF NOT EXISTS orders_customer_time ON orders(customer_id, created_at)', needs: ['customer_id', 'created_at'] },
      { table: 'orders', index: 'orders_visit', stmt: 'CREATE INDEX IF NOT EXISTS orders_visit ON orders(visit_id)', needs: ['visit_id'] },
      // The badge on the manager's dashboard is exactly «what is still waiting for the team», so the
      // queue is an index of its own rather than a scan over every order the company ever wrote.
      { table: 'orders', index: 'orders_queue', stmt: 'CREATE INDEX IF NOT EXISTS orders_queue ON orders(created_at) WHERE status = \'sent\'', needs: ['status', 'created_at'] },
      // Unique on the item, not merely on the pair with position: see the note above the table.
      { table: 'order_lines', index: 'order_lines_item', stmt: 'CREATE UNIQUE INDEX IF NOT EXISTS order_lines_item ON order_lines(order_id, product_id)', needs: ['order_id', 'product_id'] },
      { table: 'order_lines', index: 'order_lines_position', stmt: 'CREATE UNIQUE INDEX IF NOT EXISTS order_lines_position ON order_lines(order_id, position)', needs: ['order_id', 'position'] },
      // What the delete guard on `products` counts, one row per line — without it, deleting an item walks
      // the whole lines table and the office waits on a spinner to be told no.
      { table: 'order_lines', index: 'order_lines_product_ref', stmt: 'CREATE INDEX IF NOT EXISTS order_lines_product_ref ON order_lines(product_id)', needs: ['product_id'] },
    ];
    for (const def of defs) {
      const shape = new Set((this.all(`PRAGMA table_info(${def.table})`) as Array<Record<string, any>>).map(col => String(col.name)));
      const missing = def.needs.filter(column => !shape.has(column));
      if (missing.length) {
        // Loud on purpose: a missing index is a slow lookup, but a table whose columns are not the ones
        // this file expects means the data below is being read with the wrong assumptions.
        console.error(`[db] skipped index ${def.index}: table ${def.table} does not have ${missing.join(', ')} — this database holds an older shape of that table.`);
        continue;
      }
      try { this.db.exec(def.stmt); } catch (error) {
        console.error(`[db] could not create index ${def.index}:`, error);
      }
    }
  }
  /** Upgrade the old (name, unit) rule atomically; never rewrite products, prices or balances. */
  private ensureProductPacks() {
    const columns = new Set(this.all('PRAGMA table_info(products)').map(column => String(column.name)));
    if (!['id','name','unit','unit_size'].every(column => columns.has(column))) return;
    this.transaction(() => {
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS products_name_unit_size ON products(name COLLATE NOCASE, unit COLLATE NOCASE, unit_size COLLATE NOCASE);
        DROP INDEX IF EXISTS products_name_unit;
        CREATE TRIGGER IF NOT EXISTS products_pack_insert BEFORE INSERT ON products
        WHEN EXISTS (SELECT 1 FROM products p WHERE p.name=NEW.name COLLATE NOCASE AND p.unit=NEW.unit COLLATE NOCASE
          AND (trim(p.unit_size)='' OR trim(NEW.unit_size)='' OR p.unit_size=NEW.unit_size COLLATE NOCASE))
        BEGIN SELECT RAISE(ABORT,'PRODUCT_PACK_CONFLICT'); END;
        CREATE TRIGGER IF NOT EXISTS products_pack_update BEFORE UPDATE OF name,unit,unit_size ON products
        WHEN EXISTS (SELECT 1 FROM products p WHERE p.id<>NEW.id AND p.name=NEW.name COLLATE NOCASE AND p.unit=NEW.unit COLLATE NOCASE
          AND (trim(p.unit_size)='' OR trim(NEW.unit_size)='' OR p.unit_size=NEW.unit_size COLLATE NOCASE))
        BEGIN SELECT RAISE(ABORT,'PRODUCT_PACK_CONFLICT'); END;
      `);
    });
  }
  /**
   * The one catalogue fault that no data shows and no boot fails on: a price table whose parent moved.
   *
   * Renaming a table drags every child's REFERENCES clause with it, which is how an installation that was
   * put back by hand ends up with product_prices pointing at products_legacy_rejected_batch. Every read
   * of the list works, so nothing looks wrong — until the first price is saved, and the office is told
   * «FOREIGN KEY constraint failed» about a table nobody has seen in months. Saying it here, once, in the
   * sentence that names the script that fixes it, is the difference between a boot log and a support call.
   */
  private checkCatalogueLinks() {
    const links: Array<[table: string, column: string, parent: string, about: string]> = [
      ['product_prices', 'product_id', 'products', 'الأصناف ما تتسعّرش على القاعدة دي'],
      ['product_prices', 'tier_id', 'price_tiers', 'الأصناف ما تتسعّرش على القاعدة دي'],
      // The order tables are newer than this guard, and the fault costs more here: a line whose parent
      // moved is a promise the office can open in the list and cannot price.
      ['order_lines', 'order_id', 'orders', 'الطلبيات ما تتقفلش على القاعدة دي'],
      ['order_lines', 'product_id', 'products', 'الطلبيات ما تتسعّرش على القاعدة دي'],
      ['orders', 'customer_id', 'customers', 'الطلبيات ما تركبش على عميل القاعدة دي'],
      ['orders', 'visit_id', 'visits', 'الطلبيات ما تركبش على زيارة القاعدة دي'],
    ];
    for (const [table, column, parent, about] of links) {
      const columns = new Set((this.all(`PRAGMA table_info(${table})`) as Array<Record<string, any>>).map(col => String(col.name)));
      // No such column means the table itself is an older shape, which ensureIndexes has already reported
      // by name; two warnings for one fact teach the operator to ignore both.
      if (!columns.has(column)) continue;
      const link = (this.all(`PRAGMA foreign_key_list(${table})`) as Array<Record<string, any>>)
        .find(fk => String(fk.from) === column);
      const target = link ? String(link.table).replace(/^["`]/, '').replace(/["`]$/, '') : '';
      if (target !== parent) {
        console.error(`[db] ${table}.${column} references ${target || 'nothing'} instead of ${parent} — ${about}. شغّل: node scripts/repair-legacy-catalogue.mjs`);
      }
    }
  }
  get(sql: string, ...params: any[]): Row | undefined { return this.prepared(sql).get(...params) as Row | undefined; }
  /**
   * Does this table have this column?
   *
   * Two routers used to ask `PRAGMA table_info(...)` themselves, once per process, to decide whether
   * a legacy column existed. Describing the schema is the store's job: a reader of `sales.ts` should
   * not have to know that `warehouses` grew an `updated_at` in a migration, and every new caller that
   * asks itself is another place that can ask the wrong table.
   */
  /** Does this table exist at all? Used for tables a migration replaced rather than altered. */
  hasTable(table: string): boolean {
    return !!this.get("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?", table);
  }
  hasColumn(table: string, column: string): boolean { return this.columns(table).has(column); }
  /** Every column of a table, for the migrations that rebuild one and must copy what is there. */
  /**
   * Which tables declare a foreign key into `parent`, with the column that points at it.
   *
   * `PRAGMA foreign_key_list` takes no bound parameter, so the table name has to be interpolated —
   * which is why this lives next to `hasTable`/`columns` and quotes the identifier rather than
   * letting callers build the statement themselves. Every caller feeds it a name read from
   * `sqlite_master`, never from a request, and the quoting is the second belt.
   */
  /**
   * How much room the data takes, and where it went.
   *
   * A receipt photo is up to 400 KB and lives in a column, so the database grows by megabytes per
   * week of field work — and the backup grows with it. Nothing here is a defect; the point is that an
   * operator can see the curve before a disk fills, instead of finding out from a failed write.
   *
   * `page_count * page_size` is the file's real size, including free pages a VACUUM would reclaim, so
   * the free figure is reported separately rather than subtracted silently.
   */
  storage(): { bytes: number; freeBytes: number; tables: Array<{ table: string; rows: number }> } {
    const pageCount = Number(this.get('PRAGMA page_count')?.page_count ?? 0);
    const pageSize = Number(this.get('PRAGMA page_size')?.page_size ?? 0);
    const freePages = Number(this.get('PRAGMA freelist_count')?.freelist_count ?? 0);
    const names = this.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name") as Array<{ name: string }>;
    const tables: Array<{ table: string; rows: number }> = [];
    for (const { name } of names) {
      // Counting is exact and cheap for the sizes this database reaches; an estimate would hide the
      // table that is actually growing.
      const quoted = `"${name.replace(/"/g, '""')}"`;
      tables.push({ table: name, rows: Number(this.get(`SELECT COUNT(*) AS c FROM ${quoted}`)?.c ?? 0) });
    }
    return { bytes: pageCount * pageSize, freeBytes: freePages * pageSize, tables: tables.sort((a, b) => b.rows - a.rows) };
  }

  /**
   * المساحة الفاضية على القرص اللي الملف عليه — السؤال التاني اللي بيتلخبط مع `freeBytes`.
   *
   * `freeBytes` صفحة حرة جوه الملف نفسه؛ الرقم ده هو الباقي في القرص كله. لو الاتنين اتقرأوا
   * كأنهم حاجة واحدة، الشاشة تقول «فيه مساحة» والكتابة تفشل بعدها بساعة.
   *
   * `null` لما الملف في الذاكرة (الاختبارات) أو لما النظام ما يسمحش بالاستعلام — الغياب أصدق من
   * صفر مزوّر بيوحي بامتلاء الديسك.
   */
  diskFreeBytes(): number | null {
    if (this.path === ':memory:') return null;
    try {
      const stat = statfsSync(dirname(this.path));
      return Number(stat.bavail) * Number(stat.bsize);
    } catch { return null; }
  }

  referencedBy(parent: string): Array<{ table: string; column: string }> {
    const tables = this.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'") as Array<{ name: string }>;
    const found: Array<{ table: string; column: string }> = [];
    for (const { name } of tables) {
      if (name === parent) continue;
      const quoted = `"${name.replace(/"/g, '""')}"`;
      for (const fk of this.all(`PRAGMA foreign_key_list(${quoted})`) as Array<Record<string, any>>) {
        if (String(fk.table) === parent) found.push({ table: name, column: String(fk.from) });
      }
    }
    return found;
  }

  columns(table: string): Set<string> {
    // Identifiers cannot be parameterised; the name is validated against the live schema first, so
    // the only value that reaches the SQL is one SQLite has just reported as a real table.
    if (!this.hasTable(table)) return new Set();
    // `PRAGMA table_info(?)` does not accept a bound parameter, so the name is doubled-quoted after
    // the check above has already established it is a real table in this database.
    return new Set(this.all(`PRAGMA table_info(${JSON.stringify(table)})`).map(row => String(row.name)));
  }
  /**
   * Compiled statements, kept between calls.
   *
   * `prepare` parses and plans the SQL every time it is called. The location batch, the overview and
   * the KPI rollup run the same handful of statements thousands of times a day, and each paid for a
   * parse it had already paid for. The cache is bounded and keyed by the exact SQL text, so a
   * statement is either the same statement or a different key — never a mismatch.
   */
  private statements = new Map<string, StatementSync>();
  private prepared(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (statement) return statement;
    // A long-running installation sees many distinct SQL texts (report filters, range queries).
    // Clearing wholesale is cheap here: the statements are re-prepared on the next call.
    if (this.statements.size >= 512) this.statements.clear();
    statement = this.db.prepare(sql);
    this.statements.set(sql, statement);
    return statement;
  }
  all(sql: string, ...params: any[]): Row[] { return this.prepared(sql).all(...params) as Row[]; }
  run(sql: string, ...params: any[]) { return this.prepared(sql).run(...params); }
  /** Depth of nested `transaction` calls on this connection; 0 means no transaction is open. */
  private depth = 0;
  transaction(fn: () => void) {
    // Nested calls used to run `BEGIN IMMEDIATE` a second time, which SQLite rejects — and the
    // rejection aborted the caller's work with a message about a transaction it never mentioned.
    // The inner call now becomes a SAVEPOINT: it can roll back its own work without discarding the
    // outer transaction, which is what a helper that is sometimes called inside one expects.
    if (this.depth > 0) {
      const savepoint = `sp_${this.depth}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      this.depth++;
      try {
        fn();
        this.db.exec(`RELEASE ${savepoint}`);
      } catch (e) {
        // A failed rollback must not leave the connection believing it is nested: the outer
        // `finally` resets to 0 only when the outermost call unwinds.
        try { this.db.exec(`ROLLBACK TO ${savepoint}`); this.db.exec(`RELEASE ${savepoint}`); }
        catch { this.depth = 0; throw e; }
        throw e;
      } finally { this.depth--; }
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try { fn(); this.db.exec('COMMIT'); }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
    finally { this.depth = 0; }
  }
  /**
   * A consistent read that does not take the write lock.
   *
   * `BEGIN IMMEDIATE` reserves the write lock up front, which is right for a write (it fails fast
   * instead of discovering the conflict at COMMIT) and wrong for a GET: a statement view took the
   * same lock as a sale, so a busy installation serialised reads behind writes for no reason.
   * `BEGIN DEFERRED` gives the reader a stable snapshot — every statement inside sees the same
   * database — while writers carry on.
   */
  readTransaction<T>(fn: () => T): T {
    /*
     * Never a second `BEGIN`.
     *
     * `transaction` already handles being called from inside another `transaction` by turning the
     * inner one into a SAVEPOINT. This method did not, and the failure was worse than an error: a
     * helper that opened a read transaction inside a write transaction issued `BEGIN DEFERRED`
     * inside an open transaction, which SQLite rejects, and the throw escaped through the caller's
     * code as «cannot start a transaction within a transaction» — with the outer work already half
     * written. Read inside a write transaction, the caller is already in one and gets its snapshot
     * for free, so there is nothing to open.
     */
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN DEFERRED');
    this.depth = 1;
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
    finally { this.depth = 0; }
  }
  audit(userId: string, action: string, metadata: object = {}) {
    this.run('INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES (?,?,?,?)', userId, action, Date.now(), JSON.stringify(metadata));
  }
  cleanup(retentionDays: number) {
    try { this.sweep(retentionDays); }
    finally { this.onSweep?.(); }
  }
  /**
   * Shrink the file back down to the rows that are actually in it.
   *
   * Guarded on purpose: below the threshold the rewrite costs more than the disk it returns, and
   * an in-memory database has no file to shrink. `freeBytes` counts the pages the sweep emptied,
   * so a database with nothing deleted is left alone instead of being rewritten hour after hour.
   */
  reclaim(minimumFreeBytes = 32 * 1024 * 1024): boolean {
    if (this.path === ':memory:') return false;
    const { freeBytes } = this.storage();
    if (freeBytes < minimumFreeBytes) return false;
    // `VACUUM` cannot run inside a transaction, and this call is deliberately outside one.
    this.db.exec('VACUUM');
    /*
     * Then hand the write-ahead log back too. On its own `VACUUM` rewrites the main file and
     * leaves the -wal holding every page it moved — measured at 20.6 MB main + 20.7 MB wal with
     * the table already empty. Without this the reclaim merely moves the bloat from one file to
     * the next, and the disk is exactly as full as before. `TRUNCATE` is the checkpoint mode that
     * also shrinks the file, not just the pages inside it.
     */
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return true;
  }
  private sweep(retentionDays: number) {
    const cutoff = Date.now() - retentionDays * 86400000;
    this.run('DELETE FROM locations WHERE recorded_at < ?', cutoff);
    this.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
    // An exchanged ID token can never be valid again once it is two days old (the providers issue
    // them for about an hour), so its fingerprint has no further use. Without this the table grows
    // by one row per sign-in forever.
    this.run('DELETE FROM oauth_consumed_tokens_v1 WHERE issued_at < ?', Date.now() - 2 * 86400000);
    /*
     * Audit history mostly outlives the retention window on purpose: it is the record of who changed
     * what, and the office needs it long after the operational rows are gone. But two kinds of row
     * copied personal data into it — `shift.start` carried the engineer's coordinates and handset,
     * and `shift.idle_report` carried the free-text reason he typed — and neither had any cutoff, so
     * that data was kept forever and survived the deletion of the account. Those two actions are
     * operational, not financial: the shift and the justification are already recorded in tables the
     * sweep empties, and the trail only needs to remember that the event happened.
     *
     * Rows written before this change are cleared here rather than deleted: the fact that the shift
     * started, and when, is still evidence, and deleting the row would lose that too. The metadata is
     * emptied, which is what makes the old data stop existing.
     */
    for (const action of AUDIT_PERSONAL_METADATA_ACTIONS) {
      this.run(`UPDATE audit_log SET metadata='{}' WHERE action=? AND metadata<>'{}' AND created_at < ?`, action, cutoff);
    }
    this.run('DELETE FROM mock_location_events WHERE created_at < ?', cutoff);
    this.run('DELETE FROM shifts WHERE ended_at IS NOT NULL AND ended_at < ? AND NOT EXISTS (SELECT 1 FROM locations WHERE locations.shift_id = shifts.id)', cutoff);
    /*
     * A report that carries money is a financial record, not a location trail.
     *
     * The field-collection screen is retired (`FIELD_COLLECTION_DISABLED`), but the rows it wrote are
     * still read as money in three places: the monthly register's «مبالغ ميدانية قديمة», the
     * engineer's performance card, and the per-rep KPI row. Sweeping them on RETENTION_DAYS made a
     * month's collections shrink to zero in the register thirty days after it was filed — the money
     * was never refunded, it just stopped being counted. The register is what the company files; a
     * receipt does not expire because the GPS trail beside it did.
     *
     * Everything else in this table is operational and still goes: a note, an expense, a visit
     * report with no amount follows the retention window as before.
     */
    this.run("DELETE FROM reports WHERE created_at < ? AND (type<>'collection' OR amount IS NULL OR amount=0)", cutoff);
    this.run('DELETE FROM daily_reports WHERE created_at < ?', cutoff);
    this.run('DELETE FROM visits WHERE created_at < ?', cutoff);
    // Stillness justifications carry a GPS fix and a free-text reason, so they are covered by
    // the same retention window the privacy policy promises. They used to be kept forever.
    this.run('DELETE FROM idle_reports WHERE created_at < ?', cutoff);
    // An app that is killed (or a phone that dies) never sends "stop shift", so a shift could
    // stay open for days: the manager saw an engineer "in the field" at 3 a.m. and the phone
    // kept re-attaching to a shift from last week. A shift with no fixes for a day is over.
    // The lookup is scoped to the shift itself. Asking for the representative's newest fix at all
    // meant a shift from last week was never closed as long as the same person still drove on a
    // newer one: the manager kept seeing an engineer "in the field" on the old shift, and the app
    // kept re-attaching to it. A shift's own last fix (or its start) is what decides it is over.
    const staleBefore = Date.now() - STALE_SHIFT_MS;
    this.run(`UPDATE shifts SET ended_at = MAX(started_at, COALESCE(
        (SELECT MAX(recorded_at) FROM locations WHERE locations.shift_id = shifts.id), started_at))
      WHERE ended_at IS NULL AND started_at < ?
        AND COALESCE((SELECT MAX(recorded_at) FROM locations WHERE locations.shift_id = shifts.id), started_at) < ?`,
    staleBefore, staleBefore);
    // A visit left open when the app was killed (or the phone died) blocked the next check-in
    // with "لديك زيارة مفتوحة" and kept a stopwatch running for days on both screens. Close it
    // and mark it as automatic, but leave checkout time and duration NULL: the server cannot
    // know when the engineer actually left, and a fabricated zero looks like a measured visit.
    // The KPI average also excludes these rows (`auto_closed`).
    // A visit is opened inside a shift and can only be closed by one, so a visit still open for
    // an account with no open shift is over: its shift was closed (by the rule above, by another
    // device, or by the engineer's own stop that never reached the server). Waiting for the
    // 18-hour clock left it open — and therefore invisible on the "today" screen while it kept
    // blocking the next check-in with "لديك زيارة مفتوحة" — for a whole working day.
    this.run(`UPDATE visits SET status='closed', auto_closed=1,
        checked_out_at = NULL, duration_seconds = NULL,
        outcome = CASE WHEN TRIM(COALESCE(outcome,''))='' THEN ? ELSE outcome END
      WHERE status='open' AND (checked_in_at < ?
        OR NOT EXISTS (SELECT 1 FROM shifts s WHERE s.user_id = visits.user_id AND s.ended_at IS NULL))`,
    AUTO_CLOSED_OUTCOME, staleBefore);
  }
  close() { this.db.close(); }
}
