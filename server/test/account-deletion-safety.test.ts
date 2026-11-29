import assert from 'node:assert/strict';
import test from 'node:test';
import { deleteAccountAfterSync } from '../../mobile/src/accountDeletion.js';

test('deletion requests follow a successful empty sync', async () => {
  const calls: string[] = [];
  await deleteAccountAfterSync({
    sync: async () => { calls.push('sync'); return { pending: 0 }; },
    erase: async () => { calls.push('erase'); },
    after: async () => { calls.push('after'); },
  });
  assert.deepEqual(calls, ['sync', 'erase', 'after']);
});

test('pending, other owner, unreadable storage, and invalid counts block deletion by default', async () => {
  for (const sync of [
    async () => ({ pending: 3 }),
    async () => ({ pending: 1, blockedByOwner: true }),
    async () => ({ pending: NaN }),
    async (): Promise<{pending: number}> => { throw new Error('storage failure'); },
  ]) {
    let deleted = false;
    await assert.rejects(deleteAccountAfterSync({ sync, erase: async () => { deleted = true; }, after: async () => {} }));
    assert.equal(deleted, false);
  }
});

test('explicit override allows deletion without clearing pending data', async () => {
  const data = ['other-user', 'rejected'];
  await deleteAccountAfterSync({
    sync: async () => ({ pending: data.length, blockedByOwner: true }),
    allowUnverified: true,
    erase: async () => { data.push('arrived-during-request'); },
    after: async () => {},
  });
  assert.deepEqual(data, ['other-user', 'rejected', 'arrived-during-request']);
});

test('an uncertain request does not run success cleanup or retry', async () => {
  let attempts = 0, after = false;
  await assert.rejects(deleteAccountAfterSync({ sync: async () => ({pending: 0}), erase: async () => { attempts++; throw Error('network'); }, after: async () => { after = true; } }));
  assert.equal(attempts, 1); assert.equal(after, false);
});
