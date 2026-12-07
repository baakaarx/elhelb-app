/** The SQLite schema is shared with node:sqlite tests; startup never prunes queued work. */
export function initializeNativeOutbox(db: {
  execSync(sql: string): unknown;
  getAllSync<T>(sql: string): T[];
}): void {
  db.execSync(`CREATE TABLE IF NOT EXISTS outbox (
    key TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    rejected INTEGER NOT NULL DEFAULT 0,
    rejected_code TEXT
  )`);
  const columns = db.getAllSync<{name:string}>('PRAGMA table_info(outbox)');
  if (!columns.some(column => column.name === 'rejected')) {
    try { db.execSync('ALTER TABLE outbox ADD COLUMN rejected INTEGER NOT NULL DEFAULT 0'); }
    catch (error) {
      // A background task and foreground may upgrade concurrently. Ignore only a completed
      // migration by the other connection; do not hide a disk or database failure.
      if (!db.getAllSync<{name:string}>('PRAGMA table_info(outbox)').some(column => column.name === 'rejected')) throw error;
    }
  }
  /*
   * Why a point was refused, not just that it was.
   *
   * The server has always answered with a reason — outside the shift, a speed no vehicle could
   * reach, a pinned provider, a point whose clock is ahead — and the phone kept only the count. The
   * engineer then read «نقطة لم يقبلها السيرفر» and had nothing to act on: the three causes need
   * three different responses, and one of them (a shifted clock) is fixed in the phone's settings in
   * ten seconds. Storing the code turns a dead end into an instruction.
   */
  if (!columns.some(column => column.name === 'rejected_code')) {
    try { db.execSync('ALTER TABLE outbox ADD COLUMN rejected_code TEXT'); }
    catch (error) {
      if (!db.getAllSync<{name:string}>('PRAGMA table_info(outbox)').some(column => column.name === 'rejected_code')) throw error;
    }
  }
  db.execSync('CREATE TABLE IF NOT EXISTS outbox_metadata (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
  db.execSync('CREATE INDEX IF NOT EXISTS outbox_pending_location ON outbox(kind,rejected,created_at)');
}

export function nativeLocationReplaySql(includeRejected: boolean): string {
  return `SELECT key,kind,payload,created_at,attempts,rejected,rejected_code FROM outbox WHERE kind='location' ${includeRejected ? '' : 'AND rejected=0'} ORDER BY ${includeRejected ? 'attempts, ' : ''}created_at, rowid LIMIT ?`;
}
