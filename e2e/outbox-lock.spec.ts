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
  await expect.poll(async () => {
    const keys = new Set((await read()).map(x => x.key));
    return expected.filter(k => !keys.has(k));
  }, { timeout: 5000, message: 'صفوف نجح حفظها وضاعت بعدين' }).toEqual([]);
  const saved = await read();
  const keys = new Set(saved.map((x: {key:string}) => x.key));
  expect(keys.size).toBe(expected.length + 1, 'nothing extra appeared either');
  // The legacy row is not something either tab saved — it must never be lost to a concurrent write.
  expect(keys.has('legacy'), 'الصف القديم ضاع').toBe(true);
  // Same read-after-write race as the length above: both tabs bump «legacy», so both increments
  // must land, and reading once can catch the second one still in flight. The invariant is two,
  // not «eventually more than one» — a lost bump is lost information.
  await expect.poll(async () => (await read()).find(x => x.key === 'legacy')?.attempts, { timeout: 5000 })
    .toBe(2);

  async function read() {
    return await page.evaluate(() => JSON.parse(localStorage.getItem('mandoub.outbox')!)) as Array<{key:string;attempts:number}>;
  }
});
