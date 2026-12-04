import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';

test('طابور الويب يحفظ البيانات القديمة والتغييرات المتزامنة بين تبويبين', async ({ page, context }) => {
  const second = await context.newPage();
  await Promise.all([page.goto('/'), second.goto('/')]);
  const moduleUrl = '/@fs' + resolve('mobile/src/queue.web.ts');
  await page.evaluate(() => localStorage.setItem('mandoub.outbox', JSON.stringify([{key:'legacy',kind:'report',payload:'{"id":"legacy"}',createdAt:1,attempts:0}])));
  const write = (p: typeof page, prefix: string) => p.evaluate(async ({ moduleUrl, prefix }) => {
    const { createQueue } = await import(/* @vite-ignore */ moduleUrl);
    const queue = await createQueue();
    await Promise.all(Array.from({ length: 50 }, (_, i) => queue.add('report', { id: `${prefix}-${i}` })));
    await queue.bump('legacy');
  }, { moduleUrl, prefix });
  await Promise.all([write(page,'a'),write(second,'b')]);
  // Both writers await their last write, but the browser persists the final localStorage set
  // asynchronously from the page's point of view. Reading once and asserting immediately is how
  // this test failed on CI with 100 of 101: a 20ms gap, not a lost write. Poll for the invariant
  // instead of racing it — and when it does fail, say which keys are missing.
  await expect.poll(async () => (await read()).length, { timeout: 5000 })
    .toBe(101);
  const saved = await read();
  const keys = new Set(saved.map((x: {key:string}) => x.key));
  const missing = Array.from({ length: 50 }, (_, i) => [`a-${i}`,`b-${i}`]).flat().filter(k => !keys.has(k));
  // A lost write is a data-loss bug, so the message names what disappeared rather than a count.
  expect(missing, `صفوف ضاعت من الطابور: ${missing.join(', ')}`).toEqual([]);
  expect(keys.size).toBe(101);
  // Same read-after-write race as the length above: both tabs bump «legacy», so both increments
  // must land, and reading once can catch the second one still in flight. The invariant is two,
  // not «eventually more than one» — a lost bump is lost information.
  await expect.poll(async () => (await read()).find(x => x.key === 'legacy')?.attempts, { timeout: 5000 })
    .toBe(2);

  async function read() {
    return await page.evaluate(() => JSON.parse(localStorage.getItem('mandoub.outbox')!)) as Array<{key:string;attempts:number}>;
  }
});
