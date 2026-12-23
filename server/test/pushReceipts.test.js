import assert from 'node:assert/strict';
import test from 'node:test';
import { createPushReceipts, removeExpiredRegistration } from '../pushReceipts.js';

const minutes = n => n * 60_000;
const ticket = id => ({ status: 'ok', id });
const error = code => ({ status: 'error', details: { error: code }, message: 'private provider message' });

function fixture(request, capacity) {
  let clock = 0;
  const tokens = ['one', 'two', 'three'].map(token => ({ token, updatedAt: 1 }));
  const receipts = createPushReceipts({
    now: () => clock, request, capacity,
    invalidate: target => {
      assert.equal(target.userId, 'test-user');
      assert.equal(target.token, undefined);
      removeExpiredRegistration(tokens, target);
    },
  });
  return { ...receipts, tokens, at: minute => { clock = minutes(minute); } };
}

test('Expo acceptance is separate from provider acceptance and stale receipts cannot remove a renewed device', async () => {
  const f = fixture(async ids => {
    assert.deepEqual(ids, ['a', 'b']);
    return { a: ticket('a'), b: error('DeviceNotRegistered') };
  });
  f.track('test-user', f.tokens.slice(), [ticket('a'), ticket('b'), error('DeviceNotRegistered')]);
  assert.equal(f.tokens.length, 2);
  f.tokens[1].updatedAt++;
  f.at(14);
  await f.poll();
  assert.equal(f.health().pending, 2);
  assert.equal(f.health().accepted, 0);
  f.at(15);
  await f.poll();
  assert.deepEqual(f.tokens.map(t => t.token), ['one', 'two']);
  assert.deepEqual(f.health(), { accepted: 1, rejected: 0, unregistered: 2, pending: 0, warning: null });
});

test('credential and unknown provider errors are safe for health reporting and leave tokens intact', async () => {
  const f = fixture(async () => ({ a: error('MismatchSenderId') }));
  f.track('test-user', f.tokens.slice(), [ticket('a'), error('private provider message'), error('InvalidCredentials')]);
  assert.equal(f.health().warning, 'InvalidCredentials');
  f.at(15);
  await f.poll();
  assert.equal(f.health().warning, 'MismatchSenderId');
  assert.equal(f.health().rejected, 3);
  assert.equal(f.tokens.length, 3);
  assert.doesNotMatch(JSON.stringify(f.health()), /private|test-user|one|two/);
  f.at(75);
  assert.equal(f.health().warning, null);
  f.track('test-user', f.tokens, []);
  assert.equal(f.health().warning, 'PushRejected');
  f.sendFailed();
  assert.equal(f.health().warning, 'PushRequestFailed');
});

test('transient failures and absent receipts back off without resending, and expire after 24 hours', async () => {
  let calls = 0;
  const f = fixture(async () => {
    if (++calls === 1) throw new Error('private');
    return { a: error('DeviceNotRegistered') };
  });
  f.track('test-user', f.tokens.slice(0, 2), [ticket('a'), ticket('b')]);
  f.at(15);
  await f.poll();
  assert.equal(f.health().warning, 'ReceiptRequestFailed');
  f.at(19);
  await f.poll();
  assert.equal(calls, 1);
  f.at(20);
  await f.poll();
  assert.equal(f.health().warning, 'ReceiptMissing');
  assert.equal(f.health().pending, 1);
  assert.deepEqual(f.tokens.map(t => t.token), ['two', 'three']);
  f.at(24 * 60);
  await f.poll();
  assert.equal(f.health().pending, 0);
  assert.equal(f.health().warning, 'ReceiptExpired');
  assert.equal(calls, 2);
});

test('receipt queue is bounded, batches at most 1000 IDs and avoids overlapping polls', async () => {
  const sizes = [];
  const f = fixture(async ids => {
    sizes.push(ids.length);
    return Object.fromEntries(ids.map(id => [id, { status: 'ok' }]));
  }, 1001);
  for (let i = 0; i < 1002; i++) f.track('test-user', [f.tokens[0]], [ticket(String(i))]);
  assert.equal(f.health().warning, 'ReceiptCapacity');
  f.at(15);
  await Promise.all([f.poll(), f.poll()]);
  assert.deepEqual(sizes, [1000]);
  await f.poll();
  assert.deepEqual(sizes, [1000, 1]);
  assert.equal(f.health().accepted, 1001);
});
