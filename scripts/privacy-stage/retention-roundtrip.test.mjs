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

test('a new storage surface requires review even when both copies agree', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await storeFor(db).load();
  const prior = await PGlite.create({ loadDataDir: await db.dumpDataDir() });
  t.after(() => prior.close());
  for (const [name, sql, copies] of [
    ['extra table on both sides', 'CREATE TABLE golf9_new_contacts (email text)', [prior, db]],
    ['new column only in witness', 'ALTER TABLE golf9_users ADD COLUMN contact text', [db]],
    ['changed column type', 'ALTER TABLE golf9_users ALTER COLUMN user_id TYPE varchar', [prior]],
    ['empty table with no fields', 'CREATE TABLE golf9_empty ()', [prior]],
    ['missing field', 'ALTER TABLE golf9_users DROP COLUMN updated_at', [prior]],
    ['optional data', 'ALTER TABLE golf9_users ALTER COLUMN data DROP NOT NULL', [prior]],
    ['filtered records', 'ALTER TABLE golf9_users ENABLE ROW LEVEL SECURITY', [db]],
    ['unreviewed view', 'CREATE VIEW golf9_new_view AS SELECT user_id FROM golf9_users', [db]],
    ['shadow relation', 'CREATE TEMP TABLE golf9_users (LIKE public.golf9_users)', [db]],
    ['non-app table is irrelevant', 'CREATE TABLE unrelated (counter int)', [db]],
  ]) {
    await t.test(name, async () => {
      try {
        for (const copy of copies) {
          await copy.query('BEGIN');
          await copy.query(sql);
        }
        const result = await reviewRestore(prior, db);
        if (name === 'non-app table is irrelevant') assert.equal(result.reason, 'Independent journal comparison required');
        else assert.deepEqual(result, { status: 'HOLD', reason: 'Unreviewed storage schema' });
      } finally {
        for (const copy of copies) await copy.query('ROLLBACK');
      }
    });
  }
  assert.equal((await reviewRestore(prior, db)).reason, 'Independent journal comparison required');
});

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
    ['catalog_live', 'item_id', { artwork: 'fixture-private' }],
    ['catalog_draft', 'item_id', { createdBy: 'fixture-private' }],
    ['catalog_versions', 'version_id', { publishedBy: 'fixture-private' }],
    ['bans', 'ban_id', { expiresAt: 789 }],
    ['clubs', 'club_id', { announcements: [{ id: 'announcement', body: 'fixture-private' }] }],
  ];
  for (const [table, key] of changes) {
    const data = table === 'clubs' ? { announcements: [{ id: 'announcement' }] } : { status: 'closed' };
    await db.query(`INSERT INTO golf9_${table} (${key}, data) VALUES ('same-id', $1::jsonb)`, [JSON.stringify(data)]);
  }
  const prior = await PGlite.create({ loadDataDir: await db.dumpDataDir() });
  t.after(() => prior.close());
  assert.equal((await reviewRestore(prior, db)).reason, 'Independent journal comparison required');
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
  assert.equal((await reviewRestore(prior, db)).reason, 'Independent journal comparison required');
});

test('review compares private artwork by URL, format and bytes, ignoring routine save counters', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await storeFor(db).load();
  await db.query(`INSERT INTO golf9_catalog_assets (url, mime_type, content)
    VALUES ('fixture-private', 'image/png', decode('1100', 'hex'))`);
  const prior = await PGlite.create({ loadDataDir: await db.dumpDataDir() });
  t.after(() => prior.close());
  await prior.query(`INSERT INTO golf9_meta (key, value) VALUES ('stateRevision', '9')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  assert.equal((await reviewRestore(prior, db)).reason, 'Independent journal comparison required');
  for (const change of ["content = decode('1122', 'hex')", "mime_type = 'image/webp'", "url = 'fixture-new'"]) {
    await prior.query('BEGIN');
    try {
      await prior.query('UPDATE golf9_catalog_assets SET ' + change);
      const report = await reviewRestore(prior, db);
      assert.equal(report.status, 'HOLD');
      assert.equal(report.counts.staleHistory, 1);
      assert.deepEqual(report.laterOnly, change.startsWith('url') ? { history: 1 } : undefined);
      assert.doesNotMatch(JSON.stringify(report), /fixture-|image|1122|[a-f0-9]{64}/);
    } finally {
      await prior.query('ROLLBACK');
    }
  }
  await prior.query('DELETE FROM golf9_catalog_assets');
  assert.deepEqual((await reviewRestore(prior, db)).laterOnly, { history: 1 });
  assert.equal((await reviewRestore(db, prior)).counts.staleHistory, 1);
});

test('restore review catches superseded access, messaging rules and player references without disclosing them', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await storeFor(db).load();
  const records = [
    ['admins', 'admin_id', { disabledAt: 123, role: 'readOnly', mfaRecoveryCodeHashes: [] }],
    ['users', 'user_id', { displayName: 'current', passwordHash: 'current', salt: 'current' }],
    ['early_access_campaigns', 'campaign_id', { status: 'cancelled' }],
    ['clubs', 'club_id', { members: [], treasury: { donations: [] } }],
  ];
  for (const [table, key, data] of records) {
    await db.query(`INSERT INTO golf9_${table} (${key}, data) VALUES ('fixture-private', $1::jsonb)`, [JSON.stringify(data)]);
  }
  const settings = ['notificationConfig', 'earlyAccessConfig', 'releasePolicy', 'availabilityConfig',
    'rankedSeason', 'competitiveConfig', 'economyConfig', 'afkConfig', 'forfeitConfig', 'auditAnchor'];
  for (const key of settings) {
    await db.query(`INSERT INTO golf9_meta (key, value) VALUES ($1, '{"enabled":false}')`, [key]);
  }
  const prior = await PGlite.create({ loadDataDir: await db.dumpDataDir() });
  t.after(() => prior.close());
  const compare = () => reviewRestore(prior, db);
  assert.equal((await compare()).reason, 'Independent journal comparison required');
  const changes = [
    ['disabled staff account', 'admins', { disabledAt: null }],
    ['staff permissions', 'admins', { role: 'owner' }],
    ['spent recovery material', 'admins', { mfaRecoveryCodeHashes: ['fixture-old'] }],
    ['reset password', 'users', { passwordHash: 'fixture-old' }],
    ['renamed player', 'users', { displayName: 'fixture-old' }],
    ['wallet', 'users', { currency: { coins: 5421 } }],
    ['progress', 'users', { progression: { totalXp: 44 } }],
    ['ladder', 'users', { competitiveByPlayers: { 2: { rating: 1250 } } }],
    ['cosmetics', 'users', { inventory: { equipped: { avatarIcon: 'fixture-old' } } }],
    ['future player data', 'users', { additionalInfo: 'fixture-old' }],
    ['removed friend', 'users', { social: { friends: [{ userId: 'fixture-old' }] } }],
    ['account restriction', 'users', { moderation: { accountBannedAt: 123 } }],
    ['archive status', 'users', { adminArchive: { archivedAt: 123 } }],
    ['disciplinary history', 'users', { forfeitDiscipline: { events: [{ settledAt: 123 }] } }],
    ['cancelled campaign', 'early_access_campaigns', { status: 'scheduled' }],
    ['former club member', 'clubs', { members: [{ userId: 'fixture-old' }] }],
    ['old donation', 'clubs', { treasury: { donations: [{ userId: 'fixture-old' }] } }],
    ['old prestige purchase', 'clubs', { prestige: { history: [{ purchasedBy: 'fixture-old' }] } }],
    ...settings.map(key => [key, 'meta', { enabled: true }]),
  ];
  for (const [name, table, patch] of changes) {
    await t.test(name, async () => {
      await prior.query('BEGIN');
      try {
        const result = table === 'meta'
          ? await prior.query('UPDATE golf9_meta SET value = $1::jsonb WHERE key = $2', [JSON.stringify(patch), name])
          : await prior.query(`UPDATE golf9_${table} SET data = data || $1::jsonb`, [JSON.stringify(patch)]);
        assert.equal(result.affectedRows, 1);
        const review = await compare();
        assert.equal(review.status, 'HOLD');
        assert.equal(review.counts.staleHistory, 1);
        assert.doesNotMatch(JSON.stringify(review), /fixture-|scheduled|passwordHash|owner|[a-f0-9]{64}/);
      } finally {
        await prior.query('ROLLBACK');
      }
    });
  }
  for (const [table, count] of [['meta', settings.length], ['admins', 1], ['early_access_campaigns', 1], ['clubs', 1]]) {
    await t.test('missing in either snapshot: ' + table, async () => {
      await prior.query('BEGIN');
      try {
        const result = table === 'meta'
          ? await prior.query('DELETE FROM golf9_meta WHERE key = ANY($1::text[])', [settings])
          : await prior.query(`DELETE FROM golf9_${table}`);
        assert.equal(result.affectedRows, count);
        const absent = await compare();
        assert.equal(absent.status, 'HOLD');
        assert.deepEqual(absent.laterOnly, { history: count });
        const obsolete = await reviewRestore(db, prior);
        assert.equal(obsolete.status, 'HOLD');
        assert.equal(obsolete.counts.staleHistory, count);
        assert.equal(obsolete.laterOnly, undefined);
      } finally {
        await prior.query('ROLLBACK');
      }
    });
  }
  assert.equal((await compare()).reason, 'Independent journal comparison required');
});

test('older snapshots missing later records must not pass as equivalent', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await storeFor(db).load();
  const prior = await PGlite.create({ loadDataDir: await db.dumpDataDir() });
  t.after(() => prior.close());
  const additions = [
    ['signups', 'early_access_signups', 'email_hash', { signupId: 'private-opt-out', consentStatus: 'unsubscribed' }],
    ['cases', 'support_tickets', 'ticket_id', { message: 'private-case' }],
    ['history', 'account_deletion_requests', 'request_id', { userId: 'private-erasure' }],
    ['players', 'users', 'user_id', { displayName: 'private-player' }],
    ['sessions', 'sessions', 'token', { userId: 'private-session' }],
  ];
  for (const [category, table, key, data] of additions) {
    await t.test(category, async () => {
      await db.query('BEGIN');
      try {
        await db.query(`INSERT INTO golf9_${table} (${key},data) VALUES ($1,$2::jsonb)`,
          ['private-id', JSON.stringify(data)]);
        const result = await reviewRestore(prior, db);
        assert.equal(result.status, 'HOLD');
        assert.deepEqual(result.laterOnly, { [category]: 1 });
        assert.equal(result.counts.missingPlayers, 0);
        assert.doesNotMatch(JSON.stringify(result), /private-|unsubscribed/);
      } finally {
        await db.query('ROLLBACK');
      }
    });
  }
  const equal = await reviewRestore(prior, db);
  assert.equal(equal.reason, 'Independent journal comparison required');
  assert.equal(equal.laterOnly, undefined);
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
  assert.equal((await reviewRestore(prior, db)).reason, 'Independent journal comparison required');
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

test('delayed mail completion cannot change a later signup, consent or activation after reload', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const store = storeFor(db);
  await store.load();
  const old = {
    emailHash: 'fixture-address', signupId: 'earlier', testerStage: 'onboarding',
    confirmedAt: ago(10), consentRefreshedAt: ago(10), consentStatus: 'confirmed', updatedAt: ago(2),
  };
  for (const [reason, patch] of Object.entries({
    newer: { testerStage: 'activated', updatedAt: ago(1) },
    tiedDecline: { testerStage: 'declined', updatedAt: old.updatedAt },
    activation: { testerStage: 'activated', updatedAt: old.updatedAt },
    laterStage: { testerStage: 'ready' },
    replaced: { signupId: 'later' },
    renewed: { consentRefreshedAt: ago(3) },
    withdrawn: { consentStatus: 'unsubscribed' },
    withdrawalRecorded: { unsubscribedAt: ago(3) },
    renewalPending: { needsReconfirmation: true },
    invalidFlag: { needsReconfirmation: 'false' },
    nullFlag: { needsReconfirmation: null },
    invalidConsentClock: { consentRefreshedAt: String(old.consentRefreshedAt) },
    erased: { erasedAt: ago(3) },
    current: {},
  })) {
    await t.test(reason, async () => {
      const current = { ...old, testerStage: 'selected', updatedAt: ago(4), ...patch };
      await db.query('INSERT INTO golf9_early_access_signups (email_hash, data) VALUES ($1, $2::jsonb) ON CONFLICT (email_hash) DO UPDATE SET data = EXCLUDED.data',
        [current.emailHash, JSON.stringify(current)]);
      await store.saveEarlyAccessQueueContext({ signup: old });
      const actual = await storeFor(db).getEarlyAccessSignup(current.signupId);
      assert.deepEqual(actual, reason === 'current' ? old : current);
    });
  }
});

test('a tied background save cannot restore withdrawn details or reopen a terminal delivery', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const store = storeFor(db);
  const rows = await store.load();
  const signup = { signupId: 'tie', emailHash: 'fixture', consentStatus: 'confirmed',
    consentRefreshedAt: ago(10), contactEncrypted: 'old', updatedAt: now };
  const campaign = { campaignId: 'wave', status: 'scheduled', updatedAt: now };
  const delivery = { deliveryId: 'only', campaignId: 'wave', signupId: 'tie', status: 'queued',
    inviteCodeEncrypted: 'old', nextAttemptAt: now, updatedAt: now };
  rows.earlyAccessSignups.push(signup);
  rows.earlyAccessCampaigns.push(campaign);
  rows.earlyAccessDeliveries.push(delivery);
  await store.save(rows);
  const withdrawn = { ...signup, consentStatus: 'unsubscribed', unsubscribedAt: now };
  const erased = { ...withdrawn, erasedAt: now, contactEncrypted: '' };
  await store.saveEarlyAccessSignup(withdrawn);
  await store.saveEarlyAccessSignup(signup);
  assert.deepEqual(await store.getEarlyAccessSignup('tie'), withdrawn);
  await store.saveEarlyAccessSignup(erased);
  await store.saveEarlyAccessSignup(withdrawn);
  const cancelled = { ...campaign, status: 'cancelled', cancelledAt: now };
  const skipped = { ...delivery, status: 'skipped', inviteCodeEncrypted: '' };
  await store.saveEarlyAccessQueueContext({ campaign: cancelled, delivery: skipped });
  await store.saveEarlyAccessQueueContext({ campaign, delivery });
  const direct = await storeFor(db).load();
  assert.deepEqual(direct.earlyAccessCampaigns, [cancelled]);
  assert.deepEqual(direct.earlyAccessDeliveries, [skipped]);
  await store.save(rows);
  const persisted = await storeFor(db).load();
  assert.deepEqual(persisted.earlyAccessSignups, [erased]);
  assert.deepEqual(persisted.earlyAccessCampaigns, [cancelled]);
  assert.deepEqual(persisted.earlyAccessDeliveries, [skipped]);
  assert.equal(await store.claimEarlyAccessDelivery({ now: now + 1000 }), null);
  const accepted = { ...skipped, status: 'sent', sentAt: now };
  await store.saveEarlyAccessQueueContext({ delivery: accepted });
  await store.saveEarlyAccessQueueContext({ delivery: skipped });
  assert.deepEqual((await storeFor(db).load()).earlyAccessDeliveries, [accepted]);
  const later = { ...signup, updatedAt: now + 2, consentRefreshedAt: now + 2, contactEncrypted: 'new' };
  await store.saveEarlyAccessSignup(later);
  assert.deepEqual(await storeFor(db).getEarlyAccessSignup('tie'), later);
});

test('mixed-volume retention: exact totals, holds, cold restart and rejection of stale replay', async t => {
  // Synthetic data only. No deployed endpoints, snapshots, or live identifiers.
  const db = await PGlite.create();
  t.after(() => db.close());
  const store = storeFor(db);
  const rows = await store.load();
  const batch = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const totals = { recovery: 2, networkHints: 3, cases: 2, invites: 5, mail: 14,
    devices: 90, pushKeys: 1, announcements: 1, matches: 19 };
  rows.adminRecoveryRequests = batch(2, i => ({ requestId: 'fixture-request-' + i, expiresAt: ago(1) }));
  rows.earlyAccessSignups = batch(3, i => ({
    emailHash: 'fixture-hash-' + i, signupId: 'fixture-signup-' + i, updatedAt: now,
    consentStatus: 'unsubscribed', unsubscribedAt: now,
    consentHistory: [{ type: 'confirmed', at: ago(30), ipHash: 'fixture-hint-' + i }, { type: 'unsubscribed', at: now }],
  }));
  rows.users = batch(15, i => ({
    userId: 'fixture-player-' + i, currency: { coins: 100 + i },
    knownDevices: batch(7, j => ({ deviceHash: 'fixture-device-' + i + '-' + j, lastSeenAt: j === 6 ? now : ago(30) })),
    pushNotifications: { tokens: [], lastKeys: i === 0 ? { turn: 'fixture-expired' } : {} },
  }));
  rows.supportTickets = batch(2, i => ({ ticketId: 'fixture-ticket-' + i, status: 'closed', closedAt: ago(90) }));
  rows.inviteCodes = batch(5, i => ({ inviteId: 'fixture-invite-' + i, disabledAt: ago(30) }));
  rows.mailEntries = batch(14, i => ({ mailId: 'fixture-mail-' + i, createdAt: ago(90) }));
  rows.clubs.push({ clubId: 'fixture-club', announcements: [{ id: 'fixture-post', createdAt: ago(90) }] });
  rows.results = batch(19, i => ({ resultId: 'fixture-match-' + i, matchType: 'casual', completedAt: ago(90) }));
  await store.save(rows);
  const initial = await store.load();
  const original = structuredClone(initial);
  const snapshot = await db.dumpDataDir();
  const prior = await PGlite.create({ loadDataDir: snapshot });
  t.after(() => prior.close());
  const view = input(initial);
  const report = retentionReport(view, now, {});
  assert.deepEqual(report, { mode: 'report', changes: totals, eligible: 137, review: {}, holds: 0 });
  assert.deepEqual(sweepPrivacy(view, now, {}).summary, report);
  const hold = { type: 'mail', id: 'fixture-mail-0', purpose: 'test', custodian: 'fixture',
    reviewAt: now + 1000, expiresAt: now + 2000 };
  const policy = { PRIVACY_RETENTION_HOLDS: JSON.stringify([hold]) };
  const held = retentionReport(view, now, policy);
  assert.deepEqual(held, { ...report, changes: { ...totals, mail: 13 }, eligible: 136, holds: 1 });
  const blocked = sweepPrivacy(view, hold.reviewAt, { ...policy, PRIVACY_RETENTION_MODE: 'enforce' });
  assert.equal(blocked.summary.mode, 'blocked');
  assert.equal(blocked.changed, false);
  assert.equal(blocked.summary.eligible, null);
  assert.deepEqual(initial, original);
  assert.equal((await reviewRestore(prior, db)).reason, 'Independent journal comparison required');

  // Apply only against the in-memory fixture with the exclusion still active.
  const result = sweepPrivacy(view, now, { ...policy, PRIVACY_RETENTION_MODE: 'enforce' });
  assert.deepEqual(result.summary.changes, held.changes);
  await store.save(initial, null, result.disposal);
  const reboot = await PGlite.create({ loadDataDir: await db.dumpDataDir() });
  t.after(() => reboot.close());
  const after = await storeFor(reboot).load();
  assert.equal(retentionReport(input(after), now, policy).eligible, 0);
  assert.deepEqual(after.mailEntries.map(m => m.mailId), [hold.id]);
  assert.equal(after.users.length, 15);
  for (const user of after.users) {
    const before = original.users.find(u => u.userId === user.userId);
    assert.deepEqual(user.currency, before.currency);
    assert.deepEqual(user.knownDevices, before.knownDevices.slice(-1));
    assert.deepEqual(user.pushNotifications.lastKeys, {});
  }
  assert.equal(after.earlyAccessSignups.length, 3);
  for (const s of after.earlyAccessSignups) {
    assert.equal(s.consentStatus, 'unsubscribed');
    assert.equal(s.consentHistory[0].ipHash, undefined);
  }
  assert.equal(sweepPrivacy(input(after), now, { ...policy, PRIVACY_RETENTION_MODE: 'enforce' }).changed, false);
  const stale = await reviewRestore(prior, reboot);
  assert.equal(stale.status, 'HOLD');
  assert.deepEqual(stale.counts, { staleHistory: 131, staleSignups: 3, staleCases: 2,
    missingPlayers: 0, activationLinks: 0, legacyCases: 0, staleSessions: 0 });
  assert.doesNotMatch(JSON.stringify([report, held, stale]), /fixture-/);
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
  assert.equal((await reviewRestore(prior, db)).reason, 'Independent journal comparison required');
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
