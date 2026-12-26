// Uses no account, credential, network, filesystem backup or production data.
// Check the record classes reported by production against a disposable DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { PostgresStore } from '../../server/postgresStore.js';
import { retentionReport } from '../../server/retentionReport.js';
import { sweepPrivacy } from '../../server/privacyRetention.js';
import { reviewRestore } from './restore-review.mjs';

const now = Date.UTC(2026, 11, 26);
const ago = days => now - days * 86400000;
function storeFor(db) {
  const query = (sql, args) => sql.trim().startsWith('CREATE') ? db.exec(sql) : db.query(sql, args);
  return new PostgresStore({ query, connect: async () => ({ query, release() {} }) });
}

function input(rows) {
  return {
    admin: rows, early: { signups: rows.earlyAccessSignups, deliveries: rows.earlyAccessDeliveries },
    users: new Map(rows.users.map(u => [u.userId, u])), clubs: new Map(rows.clubs.map(c => [c.clubId, c])),
    mail: rows.mailEntries, results: rows.results, season: rows.rankedSeason,
    deletionRequests: rows.accountDeletionRequests, transactions: rows.providerTransactions,
  };
}

test('same history ID must not conceal a superseded record on restore', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await storeFor(db).load();
  const changes = [
    ['mail_entries', 'mail_id', { body: 'fixture-private' }],
    ['results', 'result_id', { players: [{ displayName: 'fixture-private' }] }],
    ['early_access_deliveries', 'delivery_id', { status: 'queued' }],
    ['invite_codes', 'invite_id', { disabledAt: null }],
    ['admin_audit', 'audit_id', { note: 'fixture-private' }],
    ['bans', 'ban_id', { expiresAt: 789 }],
    ['clubs', 'club_id', { announcements: [{ id: 'announcement', body: 'fixture-private' }] }],
  ];
  for (const [table, key] of changes) {
    const data = table === 'clubs' ? { announcements: [{ id: 'announcement' }] } : { status: 'closed' };
    await db.query(`INSERT INTO golf9_${table} (${key}, data) VALUES ('same-id', $1::jsonb)`, [JSON.stringify(data)]);
  }
  const prior = await PGlite.create({ loadDataDir: await db.dumpDataDir() });
  t.after(() => prior.close());
  assert.equal((await reviewRestore(prior, db)).status, 'MANUAL_REVIEW');
  for (const [table, , data] of changes) {
    await t.test(table, async () => {
      await prior.query('BEGIN');
      try {
        const result = await prior.query(`UPDATE golf9_${table} SET data = $1::jsonb`, [JSON.stringify(data)]);
        assert.equal(result.affectedRows, 1);
        const report = await reviewRestore(prior, db);
        assert.equal(report.status, 'HOLD');
        assert.equal(report.counts?.staleHistory, 1);
        assert.doesNotMatch(JSON.stringify(report), /same-id|fixture-private/);
      } finally {
        await prior.query('ROLLBACK');
      }
    });
  }
  assert.equal((await reviewRestore(prior, db)).status, 'MANUAL_REVIEW');
});

test('expired access and case history cannot silently reappear from a pre-cleanup copy', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const store = storeFor(db);
  const rows = await store.load();
  const live = { expiresAt: now + 1 };
  rows.adminSessions.push({ token: 'synthetic-expired', expiresAt: now }, { token: 'synthetic-live', ...live });
  rows.accountDeletionRequests.push({ requestId: 'used', usedAt: now, ...live }, { requestId: 'active', ...live });
  rows.providerTransactions.push({ requestId: 'old', status: 'failed', ...live },
    { requestId: 'current', status: 'pending', ...live });
  rows.supportTickets.push({ ticketId: 'removed', accountErased: true, updatedAt: ago(365) },
    { ticketId: 'retained', accountErased: true, updatedAt: ago(365) + 1 });
  await store.save(rows);
  const prior = await PGlite.create({ loadDataDir: await db.dumpDataDir() });
  t.after(() => prior.close());
  const state = await store.load();
  const view = input(state);
  const report = retentionReport(view, now, {});
  assert.deepEqual(report.changes, { adminSessions: 1, deletionRequests: 1, transactions: 1, cases: 1 });
  assert.equal((await reviewRestore(prior, db)).status, 'MANUAL_REVIEW');
  const run = sweepPrivacy(view, now, { PRIVACY_RETENTION_MODE: 'enforce' });
  assert.deepEqual(run.summary.changes, report.changes);
  await store.save(state, null, run.disposal);
  const fresh = await store.load();
  assert.deepEqual(fresh.adminSessions, [rows.adminSessions[1]]);
  assert.deepEqual(fresh.accountDeletionRequests, [rows.accountDeletionRequests[1]]);
  assert.deepEqual(fresh.providerTransactions, [rows.providerTransactions[1]]);
  assert.deepEqual(fresh.supportTickets, [rows.supportTickets[1]]);
  assert.equal(retentionReport(input(fresh), now, {}).eligible, 0);
  const held = await reviewRestore(prior, db);
  assert.equal(held.status, 'HOLD');
  assert.equal(held.counts?.staleHistory, 3);
  assert.equal(held.counts?.staleCases, 1);
  assert.doesNotMatch(JSON.stringify(held), /synthetic-|removed|retained/);
});

test('nine cleanup categories: report, isolated save, independent reload and repeat', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const store = storeFor(db);
  const rows = await store.load();
  const recent = ago(30) + 1;
  const old = ago(90);
  rows.users.push({
    userId: 'active', currency: { coins: 3700 },
    knownDevices: [{ deviceHash: 'obsolete', lastSeenAt: ago(30) }, { deviceHash: 'current', lastSeenAt: recent }],
    pushNotifications: { tokens: [], lastKeys: { turn: 'old-dedupe' } },
  }, {
    userId: 'other', pushNotifications: { tokens: [{ token: 'ExpoPushToken[fixture]', updatedAt: now }], lastKeys: { turn: 'new' } },
  });
  rows.adminRecoveryRequests.push({ requestId: 'spent', usedAt: now }, { requestId: 'live', expiresAt: now + 1 });
  rows.earlyAccessSignups.push({
    emailHash: 'fixture', signupId: 'optout', updatedAt: now,
    consentStatus: 'unsubscribed', unsubscribedAt: now,
    consentHistory: [{ type: 'confirmed', at: ago(30), ipHash: 'obsolete' }, { type: 'unsubscribed', at: now }],
  });
  rows.supportTickets.push({ ticketId: 'old', status: 'closed', closedAt: old },
    { ticketId: 'new', status: 'closed', closedAt: old + 1 });
  rows.inviteCodes.push({ inviteId: 'unused', disabledAt: ago(30) }, { inviteId: 'busy', disabledAt: ago(30) });
  rows.earlyAccessDeliveries.push({ deliveryId: 'local-only', status: 'queued', inviteId: 'busy', updatedAt: now });
  rows.mailEntries.push({ mailId: 'old', createdAt: old },
    { mailId: 'reward', createdAt: old, attachments: [{ coins: 50 }], expiresAt: now + 1 });
  rows.clubs.push({ clubId: 'one', announcements: [{ id: 'old', createdAt: old }, { id: 'new', createdAt: old + 1 }] });
  rows.results.push({ resultId: 'old', matchType: 'casual', completedAt: old },
    { resultId: 'new', matchType: 'casual', completedAt: old + 1 });
  await store.save(rows);
  const persisted = await store.load();
  const view = input(persisted);
  const baseline = structuredClone(persisted);
  const report = retentionReport(view, now, {});
  assert.deepEqual(report.changes, { devices: 1, pushKeys: 1, recovery: 1, networkHints: 1, cases: 1,
    invites: 1, mail: 1, announcements: 1, matches: 1 });
  assert.deepEqual(report.review, { unclaimed: 1 });
  assert.deepEqual(report, sweepPrivacy(view, now, {}).summary);
  assert.equal(retentionReport(view, now, { PRIVACY_RETENTION_MODE: 'enforce' }).mode, 'blocked');
  assert.deepEqual(persisted, baseline);
  const prior = await PGlite.create({ loadDataDir: await db.dumpDataDir() });
  t.after(() => prior.close());
  assert.equal((await reviewRestore(prior, db)).status, 'MANUAL_REVIEW');
  const run = sweepPrivacy(view, now, { PRIVACY_RETENTION_MODE: 'enforce' });
  assert.deepEqual(run.summary.changes, report.changes);
  await store.save(persisted, null, run.disposal);
  const fresh = await storeFor(db).load();
  const again = input(fresh);
  assert.equal(retentionReport(again, now, {}).eligible, 0);
  assert.equal(sweepPrivacy(again, now, { PRIVACY_RETENTION_MODE: 'enforce' }).changed, false);
  assert.equal(again.users.size, 2);
  assert.deepEqual(again.users.get('active').currency, { coins: 3700 });
  assert.deepEqual(again.users.get('active').knownDevices, [{ deviceHash: 'current', lastSeenAt: recent }]);
  assert.deepEqual(again.users.get('active').pushNotifications.lastKeys, {});
  assert.deepEqual(again.users.get('other'), baseline.users.find(u => u.userId === 'other'));
  assert.deepEqual(fresh.adminRecoveryRequests.map(r => r.requestId), ['live']);
  assert.deepEqual(fresh.earlyAccessSignups[0].consentHistory, [{ type: 'confirmed', at: ago(30) }, { type: 'unsubscribed', at: now }]);
  assert.equal(fresh.earlyAccessSignups[0].consentStatus, 'unsubscribed');
  assert.equal(fresh.earlyAccessSignups[0].updatedAt, now);
  assert.deepEqual(fresh.supportTickets.map(r => r.ticketId), ['new']);
  assert.deepEqual(fresh.inviteCodes.map(r => r.inviteId), ['busy']);
  assert.deepEqual(fresh.mailEntries.map(r => r.mailId), ['reward']);
  assert.deepEqual(fresh.clubs[0].announcements.map(r => r.id), ['new']);
  assert.deepEqual(fresh.results.map(r => r.resultId), ['new']);
  const held = await reviewRestore(prior, db);
  assert.equal(held.status, 'HOLD');
  assert.deepEqual(held.counts, {
    missingPlayers: 0, staleSessions: 0, legacyCases: 0, staleCases: 1, staleSignups: 1,
    activationLinks: 0, staleHistory: 7,
  });
});
