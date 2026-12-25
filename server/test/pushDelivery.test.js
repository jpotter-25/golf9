import assert from 'node:assert/strict';
import test from 'node:test';
import { TURN_DURATION } from '../../shared/rules.js';
import { pushExpiration, ROOM_INVITE_TTL_MS } from '../pushDelivery.js';

const now = Date.parse('2026-12-31T23:58:05.650Z');

test('push delivery rounds down to a valid turn or invite deadline, with a server cap', () => {
  for (const [type, cap] of [['turn', TURN_DURATION], ['roomInvite', ROOM_INVITE_TTL_MS]]) {
    assert.equal(pushExpiration(type, now + 5500, now), Math.floor((now + 5500) / 1000));
    assert.equal(pushExpiration(type, now + 86_400_000, now), Math.floor((now + cap) / 1000));
    for (const stale of [undefined, null, NaN, Infinity, '1234', now - 1, now, now + 50]) {
      assert.equal(pushExpiration(type, stale, now), null);
    }
  }
});

test('other pushes have finite windows, including UTC day and year rollover', () => {
  const midnight = Date.parse('2027-01-01T00:00:00Z');
  assert.equal(pushExpiration('dailyBonus', undefined, now), midnight / 1000);
  assert.equal(pushExpiration('dailyBonus', undefined, midnight), midnight / 1000 + 86400);
  assert.equal(pushExpiration('autoplay', undefined, now), Math.floor((now + TURN_DURATION) / 1000));
  for (const type of ['mail', 'custom', 'friendRequest']) {
    assert.equal(pushExpiration(type, undefined, now), Math.floor(now / 1000) + 86400);
  }
  assert.equal(pushExpiration('unknown', undefined, now), null);
});
