import { test } from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWithdrawalJournal, mountedJournal } from '../withdrawalJournal.js';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ninebelow-journal-test-'));
  t.after(() => {
    for (const name of readdirSync(dir)) {
      assert.match(name, /^(?:\.ninebelow-(?:journal|witness)-v1|withdrawals-\d{4}-\d{2}-\d{2}\.jsonl)$/);
      unlinkSync(join(dir, name));
    }
    rmdirSync(dir);
  });
  return { PRIVACY_JOURNAL_DIR: dir, PRIVACY_OLDEST_BACKUP_DAYS: '89', SERVER_TOKEN_SECRET: 'fixture' };
}

test('missing mount pauses evidence, retry saves only keyed references, expiry respects backup age + 7d', t => {
  const env = setup(t);
  const dir = env.PRIVACY_JOURNAL_DIR;
  Object.assign(env, { PRIVACY_RETENTION_MODE: 'enforce', PRIVACY_JOURNAL_PRUNE: '1', PRIVACY_BACKUP_FLOOR_UTC: '2027-01-10' });
  const journal = createWithdrawalJournal(env);
  const at = Date.UTC(2027, 0, 2);
  journal.record('withdrawal', 'synthetic-signup', at);
  assert.equal(journal.status(), 'Review required');
  assert.throws(() => journal.read());
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(join(dir, '.ninebelow-journal-v1'), '', { flag: 'wx' });
  journal.maintain(at);
  const rows = journal.read();
  assert.equal(rows[0].kind, 'withdrawal');
  assert.ok(!JSON.stringify(rows).includes('synthetic-signup'));
  journal.maintain(at + 96 * 86400000);
  assert.equal(journal.read().length, 1);
  journal.maintain(at + 97 * 86400000);
  assert.deepEqual(journal.read(), []);
});

test('a missing hosted journal key reports a hold without blocking the primary opt-out', t => {
  const env = { ...setup(t), NODE_ENV: 'production', SERVER_TOKEN_SECRET: '' };
  const journal = createWithdrawalJournal(env);
  assert.doesNotThrow(() => journal.record('withdrawal', 'synthetic-signup', Date.now()));
  assert.equal(journal.status(), 'Review required');
  assert.deepEqual(readdirSync(env.PRIVACY_JOURNAL_DIR), []);
});

test('a readable witness cannot mask a read-only mount after restart', t => {
  const env = { ...setup(t), PRIVACY_BACKUP_FLOOR_UTC: '2026-08-06' };
  const at = Date.UTC(2026, 11, 24);
  writeFileSync(join(env.PRIVACY_JOURNAL_DIR, '.ninebelow-journal-v1'), '', { flag: 'wx' });
  const initial = createWithdrawalJournal(env);
  initial.record('signup', 'synthetic', at);
  initial.maintain(at);
  assert.equal(initial.status(), 'Configured');
  const restarted = createWithdrawalJournal(env);
  assert.equal(restarted.read().length, 1);
  const writes = t.mock.method(fs, 'writeFileSync', () => { throw new Error('Read only'); });
  restarted.maintain(at);
  assert.equal(restarted.status(), 'Review required');
  writes.mock.restore();
  restarted.maintain(at);
  assert.equal(restarted.status(), 'Configured');
  assert.deepEqual(restarted.read(), initial.read());
});

test('unbounded snapshots, report mode and missing approval retain the journal after restart', t => {
  const env = setup(t);
  const dir = env.PRIVACY_JOURNAL_DIR;
  writeFileSync(join(dir, '.ninebelow-journal-v1'), '', { flag: 'wx' });
  const at = Date.UTC(2026, 11, 24);
  const later = Date.UTC(2027, 11, 24);
  const writer = createWithdrawalJournal(env);
  assert.equal(writer.status(), 'Pending');
  assert.equal(writer.lastVerifiedAt(), null);
  writer.record('player', 'player-one', at);
  writer.maintain(at);
  assert.equal(writer.status(), 'Backup hold');
  assert.equal(writer.lastVerifiedAt(), at);
  const settings = { ...env, PRIVACY_RETENTION_MODE: 'enforce', PRIVACY_JOURNAL_PRUNE: '1' };
  for (const [floor, mode, prune, expected] of [
    [undefined, 'enforce', '1', 'Backup hold'],
    ['2030-01-01', 'enforce', '1', 'Backup hold'],
    ['2026-08-06', 'enforce', '1', 'Configured'],
    ['2027-11-01', 'report', '1', 'Configured'],
    ['2027-11-01', 'enforce', undefined, 'Configured'],
  ]) {
    const reader = createWithdrawalJournal({ ...settings, PRIVACY_BACKUP_FLOOR_UTC: floor,
      PRIVACY_RETENTION_MODE: mode, PRIVACY_JOURNAL_PRUNE: prune });
    reader.maintain(later);
    assert.equal(reader.status(), expected);
    assert.equal(reader.read().length, 1);
  }
  const otherKey = createWithdrawalJournal({ ...settings, SERVER_TOKEN_SECRET: 'different' });
  assert.throws(() => otherKey.read());
  otherKey.maintain(later);
  assert.equal(otherKey.status(), 'Review required');
  writeFileSync(join(dir, 'withdrawals-2027-01-01.jsonl'), '{', { flag: 'wx' });
  const corrupt = createWithdrawalJournal({ ...settings, PRIVACY_BACKUP_FLOOR_UTC: '2027-11-01' });
  corrupt.maintain(later);
  assert.equal(corrupt.status(), 'Review required');
  assert.equal(corrupt.lastVerifiedAt(), null);
  writer.maintain(later);
  assert.equal(writer.status(), 'Review required');
  assert.equal(writer.lastVerifiedAt(), at);
  assert.ok(readdirSync(dir).includes('withdrawals-2026-12-24.jsonl'));
});

test('Railway does not write to the image layer or silently replace a missing witness', t => {
  const env = setup(t);
  const withoutVolume = mountedJournal(env);
  withoutVolume.maintain();
  assert.equal(withoutVolume.status(), 'Review required');
  assert.deepEqual(readdirSync(env.PRIVACY_JOURNAL_DIR), []);
  writeFileSync(join(env.PRIVACY_JOURNAL_DIR, '.ninebelow-journal-v1'), '', { flag: 'wx' });
  const fresh = createWithdrawalJournal(env, () => true);
  fresh.maintain();
  assert.equal(fresh.continuity(), 'initialized');
  const next = createWithdrawalJournal(env, () => false);
  next.maintain();
  assert.equal(next.continuity(), 'reopened');
  assert.equal(next.status(), 'Backup hold');
  unlinkSync(join(env.PRIVACY_JOURNAL_DIR, '.ninebelow-witness-v1'));
  const broken = createWithdrawalJournal(env, () => false);
  broken.maintain();
  assert.equal(broken.status(), 'Review required');
  assert.throws(() => broken.read());
});
