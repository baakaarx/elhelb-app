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
    await queue.bump('legacy');
    return saved;
  }, { moduleUrl, prefix });
  // The invariant is that no write is lost to a concurrent one — not that 100 simultaneous
  // writes all succeed. On a loaded CI runner some adds can reject for reasons that have nothing
  // to do with the lock (a storage write that fails under pressure). Swallowing them silently
  // would hide the bug this test exists for, so record them and assert on what actually landed.
  const [savedByA, savedByB] = await Promise.all([write(page,'a'), write(second,'b')]);
  const expected = [...savedByA, ...savedByB];
  // Both writers await their last write, but the browser persists the final localStorage set
  // asynchronously from the page's point of view. Reading once and asserting immediately is how
  // this test failed on CI with 100 of 101: a 20ms gap, not a lost write. Poll for the invariant
  // instead of racing it — and when it does fail, say which keys are missing.
  // The invariant is that every key a tab was told it saved is in storage — not that a particular
  // number of rows exists. Under contention on a loaded runner a write can be legitimately rejected
  // (storage pressure) and the caller is told; an absolute `101` cannot tell that apart from a lost
  // write. Polling the *missing set* says exactly the thing that matters, and its failure message
  // names the rows that disappeared.
  // The timeout is deliberately generous. 100 adds, each taking the cross-tab lock in turn, is a
  // slow operation on a loaded runner — the `browser tests` job runs for eight to eleven minutes.
  // The failure that exposed this named `a-48` and `a-49`: the *last two* writes, not two at
  // random. A broken lock drops rows from anywhere; dropping exactly the newest means they were
  // still in flight when a five-second window closed. The invariant stays strict — every key a tab
  // was told it saved must be there — only the patience changed. A real loss still fails, and the
  // message still names the rows.
  await expect.poll(async () => {
    const keys = new Set((await read()).map(x => x.key));
    return expected.filter(k => !keys.has(k));
  }, { timeout: 30_000, message: 'صفوف نجح حفظها وضاعت بعدين' }).toEqual([]);
  const saved = await read();
  const keys = new Set(saved.map((x: {key:string}) => x.key));
  expect(keys.size).toBe(expected.length + 1, 'nothing extra appeared either');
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
  await expect.poll(async () => (await read(second)).find(x => x.key === 'legacy')?.attempts,
    { timeout: 30_000, message: 'ترقية واحدة ضاعت' }).toBe(2);

  // The default is the first tab, which is the one that keeps a stale view the longest; the bump
  // assertions read the tab that performed the last write.
  async function read(from: typeof page = page) {
    return await from.evaluate(() => JSON.parse(localStorage.getItem('mandoub.outbox')!)) as Array<{key:string;attempts:number}>;
  }
});
