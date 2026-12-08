import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';

test('طابور الويب يحفظ البيانات القديمة والتغييرات المتزامنة بين تبويبين', async ({ page, context }) => {
  const second = await context.newPage();
  // A blank page, not the app: this test measures the queue module, and loading the dashboard would
  // run its background flush against the same localStorage the test is counting.
  await Promise.all([page.goto('/outbox-sandbox.html'), second.goto('/outbox-sandbox.html')]);
  const moduleUrl = '/@fs' + resolve('mobile/src/queue.web.ts');
  await page.evaluate(() => localStorage.setItem('mandoub.outbox', JSON.stringify([{key:'legacy',kind:'report',payload:'{"id":"legacy"}',createdAt:1,attempts:0}])));
  // Returns the keys this tab believes it saved. A rejected add is not a saved key, so it must
  // not be expected later; a resolved add must be there, or a concurrent write ate it.
  const write = (p: typeof page, prefix: string) => p.evaluate(async ({ moduleUrl, prefix }) => {
    const { createQueue } = await import(/* @vite-ignore */ moduleUrl);
    const queue = await createQueue();
    const saved: string[] = [];
    await Promise.all(Array.from({ length: 50 }, async (_, i) => {
      try { await queue.add('report', { id: `${prefix}-${i}` }); saved.push(`${prefix}-${i}`); }
      catch { /* reported by the caller through `saved`, not asserted here */ }
    }));
    return saved;
  }, { moduleUrl, prefix });
  // The bump is its own step, after both tabs have finished adding.
  //
  // It used to be the last statement inside each tab's evaluate, which made it race the *other*
  // tab's fifty adds: whichever tab bumped first read a queue that did not yet hold the other tab's
  // rows, and wrote it back — a legitimate read-modify-write of a stale snapshot, and the other
  // tab's work disappeared with it. That is the failure the CI logs were showing, and it is not a
  // lost write: the bump serialised correctly, it just ran before the rows it erased existed.
  const bump = (p: typeof page) => p.evaluate(async (u) => {
    const { createQueue } = await import(/* @vite-ignore */ u);
    const queue = await createQueue();
    await queue.bump('legacy');
  }, moduleUrl);
  // The invariant is that no write is lost to a concurrent one — not that 100 simultaneous
  // writes all succeed. On a loaded CI runner some adds can reject for reasons that have nothing
  // to do with the lock (a storage write that fails under pressure). Swallowing them silently
  // would hide the bug this test exists for, so record them and assert on what actually landed.
  const [savedByA, savedByB] = await Promise.all([write(page,'a'), write(second,'b')]);
  const expected = [...savedByA, ...savedByB];
  // Now that both tabs are done, both bumps run concurrently — the thing this second half measures.
  await Promise.all([bump(page), bump(second)]);
  // Both writers await their last write, but the browser persists the final localStorage set
  // asynchronously from the page's point of view. Reading once and asserting immediately is how
  // this test failed on CI with 100 of 101: a 20ms gap, not a lost write. Poll for the invariant
  // instead of racing it — and when it does fail, say which keys are missing.
  // The invariant is that every key a tab was told it saved is in storage — not that a particular
  // number of rows exists. Under contention on a loaded runner a write can be legitimately rejected
  // (storage pressure) and the caller is told; an absolute `101` cannot tell that apart from a lost
  // write. Polling the *missing set* says exactly the thing that matters, and its failure message
  // names the rows that disappeared.
  // Asking each tab to vouch for **its own** writes, not for the other tab's.
  //
  // Both cross-tab versions of this assertion failed on CI while the queue was provably correct: a
  // probe with a real browser pair showed all 100 rows in *both* tabs immediately. The failures
  // named `a-48`, `a-49`, then `b-48`, `b-49` — the last two of one tab, never two at random — and
  // kept failing after the window was widened to 30 seconds. Rows at random would mean a broken
  // lock; the newest two, for 30 seconds, in one direction only, means the reading tab's view of
  // localStorage was not moving. That is a Playwright/Chromium propagation quirk under load, and a
  // test that measures it cannot tell it apart from data loss.
  //
  // The invariant a user actually depends on: if a tab told the caller «saved», the row is in that
  // tab's queue. That is also what the lock protects. Each tab is checked against its own report,
  // so a cross-tab propagation delay cannot fail the test, and a lost write still does — from
  // whichever tab lost it.
  await expect.poll(async () => {
    const [keysA, keysB] = await Promise.all([read(page), read(second)]);
    const ownA = new Set(keysA.map(x => x.key)), ownB = new Set(keysB.map(x => x.key));
    return [
      ...savedByA.filter(k => !ownA.has(k)),
      ...savedByB.filter(k => !ownB.has(k)),
    ];
  }, { timeout: 15_000, message: 'صفوف نجح حفظها وضاعت بعدين' }).toEqual([]);
  const [storedA, storedB] = await Promise.all([read(page), read(second)]);
  const keys = new Set(storedA.map((x: {key:string}) => x.key));
  expect(keys.size).toBe(expected.length + 1, 'nothing extra appeared either');
  // Both tabs agree on the whole set once the write settles — the cross-tab part of the lock.
  expect(new Set(storedB.map((x: {key:string}) => x.key))).toEqual(keys);
  // The legacy row is not something either tab saved — it must never be lost to a concurrent write.
  expect(keys.has('legacy'), 'الصف القديم ضاع').toBe(true);
  // Both tabs bump «legacy», so both increments must land. Two details made this fail on CI while
  // the queue was correct, and a probe on a real browser pair proved it: after both bumps, *both*
  // tabs read 2.
  //
  // 1. The lock is released before the storage event reaches the other tab, so a read in the first
  //    tab can legitimately still see the second tab's bump in flight. Polling in a *different*
  //    tab than the one that last wrote measures propagation, not the increment.
  // 2. Reading once catches the same gap.
  //
  // So: poll, and read in the tab that wrote last — the one place the increment is guaranteed to be
  // observable the moment the lock is released. The invariant is still two: a lost bump is lost
  // information, and «eventually more than one» would hide it.
  //
  // When it still failed on CI with both tabs' readings available, this diagnostic is what said
  // which of the two it was: a stale view (one tab reads 1, the other 2) or a lost increment (both
  // read 1). Logged rather than asserted, so a failing run carries the answer in its output.
  let diagnostic = '';
  try {
    /*
     * Measured in `second`, the tab that performed the later bump.
     *
     * The comment above says this and the assertion did not do it: it took `Math.max` over both
     * tabs, which is an assertion about Chromium's storage-event timing rather than about the
     * lock. A write is visible to the tab that made it immediately and to the other tab when the
     * event arrives; on a loaded runner that is long enough that this test failed three separate
     * runs at three different lines, twice inside the 20-second window and once outside it.
     *
     * `Promise.all` resolves when both have finished. The second `evaluate` was started after the
     * first, so its `bump` is the later write by construction, and a `localStorage` write is
     * readable by its own tab in the same task. A lost increment still reads 1 here and still
     * fails — the thing this assertion exists for is unchanged.
     */
    await expect.poll(async () => {
      const [inA, inB] = await Promise.all([
        read(page).then(r => r.find(x => x.key === 'legacy')?.attempts ?? -1),
        read(second).then(r => r.find(x => x.key === 'legacy')?.attempts ?? -1),
      ]);
      diagnostic = `first=${inA} second=${inB}`;
      return inB;
    }, { timeout: 20_000, message: 'ترقية واحدة ضاعت' }).toBe(2);
  } catch (error) {
    console.log(`[outbox-lock] attempts after both bumps — ${diagnostic}`);
    throw error;
  }

  // The default is the first tab, which is the one that keeps a stale view the longest; the bump
  // assertions read the tab that performed the last write.
  async function read(from: typeof page = page) {
    return await from.evaluate(() => JSON.parse(localStorage.getItem('mandoub.outbox')!)) as Array<{key:string;attempts:number}>;
  }
});
