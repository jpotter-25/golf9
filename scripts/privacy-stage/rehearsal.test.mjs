// Run with "npm test" in this directory. Never takes a database URL, keys,
// usernames, production backup or other data from the caller.
import assert from 'node:assert/strict';
import { isolatedServer, until } from './fixture.mjs';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { journalDifference, openReviewJournal, reviewRestore } from './restore-review.mjs';
import { PostgresStore } from '../../server/postgresStore.js';
import { createRetentionJob } from '../../server/retentionJob.js';
import { sweepPrivacy } from '../../server/privacyRetention.js';
import { createWithdrawalJournal } from '../../server/withdrawalJournal.js';
import { eraseSignupFeedback } from '../../server/admin.js';
import { generateTotp } from '../../server/adminMfa.js';

// A separate point-in-time copy, never the source mounted by the test server.
// Use only the fixture directory and synthetic keys; no operator input.
async function snapshotJournal(t, env) {
  const dir = await mkdtemp(join(tmpdir(), 'ninebelow-journal-restore-'));
  const copied = [];
  t.after(async () => {
    for (const file of copied) await unlink(file);
    await rmdir(dir);
  });
  for (const name of await readdir(env.PRIVACY_JOURNAL_DIR)) {
    assert.match(name, /^(?:\.ninebelow-(?:journal|witness)-v1|withdrawals-\d{4}-\d{2}-\d{2}\.jsonl)$/);
    const target = join(dir, name);
    await copyFile(join(env.PRIVACY_JOURNAL_DIR, name), target);
    copied.push(target);
  }
  return openReviewJournal({ ...env, PRIVACY_JOURNAL_DIR: dir });
}

test('only successful sign-ins contribute to device history across a restart', { timeout: 60000 }, async t => {
  const { start, stop, request, call, database } = await isolatedServer(t);
  const identity = { displayName: 'DeviceTest', password: 'Fixture9!' + randomBytes(8).toString('hex') };
  await start();
  const { user } = await call('/auth/signup', { ...identity, deviceId: 'fixture-first' });
  const history = async () => (await database.query(
    'SELECT data FROM golf9_users WHERE user_id = $1', [user.userId])).rows[0]?.data.knownDevices || [];
  await until(async () => (await history()).length === 1, 'original device');
  const [first] = await history();
  for (const deviceId of ['fixture-first', 'fixture-unverified']) {
    const result = await request('/auth/login', { ...identity, password: 'Wrong9!fixture', deviceId });
    assert.equal(result.status, 401);
  }
  await call('/auth/login', { ...identity, deviceId: 'fixture-second' });
  await until(async () => (await history()).length >= 2, 'successful second device');
  await stop();
  await start();
  const devices = await history();
  assert.equal(devices.length, 2);
  assert.deepEqual(devices[0], first);
  assert.notEqual(devices[0].deviceHash, devices[1].deviceHash);
});

test('push ownership survives restarts; logout without unregister leaves the other phone alone', { timeout: 60000 }, async t => {
  const { start, stop, request, call, database } = await isolatedServer(t);
  const identity = { displayName: 'PushSessions', password: 'Fixture9!' + randomBytes(8).toString('hex') };
  await start();
  const a = await call('/auth/signup', identity);
  const b = await call('/auth/login', identity);
  const registrations = async () => (await database.query(
    'SELECT data FROM golf9_users WHERE user_id = $1', [a.user.userId])).rows[0]?.data?.pushNotifications?.tokens ?? [];
  for (const [deviceId, session] of [['left', a], ['right', b]]) {
    const reply = await call('/push/register', {
      deviceId, expoPushToken: 'ExponentPushToken[fixture-' + deviceId + ']', platform: 'ios',
      registrationOwner: 'ignored-input',
    }, session.token);
    assert.deepEqual(Object.keys(reply).sort(), ['ok', 'pushTokenCount']);
  }
  await until(async () => (await registrations()).length === 2, 'both phones');
  const owners = (await registrations()).map(r => r.registrationOwner);
  assert.equal(new Set(owners).size, 2);
  assert.ok(owners.every(id => id && !['ignored-input', a.token, b.token].includes(id)));
  await stop();
  await start();
  await call('/auth/logout', {}, a.token);
  await until(async () => (await registrations()).length === 1, 'logout fallback');
  await stop();
  await start();
  assert.equal((await request('/auth/me', undefined, a.token)).status, 401);
  assert.equal((await request('/auth/me', undefined, b.token)).status, 200);
  assert.deepEqual((await registrations()).map(item => item.deviceId), ['right']);
  await stop();
});

test('expired sessions stop their own alerts across a cold start, not the second phone', { timeout: 60000 }, async t => {
  const { start, stop, request, call, database } = await isolatedServer(t);
  const identity = { displayName: 'AlertExpiry', password: 'Fixture9!' + randomBytes(8).toString('hex') };
  await start();
  const first = await call('/auth/signup', identity);
  const second = await call('/auth/login', identity);
  for (const [deviceId, session] of [['first', first], ['second', second]]) {
    await call('/push/register', { deviceId, expoPushToken: 'ExpoPushToken[fixture-' + deviceId + ']' }, session.token);
  }
  const registrations = async () => (await database.query(
    "SELECT data #> '{pushNotifications,tokens}' AS items FROM golf9_users WHERE user_id = $1",
    [first.user.userId])).rows[0]?.items ?? [];
  await until(async () => (await registrations()).length === 2, 'registration commit');
  await stop();
  const owner = (await registrations()).find(item => item.deviceId === 'first').registrationOwner;
  const result = await database.query(`UPDATE golf9_sessions SET data = data || '{"expiresAt":1}'::jsonb
    WHERE data->>'registrationOwner' = $1`, [owner]);
  assert.equal(result.affectedRows, 1);
  await start();
  assert.equal((await request('/auth/me', undefined, first.token)).status, 401);
  assert.equal((await request('/auth/me', undefined, second.token)).status, 200);
  assert.equal((await call('/push/unregister', { deviceId: 'absent' }, second.token)).pushTokenCount, 1);
  await until(async () => (await registrations()).length === 1, 'expired registration cleanup');
  await stop();
  assert.deepEqual((await registrations()).map(item => item.deviceId), ['second']);
});

test('shared-phone transfer survives shutdown immediately after registration succeeds', { timeout: 60000 }, async t => {
  const { start, stop, call, request, database, env } = await isolatedServer(t);
  const credentials = { password: 'Fixture9!' + randomBytes(8).toString('hex') };
  const phone = { deviceId: 'fixture-shared', expoPushToken: 'ExpoPushToken[fixture-handoff]', platform: 'android' };
  await start();
  const a = await call('/auth/signup', { ...credentials, displayName: 'PriorPlayer' });
  const b = await call('/auth/signup', { ...credentials, displayName: 'NewPlayer' });
  const recipients = async () => (await database.query(`SELECT user_id AS id FROM golf9_users
    WHERE data #>> '{pushNotifications,tokens,0,token}' = $1`, [phone.expoPushToken])).rows.map(r => r.id);
  await call('/push/register', phone, a.token);
  await until(async () => (await recipients())[0] === a.user.userId, 'first player enrollment');
  await stop();
  env.DATABASE_SAVE_DEBOUNCE_MS = '30000';
  await start();
  await call('/push/register', phone, b.token);
  await stop();
  assert.deepEqual(await recipients(), [b.user.userId]);
  await start();
  assert.equal((await request('/push/register', phone, a.token)).status, 409);
  await call('/push/unregister', phone, a.token);
  await stop();
  assert.deepEqual(await recipients(), [b.user.userId]);
});

test('success for logout and opt-out requires committed removal, not a scheduled save', { timeout: 60000 }, async t => {
  const { start, stop, call, request, database, env } = await isolatedServer(t);
  await start();
  const player = await call('/auth/signup', { displayName: 'DurableExit', password: 'Fixture9!' + randomBytes(8).toString('hex') });
  const registration = { deviceId: 'fixture', expoPushToken: 'ExpoPushToken[fixture-save]' };
  await call('/push/register', registration, player.token);
  const stored = async () => (await database.query(`SELECT
    jsonb_array_length(data #> '{pushNotifications,tokens}') AS registrations,
    (SELECT count(*)::int FROM golf9_sessions) AS sessions FROM golf9_users`)).rows[0];
  await until(async () => (await stored())?.registrations === 1, 'registration');
  await stop();
  env.DATABASE_SAVE_DEBOUNCE_MS = '30000';
  // The disposable database refuses a snapshot that would remove the alert.
  await database.exec(`ALTER TABLE golf9_users ADD CONSTRAINT fixture_keep_alert
    CHECK (jsonb_array_length(data #> '{pushNotifications,tokens}') > 0)`);
  await start();
  const failed = await request('/push/unregister', { deviceId: 'fixture' }, player.token);
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /fixture|ExpoPushToken|constraint/i);
  assert.deepEqual(await stored(), { registrations: 1, sessions: 1 });
  await database.exec('ALTER TABLE golf9_users DROP CONSTRAINT fixture_keep_alert');
  // The in-memory removal already ran. A retry must still commit it.
  await call('/push/unregister', { deviceId: 'fixture' }, player.token);
  assert.deepEqual(await stored(), { registrations: 0, sessions: 1 });
  await call('/auth/logout', {}, player.token);
  await stop();
  assert.deepEqual(await stored(), { registrations: 0, sessions: 0 });
});

test('staff withdrawal reaches SQL and the independent journal even after link expiry', { timeout: 60000 }, async t => {
  const { start, stop, database, env, url } = await isolatedServer(t);
  env.PRIVACY_RETENTION_MODE = 'report';
  delete env.PRIVACY_BACKUP_FLOOR_UTC;
  env.SEED_ADMIN_ACCOUNT = '1';
  env.ADMIN_BOOTSTRAP_EMAIL = 'fixture@example.com';
  await start();
  await stop();
  const at = Date.now();
  const row = { signupId: 'fixture-withdrawal', emailHash: 'fixture-signup', consentStatus: 'confirmed',
    testerStage: 'ready', createdAt: at - 2000, updatedAt: at - 2000, consentRefreshedAt: at - 2000,
    manageTokenExpiresAt: at - 1, confirmationTokenHash: 'fixture-pending', confirmationExpiresAt: at + 60000 };
  await database.query('INSERT INTO golf9_early_access_signups (email_hash, data) VALUES ($1, $2::jsonb)',
    [row.emailHash, JSON.stringify(row)]);
  await start();
  let cookie = '';
  const post = async (path, body, method = 'POST') => {
    const response = await fetch(url + '/admin/api/' + path, {
      method, headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(7000),
    });
    assert.equal(response.status, 200, path);
    cookie ||= response.headers.get('set-cookie').split(';')[0];
    return response.json();
  };
  const login = await post('auth/login', { displayName: 'admin', password: 'admin9' });
  const verified = login.mfaRequired && await post('auth/mfa/verify', { code: '000000' });
  if (login.mfaEnrollmentRequired || verified?.mfaEnrollmentRequired) {
    const setup = await post('auth/mfa/enroll/start', {});
    await post('auth/mfa/enroll/confirm', { code: generateTotp(setup.secret) });
  }
  await t.test('a current journal with an unknown cutoff flags retention only in the authenticated dashboard', async () => {
    await until(async () => {
      const { health } = await post('health', undefined, 'GET');
      const card = health.checks.find(c => c.id === 'privacy-retention');
      const metrics = Object.fromEntries(card.metrics.map(m => [m.label, m.value]));
      if (metrics.Retention !== 'Complete') return false;
      assert.equal(metrics['Extended retention'], 'report');
      assert.equal(metrics['Withdrawal journal'], 'Backup hold');
      assert.equal(metrics['Journal storage check'], 'Passed');
      assert.equal(metrics['Active retention holds'], '0');
      assert.equal(card.status, 'warning');
      assert.equal(health.checks.find(c => c.id === 'notifications-support').status, 'healthy');
      assert.equal(health.checks.find(c => c.id === 'database').status, 'healthy');
      assert.doesNotMatch(JSON.stringify(card), /fixture|@|records[\\/]/);
      return true;
    }, 'authenticated retention check');
  });
  const { signup } = await post('early-access/signups/' + row.signupId,
    { reason: 'Fixture withdrawal', unsubscribe: true }, 'PATCH');
  assert.equal(signup.consentStatus, 'unsubscribed');
  await stop();
  await start();
  await stop();
  const stored = (await database.query('SELECT data FROM golf9_early_access_signups')).rows[0].data;
  assert.equal(stored.consentStatus, 'unsubscribed');
  assert.equal(stored.confirmationTokenHash, '');
  const entries = openReviewJournal(env).read();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'withdrawal');
  assert.equal(entries[0].at, stored.unsubscribedAt);
  assert.ok(!JSON.stringify(entries).includes(row.signupId));
});

test('restore checks detect reissued alerts, old sessions and superseded case data', { timeout: 60000 }, async t => {
  const { start, stop, database, call } = await isolatedServer(t);
  await start();
  const player = await call('/auth/signup', { displayName: 'RestoreTest', password: 'Test9!' + randomBytes(10).toString('hex') });
  const token = 'ExpoPushToken[fixture-private]';
  await call('/push/register', { expoPushToken: token, deviceId: 'fixture-phone', platform: 'ios' }, player.token);
  await until(async () => (await database.query(
    "SELECT 1 FROM golf9_users WHERE data #>> '{pushNotifications,tokens,0,token}' = $1", [token])).rows.length, 'push committed');
  await stop();
  await database.query(`INSERT INTO golf9_support_tickets (ticket_id, data) VALUES ('case1',
    '{"ticketId":"case1","message":"edited","publicAccessRevokedAt":123}'::jsonb)`);
  await database.query(`INSERT INTO golf9_early_access_signups (email_hash, data) VALUES ('synthetic',
    '{"signupId":"preference","consentStatus":"confirmed","testerStage":"declined","platforms":["ios"],
    "needsReconfirmation":true,"contactEncrypted":"fixture-current","consentRefreshedAt":123,
    "confirmationExpiresAt":456,"attribution":{"utmSource":"123"},
    "createdAt":100,"updatedAt":123}'::jsonb)`);
  await database.query(`UPDATE golf9_users SET data = data ||
    '{"knownDevices":[{"deviceHash":"fixture-device","lastSeenAt":42}]}'::jsonb`);
  const linked = { providerUserId: 'fixture-apple', contactEncrypted: 'fixture-protected', appleGrantsEncrypted: 'fixture-grant' };
  await database.query("UPDATE golf9_users SET data = jsonb_set(data, '{authProviders}', $1::jsonb)",
    [JSON.stringify({ apple: linked })]);
  const prior = await PGlite.create({ loadDataDir: await database.dumpDataDir() });
  t.after(() => prior.close());
  const { data } = (await database.query('SELECT data FROM golf9_users')).rows[0];
  const entry = data.pushNotifications.tokens[0];
  const compare = () => reviewRestore(prior, database);
  assert.equal((await compare()).reason, 'Independent journal comparison required');
  // Alter only the offline candidate, rolling back every variant, even on failure.
  async function check(name, column, query, params = []) {
    await t.test(name, async () => {
      await prior.query('BEGIN');
      try {
        const result = await prior.query(query, params);
        assert.equal(result.affectedRows, 1);
        const report = await compare();
        assert.equal(report.status, 'HOLD');
        if (column) assert.equal(report.counts?.[column], 1);
        else assert.equal(report.reason, 'Incomplete inventory');
        assert.doesNotMatch(JSON.stringify(report), /fixture-|ExpoPushToken|withdrawn|old-owner/);
      } finally {
        await prior.query('ROLLBACK');
      }
    });
  }
  const update = 'UPDATE golf9_users SET data = $1::jsonb';
  const change = (name, patch, column = 'staleHistory') =>
    check(name, column, update, [JSON.stringify({ ...data, ...patch })]);
  await change('provider link missing', { authProviders: {} });
  await change('revoked provider link', { authProviders: { apple: linked, google: { providerUserId: 'fixture-google' } } });
  await change('invalid provider list', { authProviders: [] }, null);
  for (const [field, value] of Object.entries({
    id: 'fixture-previous', provider: 'google', legacyContact: 'fixture-previous',
    futureMetadata: { private: 'fixture-previous' }, emailVerified: 'false',
  })) {
    await change('same provider, superseded or mistyped ' + field, {
      authProviders: { apple: { ...linked, [field]: value } },
    });
  }
  for (const field of ['providerUserId', 'contactEncrypted', 'appleGrantsEncrypted', 'email', 'displayName', 'emailVerified']) {
    await change('same provider, different ' + field, {
      authProviders: { apple: { ...linked, [field]: field === 'emailVerified' ? true : 'fixture-previous' } },
    });
  }
  for (const [field, value] of Object.entries({ registrationOwner: 'old-owner', deviceId: 'fixture-previous',
    platform: 'android', updatedAt: entry.updatedAt - 1 })) {
    await change('same token, changed ' + field, { pushNotifications: { tokens: [{ ...entry, [field]: value }] } });
  }
  await change('legacy token not nested', { pushNotifications: undefined, pushTokens: ['ExpoPushToken[fixture-old]'] });
  await change('legacy object', { pushNotifications: undefined, pushTokens: [{ expoPushToken: 'ExpoPushToken[fixture-old]' }] });
  await change('unreadable token entry', { pushNotifications: { tokens: [{}] } }, null);
  await change('malformed legacy list', { pushTokens: token }, null);
  await change('malformed token field', { pushNotifications: { tokens: [{ token: 1 }] } }, null);
  await change('same device, different retention clock', { knownDevices: [{ deviceHash: 'fixture-device', lastSeenAt: 12 }] });
  await change('duplicate token', { pushNotifications: { tokens: [entry, { ...entry, deviceId: 'other' }] } }, null);
  await check('session with different owner', 'staleSessions',
    `UPDATE golf9_sessions SET data = data || '{"registrationOwner":"old-owner"}'::jsonb`);
  await check('session with different expiry', 'staleSessions',
    `UPDATE golf9_sessions SET data = data || '{"expiresAt":1}'::jsonb`);
  await check('same case ID, superseded content', 'staleCases',
    `UPDATE golf9_support_tickets SET data = data || '{"message":"withdrawn"}'::jsonb`);
  await check('same case ID, link still active', 'staleCases',
    "UPDATE golf9_support_tickets SET data = data - 'publicAccessRevokedAt'");
  for (const [field, value] of Object.entries({ testerStage: 'ready', platforms: ['ios','android'],
    contactEncrypted: 'fixture-prior', needsReconfirmation: false, consentRefreshedAt: 456,
    manageTokenHash: 'fixture-old', manageTokenExpiresAt: 456, pendingManageTokenHash: 'fixture-old',
    pendingManageTokenExpiresAt: 456, confirmationTokenHash: 'fixture-old', confirmationPurpose: 'update',
    confirmationExpiresAt: 457, confirmedAt: 456, tags: ['fixture-old'], notes: [{ text: 'fixture-old' }],
    onboarding: { deviceModel: 'fixture-old' }, source: 'fixture-old', selectedAt: 456, invitedAt: 456,
    erasedAt: 456, lastConfirmationSentAt: 456, confirmationSendHistory: [456],
    createdAt: 1, updatedAt: 1, emailHash: 'fixture-other', legacyContact: 'fixture-old',
    attribution: { utmSource: '123', legacySource: 'fixture-old' } })) {
    await check('same confirmed status, changed ' + field, 'staleSignups',
      'UPDATE golf9_early_access_signups SET data = data || $1::jsonb', [JSON.stringify({ [field]: value })]);
  }
  for (const [field, value] of Object.entries({
    needsReconfirmation: 'true', consentRefreshedAt: '123', confirmationExpiresAt: '456',
    attribution: { utmSource: 123 },
  })) {
    await check('changed JSON type only: ' + field, 'staleSignups',
      'UPDATE golf9_early_access_signups SET data = data || $1::jsonb', [JSON.stringify({ [field]: value })]);
  }
  await check('changed activation time without changing consent', 'activationLinks',
    `UPDATE golf9_early_access_signups SET data = data || '{"activatedAt":456}'::jsonb`);
  assert.equal((await compare()).reason, 'Independent journal comparison required');
});

test('web deletion across two sessions and a shared phone leaves other players intact', { timeout: 90000 }, async t => {
  const { start, stop, request, call, database, env } = await isolatedServer(t, { mockSocial: true });
  const identity = { displayName: 'MockOne', password: 'Fixture9!' + randomBytes(8).toString('hex') };
  const shared = { expoPushToken: 'ExponentPushToken[shared-fixture]', deviceId: 'shared-phone', platform: 'android' };
  const second = { expoPushToken: 'ExpoPushToken[second-fixture]', deviceId: 'second-phone', platform: 'ios' };
  const stored = async id => (await database.query(
    'SELECT data FROM golf9_users WHERE user_id = $1', [id])).rows[0]?.data;
  const tokens = async id => (await stored(id))?.pushNotifications?.tokens.map(item => item.token);
  await start();
  const a = await call('/auth/signup', { ...identity, deviceId: shared.deviceId });
  const a2 = await call('/auth/login', { ...identity, deviceId: second.deviceId });
  const b = await call('/auth/signup', { ...identity, displayName: 'MockTwo', deviceId: shared.deviceId });
  const c = await call('/auth/signup', { ...identity, displayName: 'MockThree' });
  const id = a.user.userId;
  const profileUrl = '/profiles/' + id;
  const searchUrl = '/players/search?q=' + identity.displayName;
  await call('/auth/social/link', {
    provider: 'google', idToken: 'mock:google:privacyfixture:synthetic@example.com:Alias',
  }, a.token);
  await call('/support/tickets', { subject: 'Fixture', message: 'private-fixture-message' }, a.token);
  await call('/push/register', shared, a.token);
  await call('/push/register', second, a2.token);
  await until(async () => (await tokens(id))?.length === 2, 'both original registrations');

  const { players } = await call(searchUrl, undefined, b.token);
  const { profile } = await call(profileUrl, undefined, b.token);
  assert.equal(players.length, 1);
  for (const view of [players[0], profile]) {
    assert.equal(view.userId, id);
    assert.equal(view.displayName, identity.displayName);
    assert.equal(view.relationship, 'none');
    assert.equal(typeof view.status.online, 'boolean');
    assert.ok(!/authProviders|knownDevices|deviceHash|pushNotifications|passwordHash|contactEncrypted|@example\.com|privacyfixture|private-fixture-message|shared-phone|second-phone|Expo(nent)?PushToken/i.test(JSON.stringify(view)));
  }
  assert.ok(Array.isArray(profile.recentMatches));

  // A delayed unregister from the previous session must not disable B's alerts.
  await call('/push/register', shared, b.token);
  await until(async () => (await tokens(b.user.userId))?.length === 1, 'shared phone moved');
  assert.deepEqual(await tokens(id), [second.expoPushToken]);
  // A late refresh cannot reassign the token to the previous player.
  assert.equal((await request('/push/register', shared, a.token)).status, 409);
  await call('/push/unregister', shared, a.token);
  const social = async player => (await call('/social/me', undefined, player.token)).social;
  await call('/friends/requests', { userId: b.user.userId }, a.token);
  const incoming = (await social(b)).incomingRequests[0];
  await call('/friends/requests/' + incoming.id + '/accept', {}, b.token);
  await call('/friends/requests', { userId: id }, c.token);
  await until(async () => (await stored(c.user.userId))?.social.outgoingRequests.length === 1, 'pending friendship');
  assert.equal((await stored(b.user.userId)).social.friends[0].userId, id);
  assert.deepEqual(await tokens(b.user.userId), [shared.expoPushToken]);
  for (const session of [a, a2]) {
    assert.equal((await call('/auth/me', undefined, session.token)).user.userId, id);
  }
  await call('/account/delete/password', { ...identity, confirmation: 'DELETE' });
  await until(async () => !await stored(id), 'deleted player removed from SQL');
  await stop();
  await start();
  for (const session of [a, a2]) {
    assert.equal((await request('/auth/me', undefined, session.token)).status, 401);
  }
  assert.equal((await request(profileUrl, undefined, b.token)).status, 404);
  assert.equal((await call(searchUrl, undefined, b.token)).players.length, 0);
  assert.equal((await social(b)).friends.length, 0);
  assert.equal((await social(c)).outgoingRequests.length, 0);
  for (const survivor of [b, c]) {
    assert.ok(!JSON.stringify((await stored(survivor.user.userId)).social).includes(id));
  }
  assert.deepEqual(await tokens(b.user.userId), [shared.expoPushToken]);
  assert.equal((await call('/push/unregister', { deviceId: shared.deviceId }, b.token)).pushTokenCount, 0);
  await until(async () => (await tokens(b.user.userId))?.length === 0, 'remaining player opt-out');
  await stop();
  assert.ok(createWithdrawalJournal(env).read().some(entry => entry.kind === 'player'));
});

test('isolated SQL lifecycle, cold restarts and restore rehearsal', { timeout: 90000 }, async t => {
  const { start, stop, request, call, database, env } = await isolatedServer(t, { mockSocial: true });
  const password = 'Fixture9!' + randomBytes(8).toString('hex');
  const players = [];
  await start();
  for (const displayName of ['FixtureOne', 'FixtureTwo']) {
    const { user, token } = await call('/auth/signup', { displayName, password });
    const { ticket } = await call('/support/tickets', { subject: 'Fixture', message: 'Synthetic support ' + displayName }, token);
    players.push({ id: user.userId, token, ticketId: ticket.ticketId });
  }
  const [a, b] = players;
  await call('/auth/social/link', { provider: 'google', idToken: 'mock:google:fixture:linked@example.com:PrivateName' }, b.token);
  const rows = async table => (await database.query('SELECT data FROM golf9_' + table)).rows.map(row => row.data);
  await until(async () => (await rows('support_tickets')).length === 2
    && (await rows('users')).some(row => row.userId === b.id && row.authProviders?.google), 'support and provider write');
  await stop();
  const before = await rows('support_tickets');
  const other = before.find(ticket => ticket.ticketId === b.ticketId);
  assert.ok(other?.protectedPayloadEncrypted && before.some(ticket => ticket.userId === a.id && ticket.protectedPayloadEncrypted));
  assert.equal((await rows('users')).length, 2);
  const link = (await rows('users')).find(row => row.userId === b.id).authProviders.google;
  assert.ok(link.contactEncrypted && !link.email && !link.displayName);
  // Seed a second, pre-change link while the synthetic app is stopped.
  await database.query(`UPDATE golf9_users SET data = jsonb_set(data, '{authProviders,facebook}', $1::jsonb)
    WHERE user_id = $2`, [JSON.stringify({ provider: 'facebook', providerUserId: 'old',
    email: 'legacy@example.com', emailVerified: true }), b.id]);
  const day = 86400000;
  const at = Date.now();
  const signup = { signupId: 'separate', emailHash: 'synthetic', consentStatus: 'confirmed',
    consentRefreshedAt: at, activatedUserId: a.id, testerStage: 'activated', activatedAt: at, createdAt: at, updatedAt: at };
  for (const item of [
    signup,
    { ...signup, signupId: 'keep', emailHash: 'other', activatedUserId: b.id },
    { signupId: 'pending', emailHash: 'old', consentStatus: 'pending', confirmationExpiresAt: at - 31 * day, updatedAt: at - 32 * day },
    { signupId: 'unsub', emailHash: 'suppressed', consentStatus: 'unsubscribed', unsubscribedAt: at - 31 * day,
      updatedAt: at - 31 * day, contactEncrypted: 'synthetic-unsubscribe' },
  ]) {
    await database.query('INSERT INTO golf9_early_access_signups (email_hash, data, updated_at) VALUES ($1,$2::jsonb,NOW())',
      [item.emailHash, JSON.stringify(item)]);
  }
  const backup = await database.dumpDataDir();
  // The synthetic service may not yet have run its first maintenance tick.
  // Require a valid, initialized witness so this tests staleness, not an
  // unreadable journal (which would return HOLD with no comparison counts).
  const initialJournal = createWithdrawalJournal(env);
  initialJournal.maintain(at);
  assert.equal(initialJournal.status(), 'Configured');
  const olderJournal = await snapshotJournal(t, env);
  assert.deepEqual(olderJournal.read(), initialJournal.read());
  await start();
  const remove = { method: 'password', password, confirmation: 'DELETE' };
  assert.equal((await request('/auth/account', { ...remove, confirmation: 'cancel' }, a.token, 'DELETE')).status, 400);
  assert.equal((await call('/auth/me', undefined, a.token)).user.userId, a.id);
  assert.ok((await call('/auth/account', remove, a.token, 'DELETE')).ok);
  await until(async () => !(await rows('early_access_signups')).some(row => row.signupId === 'pending'), 'expired signup purge');
  await stop();
  // Verify durability before a new server can run its own maintenance pass.
  const committed = await rows('early_access_signups');
  assert.equal(committed.length, 3);
  assert.ok(!committed.some(row => row.signupId === 'pending'));
  assert.ok(committed.some(row => row.signupId === 'unsub' && row.erasedAt && !row.contactEncrypted));
  await start();
  assert.equal((await request('/auth/me', undefined, a.token)).status, 401);
  assert.equal((await call('/auth/me', undefined, b.token)).user.userId, b.id);
  for (const email of ['legacy@example.com', 'linked@example.com']) {
    const { requestId } = await call('/account/delete/request', { displayName: 'FixtureTwo', email });
    await until(async () => (await rows('account_deletion_requests')).some(row =>
      row.requestId === requestId && row.userId === b.id), 'recovery after restart');
  }
  await stop();
  assert.ok(!(await rows('users')).some(user => user.userId === a.id));
  assert.ok(!(await rows('sessions')).some(session => session.userId === a.id));
  const after = await rows('support_tickets');
  assert.equal(after.length, 2);
  assert.ok(after.some(ticket => ticket.accountErased && !ticket.protectedPayloadEncrypted));
  assert.ok(!after.some(ticket => ticket.userId === a.id || ticket.ticketId === a.ticketId));
  assert.deepEqual(after.find(ticket => ticket.ticketId === b.ticketId), other);
  const signups = await rows('early_access_signups');
  assert.equal(signups.length, 3);
  const linked = signups.find(row => row.signupId === 'separate');
  assert.equal(linked.consentStatus, 'confirmed');
  assert.ok(!linked.activatedUserId && !linked.activatedAt, 'Deleted player still linked to signup');
  assert.ok(linked.updatedAt > signup.updatedAt, 'Detaching the deleted player must supersede the backup');
  assert.ok(signups.some(row => row.signupId === 'keep' && row.activatedUserId === b.id));
  assert.ok(signups.some(row => row.signupId === 'unsub' && row.erasedAt && !row.contactEncrypted));
  const prior = await PGlite.create({ loadDataDir: backup });
  const journal = openReviewJournal(env);
  try {
    const entries = journal.read();
    assert.ok(entries.some(e => e.kind === 'player'));
    assert.ok(!JSON.stringify(entries).includes(a.id));
    const review = await reviewRestore(prior, database, { journal, env });
    assert.equal(review.status, 'HOLD');
    assert.equal(review.counts.journalConflicts, 3);
    const restoredJournal = await snapshotJournal(t, env);
    assert.deepEqual(restoredJournal.read(), entries);
    const replay = await reviewRestore(prior, database, { journal: restoredJournal, env });
    assert.deepEqual(replay, review);
    // A valid but stale journal can miss later deletions. The independent
    // newer SQL inventory must still prevent automatic use of this restore.
    const stale = await reviewRestore(prior, database, { journal: olderJournal, env });
    assert.equal(stale.status, 'HOLD');
    assert.equal(stale.counts.missingPlayers, 1);
    assert.ok(stale.counts.journalConflicts < replay.counts.journalConflicts);
    t.diagnostic('Copied journal detected three conflicts; independent SQL comparison caught the stale journal gap');
    assert.equal((await reviewRestore(prior)).status, 'HOLD');
    assert.equal((await reviewRestore(prior, prior)).status, 'HOLD');
    // The anonymized replacement case and history created after the backup
    // need reconciliation too, separately from records that must not return.
    // Pending, suppressed and detached records are stale. The unaffected
    // player's signup still matches across restart and legacy normalization.
    assert.deepEqual(await reviewRestore(prior, database), { status: 'HOLD', laterOnly: { cases: 1, history: 3 }, counts: {
      missingPlayers: 1, staleSessions: 1, legacyCases: 0, staleCases: 1, staleSignups: 3, activationLinks: 1,
      staleHistory: 0,
    } });
    // Only the synthetic clone is writable for this fault-injection test.
    await testRollback(prior, at, env);
  } finally {
    await prior.close();
  }
  const fresh = await PGlite.create({ loadDataDir: await database.dumpDataDir() });
  try {
    const restored = await snapshotJournal(t, env);
    const verify = (source, trustedJournal) => reviewRestore(fresh, database, { journal: source, trustedJournal, env });
    const full = journal.read();
    assert.ok(full.length > 0);
    await t.test('matching SQL requires two journal sources and never approves cutover', async () => {
      for (const args of [[], [journal], [journal, journal], [journal, openReviewJournal(env)]]) {
        const blocked = await verify(...args);
        assert.equal(blocked.status, 'HOLD');
        assert.equal(blocked.reason, 'Independent journal comparison required');
      }
      assert.equal((await verify(restored, journal)).status, 'MANUAL_REVIEW');
    });
    for (const [field, value] of [['needsReconfirmation', 'false'], ['needsReconfirmation', null],
      ['consentRefreshedAt', '123'], ['consentRefreshedAt', null], ['consentRefreshedAt', -1],
      ['consentRefreshedAt', 0.5], ['consentRefreshedAt', 123.5], ['consentRefreshedAt', 2 ** 53]]) {
      await t.test('matching malformed consent: ' + field + ' ' + JSON.stringify(value), async () => {
        for (const db of [fresh, database]) await db.query('BEGIN');
        try {
          for (const db of [fresh, database]) {
            const changed = await db.query(
              "UPDATE golf9_early_access_signups SET data = data || $1::jsonb WHERE data->>'signupId'='keep'",
              [JSON.stringify({ [field]: value })]);
            assert.equal(changed.affectedRows, 1);
          }
          const report = await verify(restored, journal);
          assert.equal(report.status, 'HOLD');
          assert.equal(report.counts?.invalidConsent, 1);
          assert.equal(report.counts.staleSignups, 0);
          assert.doesNotMatch(JSON.stringify(report), /fixture-|keep|consentRefreshedAt|needsReconfirmation/);
        } finally {
          for (const db of [fresh, database]) await db.query('ROLLBACK');
        }
      });
    }
    // Two copies may share the same incomplete redaction. An erasure marker
    // alone is not evidence that the contact or activation data is gone.
    for (const [field, value] of Object.entries({
      contactEncrypted: 'fixture-old', pendingContactEncrypted: 'fixture-old',
      manageTokenHash: 'fixture-old', activatedUserId: b.id, notes: [{ text: 'fixture-old' }],
      consentHistory: [{ type: 'unsubscribed', at, ipHash: 'fixture-old' }],
      legacyContact: 'fixture-old', consentStatus: 'confirmed', erasedAt: 'invalid',
      confirmationPurpose: 'fixture-old', emailHash: 'fixture-old', confirmedAt: { contact: 'fixture-old' },
      policyVersion: { contact: 'fixture-old' },
      nestedHistory: [{ type: 'unsubscribed', at, policyVersion: { contact: 'fixture-old' } }],
      unrecognizedEvent: [{ type: 'fixture-old', at }],
    })) {
      await t.test('matching erased signups still contain ' + field, async () => {
        const key = ['nestedHistory', 'unrecognizedEvent'].includes(field) ? 'consentHistory' : field;
        for (const db of [fresh, database]) await db.query('BEGIN');
        try {
          for (const db of [fresh, database]) {
            const changed = await db.query(
              "UPDATE golf9_early_access_signups SET data = data || $1::jsonb WHERE data->>'signupId'='unsub'",
              [JSON.stringify({ [key]: value })]);
            assert.equal(changed.affectedRows, 1);
          }
          const report = await verify(restored, journal);
          assert.equal(report.status, 'HOLD');
          assert.equal(report.counts?.incompleteErasures, 1);
          assert.doesNotMatch(JSON.stringify(report), /fixture-|unsub|contactEncrypted|ipHash/);
        } finally {
          for (const db of [fresh, database]) await db.query('ROLLBACK');
        }
      });
    }
    await t.test('a valid old journal cannot pass against current SQL, in either direction', async () => {
      const stale = await verify(olderJournal, journal);
      const inverse = await verify(restored, olderJournal);
      assert.equal(stale.status, 'HOLD');
      assert.equal(inverse.status, 'HOLD');
      assert.ok(stale.counts.missingJournalEvents > 0);
      assert.equal(stale.counts.missingJournalEvents, inverse.counts.extraJournalEvents);
      assert.ok(!JSON.stringify([stale, inverse]).includes(full[0].ref));
    });
    await t.test('changed times and repeated withdrawals cannot hide behind equal ID sets', async () => {
      assert.deepEqual(journalDifference(full, [...full, full[0]]), { missing: 1, extra: 0 });
      const edited = [{ ...full[0], at: full[0].at + 1 }, ...full.slice(1)];
      assert.deepEqual(journalDifference(full, edited), { missing: 1, extra: 1 });
      assert.deepEqual(journalDifference(full, full.slice().reverse()), { missing: 0, extra: 0 });
    });
    const wrongKey = { ...env, SERVER_TOKEN_SECRET: 'different-fixture-key' };
    const mismatch = await reviewRestore(fresh, database, { journal: createWithdrawalJournal(wrongKey), env: wrongKey });
    assert.equal(mismatch.status, 'HOLD');
    assert.equal((await reviewRestore(fresh, database, { journal, env: wrongKey })).status, 'HOLD');
    assert.equal((await reviewRestore(fresh, database, { journal })).status, 'HOLD');
    await fresh.query("INSERT INTO golf9_mail_entries (mail_id, data) VALUES ('removed-mail','{}')");
    await fresh.query("INSERT INTO golf9_results (result_id, data) VALUES ('removed-match','{}')");
    await fresh.query("INSERT INTO golf9_early_access_deliveries (delivery_id, data) VALUES ('removed-delivery','{}')");
    await fresh.query(`UPDATE golf9_users SET data = data || '{"pushNotifications":{"tokens":[{"token":"stale"}]},
      "knownDevices":[{"deviceHash":"older"}]}'::jsonb WHERE user_id = $1`, [b.id]);
    const held = await reviewRestore(fresh, database);
    assert.equal(held.status, 'HOLD');
    assert.equal(held.counts?.staleHistory, 5);
  } finally {
    await fresh.close();
  }
  t.diagnostic('Pre-deletion restore held; current restore requires human review; no promotion');
  t.diagnostic('Legacy and encrypted recovery contacts recognized after restart, in-memory test outbox only');
  t.diagnostic('Expected write failure rolled back; retry committed signup and feedback cleanup together');
  t.diagnostic('SQL confirmed; two restarts; deleted session refused; second session and case intact');
});

async function testRollback(db, at, env) {
  let fail = true;
  let now = at;
  const query = async (sql, params) => {
    if (fail && sql.includes("VALUES ('stateRevision'")) {
      fail = false;
      throw new Error('Simulated write failure before commit');
    }
    return sql.trim().startsWith('CREATE') ? db.exec(sql) : db.query(sql, params);
  };
  const persistence = new PostgresStore({ query, connect: async () => ({ query, release() {} }) });
  await db.query('INSERT INTO golf9_support_tickets (ticket_id, data) VALUES ($1, $2::jsonb)',
    ['linked', JSON.stringify({ ticketId: 'linked', earlyAccessSignupId: 'pending', message: 'Synthetic feedback' })]);
  const old = at - 400 * 86400000;
  for (const id of ['expired', 'recent', 'late', 'busy']) {
    const row = { deliveryId: id, status: id === 'busy' ? 'sending' : 'sent', campaignId: 'draft',
      signupId: 'other', createdAt: old, updatedAt: id === 'recent' ? at : old };
    await db.query('INSERT INTO golf9_early_access_deliveries (delivery_id, data) VALUES ($1,$2::jsonb)', [id, JSON.stringify(row)]);
  }
  // Age the fixture's real audit prefix rather than constructing a second
  // chain head alongside the audit records created during signup.
  await db.query("UPDATE golf9_admin_audit SET data = jsonb_set(data, '{createdAt}', $1::jsonb)", [String(old)]);
  const state = await persistence.load();
  // A delivery worker updated one row after the writer loaded its snapshot.
  await db.query("UPDATE golf9_early_access_deliveries SET data = jsonb_set(data, '{updatedAt}', $1::jsonb) WHERE delivery_id='late'", [String(at)]);
  const store = { signups: state.earlyAccessSignups, deliveries: state.earlyAccessDeliveries };
  const boundary = state.adminAudit.at(-1)?.entryHash || '';
  state.adminAudit.push({ auditId: 'audit-old', createdAt: old, previousHash: boundary, entryHash: 'last' });
  await db.query('INSERT INTO golf9_admin_audit (audit_id, data) VALUES ($1,$2::jsonb)', ['audit-old', JSON.stringify(state.adminAudit.at(-1))]);
  state.adminAudit.push({ auditId: 'audit-new', createdAt: at, previousHash: 'last', entryHash: 'current' });
  const job = createRetentionJob({
    store, clock: () => now, env,
    sweep: time => sweepPrivacy({
      early: store, admin: state, users: new Map(), clubs: new Map(),
    }, time, { PRIVACY_RETENTION_MODE: 'enforce' }),
    eraseLinked: (ids, time) => eraseSignupFeedback(state, ids, time),
    persist: plan => persistence.saveCritical(() => ({
      ...state, earlyAccessSignups: store.signups, earlyAccessDeliveries: store.deliveries,
    }), null, plan),
    notify: () => assert.fail('Unexpected renewal'),
  });
  const check = async exists => {
    const { rows } = await db.query(`SELECT
      EXISTS(SELECT 1 FROM golf9_early_access_signups WHERE email_hash = 'old') AS signup,
      EXISTS(SELECT 1 FROM golf9_support_tickets WHERE ticket_id = 'linked') AS ticket`);
    assert.deepEqual(rows, [{ signup: exists, ticket: exists }]);
    const saved = await persistence.load();
    assert.equal(saved.earlyAccessDeliveries.some(d => d.deliveryId === 'expired'), exists);
    assert.equal(saved.earlyAccessDeliveries.find(d => d.deliveryId === 'late').updatedAt, at);
    assert.equal(saved.earlyAccessDeliveries.find(d => d.deliveryId === 'busy').status, 'sending');
    assert.ok(saved.earlyAccessDeliveries.some(d => d.deliveryId === 'recent'));
    assert.equal(saved.adminAudit.some(row => row.auditId === 'audit-old'), exists);
    if (!exists) {
      assert.equal(saved.auditAnchor, 'last');
      assert.equal(saved.adminAudit[0].previousHash, saved.auditAnchor);
    }
  };
  await job.run();
  assert.ok(!fail && job.status().retry && !job.status().lastCompletedAt);
  await check(true);
  // Never advance the audit anchor when even one prefix row no longer qualifies.
  const dateAudit = time => db.query("UPDATE golf9_admin_audit SET data = jsonb_set(data, '{createdAt}', $1::jsonb) WHERE audit_id='audit-old'", [String(time)]);
  await dateAudit(at);
  now += 60_000;
  await job.run();
  assert.ok(job.status().retry && !job.status().lastCompletedAt);
  await check(true);
  await dateAudit(old);
  now += 60_000;
  await job.run();
  assert.equal(job.status().lastCompletedAt, now);
  await check(false);
}
