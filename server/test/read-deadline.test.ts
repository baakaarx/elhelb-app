import assert from 'node:assert/strict';
import test from 'node:test';
import { readWithDeadline } from '../../mobile/src/readDeadline.js';

test('read deadline bounds even an operation that ignores abort', async () => {
  let signal: AbortSignal | undefined;
  await assert.rejects(readWithDeadline(s => { signal = s; return new Promise(() => {}); }, 15), /timed out/);
  assert.equal(signal?.aborted, true);
});

test('a fast read returns normally and does not abort later', async () => {
  let signal: AbortSignal | undefined;
  assert.equal(await readWithDeadline(async s => { signal = s; return 'ok'; }, 20), 'ok');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(signal?.aborted, false);
});

test('read deadline covers the response body, not just headers', async () => {
  await assert.rejects(readWithDeadline(async () => {
    await Promise.resolve(); // headers received
    return new Promise(() => {}); // body never ends
  }, 15), /timed out/);
});
