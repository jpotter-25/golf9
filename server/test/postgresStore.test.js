import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createDatabaseSslConfig, PostgresStore } from '../postgresStore.js';
import { writeAudit } from '../admin.js';
import { sweepPrivacy } from '../privacyRetention.js';

test('a legacy fork keeps all rows, extends a stable leaf and blocks disposal after restart', async () => {
  const row = (auditId, previousHash, createdAt) => ({ auditId, entryHash: auditId, previousHash, createdAt });
  const root = row('root', '', 1);
  const left = row('left', 'root', 2);
  const right = row('right', 'root', 2);
  const load = async values => {
    const store = new PostgresStore({
      query: async sql => ({ rows: sql.includes('FROM golf9_admin_audit') ? values.map(data => ({ data })) : [] }),
    });
    store.migrate = async () => {};
    return store.load();
  };
  const first = await load([left, right, root]);
  const second = await load([right, root, left]);
  assert.deepEqual(first.adminAudit, second.adminAudit);
  assert.deepEqual(first.adminAudit, [root, left, right]);
  const last = first.adminAudit.at(-1);
  writeAudit(first, {}, null, 'fixture');
  const added = first.adminAudit.at(-1);
  assert.equal(added.previousHash, last.entryHash);
  const reopened = await load([added, left, right, root]);
  assert.equal(reopened.adminAudit.at(-1).entryHash, added.entryHash);
  const state = { admin: reopened, early: {}, users: new Map(), clubs: new Map(), results: [] };
  const report = sweepPrivacy(state, Date.now() + 400 * 86400000, { PRIVACY_RETENTION_MODE: 'enforce' });
  assert.equal(report.summary.review.auditChain, 1);
  assert.deepEqual(report.disposal.auditIds, []);
  assert.deepEqual(reopened.adminAudit, [root, left, right, added]);
  assert.deepEqual((await load([left, root])).adminAudit, [root, left]);
});

test('writer holds the same session through full transactions and discards it only after draining', async () => {
  const log = [];
  const client = Object.assign(new EventEmitter(), {
    query: async sql => { log.push(sql); },
    release: destroy => log.push({ destroy }),
  });
  const store = new PostgresStore({ connect: async () => client, end: async () => log.push('end') });
  await store.acquireWriter();
  const first = await store.writeConnection();
  await first.query('BEGIN');
  const second = store.writeQuery('other');
  await first.query('COMMIT');
  first.release();
  await Promise.all([second, store.close()]);
  assert.match(log[0], /pg_advisory_lock/);
  assert.deepEqual(log.slice(1), ['BEGIN', 'COMMIT', 'other', { destroy: true }, 'end']);
  await assert.rejects(store.writeConnection(), /closing/);
});

test('loss of the locked session fences the queue and never replaces the connection', async () => {
  const errors = [];
  let connects = 0;
  const client = Object.assign(new EventEmitter(), { query: async () => {}, release() {} });
  const store = new PostgresStore({ connect: async () => { connects++; return client; } },
    { onFatalSaveError: error => errors.push(error.code) });
  await store.acquireWriter();
  const first = await store.writeConnection();
  const next = store.writeQuery('not allowed');
  client.emit('error', new Error('disconnected'));
  client.emit('end');
  first.release();
  await assert.rejects(next, { code: 'WRITER_SESSION_LOST' });
  await assert.rejects(store.writeConnection(), { code: 'WRITER_SESSION_LOST' });
  assert.deepEqual(errors, ['WRITER_SESSION_LOST']);
  assert.equal(connects, 1);
});

test('critical auth saves cancel debounce, serialize current snapshots, and propagate write failure', async () => {
  const store = new PostgresStore({});
  const snapshots = [];
  store.save = async snapshot => { snapshots.push(snapshot); };
  let revision = 1;
  store.scheduleSave(() => ({ stale: true }));
  const first = store.saveCritical(() => ({ revision }));
  revision = 2;
  const second = store.saveCritical(() => ({ revision }));
  await Promise.all([first, second]);
  assert.deepEqual(snapshots, [{ revision: 2 }, { revision: 2 }]);
  assert.equal(store.pendingSave, null);
  assert.equal(store.pendingStateFactory, null);
  store.save = async () => { throw Object.assign(new Error('write failed'), { code: '40001' }); };
  await assert.rejects(store.saveCritical(() => ({})), /write failed/);
  await store.lastSave;
  assert.equal(store.lastSaveErrorCode, '40001');
});

test('background failures keep only safe operational codes, never SQL details or callback errors', async t => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args));
  const failure = Object.assign(new Error('private-fixture connection'), {
    code: '23514', detail: 'private-fixture user row', query: 'private-fixture request',
  });
  const store = new PostgresStore({ query: async () => { throw failure; } }, {
    onFatalSaveError: () => { throw new Error('private-fixture callback'); },
  });
  store.save = async () => { throw failure; };
  store.scheduleSave(() => ({}));
  await store.flush();
  assert.equal(store.lastSaveErrorCode, '23514');
  store.recordSaveFailure({ code: 'WRITER_SESSION_LOST' });
  assert.equal(logged.length, 2);
  assert.ok(logged.every(args => args.every(value => typeof value === 'string')));
  assert.match(JSON.stringify(logged), /23514/);
  assert.doesNotMatch(JSON.stringify(logged), /private-fixture/);
  failure.code = 'private-fixture@invalid.test';
  store.recordSaveFailure(failure);
  assert.equal(store.lastSaveErrorCode, 'DATABASE_SAVE_FAILED');
  assert.equal((await store.healthCheck()).errorCode, 'DATABASE_QUERY_FAILED');
  assert.doesNotMatch(JSON.stringify(store.runtimeStatus()), /private-fixture/);
});

test('background saves coalesce while blocked and snapshot the latest state when execution starts', async () => {
  const store = new PostgresStore({});
  const snapshots = [];
  let unblock;
  store.lastSave = new Promise(resolve => { unblock = resolve; });
  store.save = async snapshot => snapshots.push(snapshot);
  let revision = 0;
  for (let i = 0; i < 100; i++) {
    revision++;
    store.pendingStateFactory = () => ({ revision });
    store.queueBackgroundSave();
  }
  unblock();
  await store.flush();
  assert.deepEqual(snapshots, [{ revision: 100 }]);
  assert.equal(store.pendingStateFactory, null);
  assert.equal(store.backgroundSaveQueued, false);
});

test('critical auth replaces a queued background snapshot and still waits for durable commit', async () => {
  const store = new PostgresStore({});
  const snapshots = [];
  let unblock;
  store.lastSave = new Promise(resolve => { unblock = resolve; });
  store.save = async snapshot => snapshots.push(snapshot);
  store.pendingStateFactory = () => ({ obsolete: true });
  store.queueBackgroundSave();
  const critical = store.saveCritical(() => ({ tokenConsumed: true }));
  assert.deepEqual(snapshots, []);
  unblock(); await critical;
  assert.deepEqual(snapshots, [{ tokenConsumed: true }]);
});

test('snapshot inserts batch ordinary and audit rows without changing merge or transaction semantics', async () => {
  const queries = [];
  const store = new PostgresStore({ connect: async () => ({
    query: async (sql, params = []) => { queries.push({ sql, params }); return { rows: [{ value: 4 }] }; },
    release() {},
  }) });
  store.migrate = async () => {};
  store.stateRevision = 4;
  const users = Array.from({ length: 401 }, (_, i) => ({ userId: `user-${i}`, displayName: `name-'${i}` }));
  await store.save({ users, adminAudit: [{ auditId: 'a' }, { auditId: 'a' }],
    earlyAccessSignups: [{ emailHash: 'hash', updatedAt: 10 }, { emailHash: 'hash', updatedAt: 11 }] });
  const batches = queries.filter(q => /INSERT INTO golf9_users /.test(q.sql));
  assert.equal(batches.length, 3);
  assert.deepEqual(batches.map(q => q.params.length), [400, 400, 2]);
  const stored = batches.flatMap(q => q.params.filter((_, index) => index % 2 === 1).map(JSON.parse));
  assert.deepEqual(stored, users);
  assert.ok(batches.every(q => !q.sql.includes("name-'")), 'Data stays parameterized');
  const audit = queries.find(q => /INSERT INTO golf9_admin_audit /.test(q.sql));
  assert.match(audit.sql, /ON CONFLICT \(audit_id\) DO NOTHING/);
  assert.ok(!queries.some(q => /DELETE FROM golf9_admin_audit/.test(q.sql)));
  const signups = queries.filter(q => /INSERT INTO golf9_early_access_signups /.test(q.sql));
  assert.equal(signups.length, 2);
  assert.ok(signups.every(q => /WHERE COALESCE/.test(q.sql)));
  assert.equal(queries[0].sql, 'BEGIN');
  assert.equal(queries.at(-1).sql, 'COMMIT');
  assert.equal(store.stateRevision, 5);
});

test('a failed insert batch rolls back the complete snapshot without advancing its revision', async () => {
  const statements = [];
  let released = false;
  const store = new PostgresStore({ connect: async () => ({
    query: async sql => {
      statements.push(sql);
      if (/INSERT INTO golf9_users /.test(sql)) throw new Error('test insert failure');
      return { rows: [{ value: 9 }] };
    }, release() { released = true; },
  }) });
  store.migrate = async () => {};
  store.stateRevision = 9;
  await assert.rejects(store.save({ users: [{ userId: 'x' }] }), /test insert failure/);
  assert.equal(store.stateRevision, 9);
  assert.equal(statements.at(-1), 'ROLLBACK');
  assert.equal(statements.includes('COMMIT'), false);
  assert.equal(released, true);
});

const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIDHTCCAgWgAwIBAgIUMh2M6Z9G+ops/2s25awW2uIe9zUwDQYJKoZIhvcNAQEL
BQAwHjEcMBoGA1UEAwwTbmluZWJlbG93LXRlc3Qtcm9vdDAeFw0yNjA4MjAwMDM2
MThaFw0zNjA4MTcwMDM2MThaMB4xHDAaBgNVBAMME25pbmViZWxvdy10ZXN0LXJv
b3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCwj4uor3HO4v5mqwPn
k1q4OgAc49c/Ueb3+qx01Lzz7oAAhHKpb7FP/IFpGRIHPuo/yyEkAOtyYOns/25S
AbLO1YBCskgwRhnZBrF2f2Y7tyhVMkKXWfGyiDbuBrhczZ1KIQUgAVqXl8zSvPCo
FkxQwipxv3QVU4FCaFYDqFHibBPHmlJuF54ZWvispCTaeHZ8bo1PQdYyg1YxccJG
lo5FwD5um8bMU0/vx+Ju8b1IodzIomj8d0Un3MY2wg59W0Olnld41MXD/ksEDvIv
UPPSZaX4sy9XxqfIxtzY4FMie8FdvQ0rwRctX3gQrJkQVcNNdp1BFk8mlG/QM8fV
WcQrAgMBAAGjUzBRMB0GA1UdDgQWBBQxiiYF5P5ZVrqIAzQ6EgaZlKh5IzAfBgNV
HSMEGDAWgBQxiiYF5P5ZVrqIAzQ6EgaZlKh5IzAPBgNVHRMBAf8EBTADAQH/MA0G
CSqGSIb3DQEBCwUAA4IBAQBCGEDyE/imQG214/u2lOup7m+4k9yqTr8L8OkJ+0Xs
JvBtu/E7ZbkMa0ux8Z5xlOYSeR30xrvRk106Z0k0b9wCexXrHhtL0jQ1rFqhqs4U
xD9q19OH/f+SU9hl9cAIUpKc8ts2Y3UUQrZMiM5ts6qY7ig50vJodB7E2nlD/uYn
OOrvGVCnbzRPvRHJFxtZxmyOtyTlVleT7DeW6cHKVthmooiFFY31uDMS4oU/i+en
mHSMLRiPHBozNGQn+LKfLspHCv5g3kW6WZBmFJ7ITmQQ6pqXPzdmna7hnPAdnp4p
+Bm5PzSru9D2yjLyL6E85G3p9DmMsXnPBSF2GecbgiFh
-----END CERTIFICATE-----`;
const TEST_CA_SHA256 = '21:45:BF:C1:3E:BC:A9:C0:38:3E:C1:8D:A6:4C:1B:C8:9F:29:83:CE:A8:3D:5C:C1:F4:05:71:2A:1C:27:7B:F0';

test('database TLS pins the Railway CA while accepting only its documented localhost certificate name', () => {
  const ssl = createDatabaseSslConfig('postgresql://user:password@postgres.railway.internal:5432/ninebelow', {
    NODE_ENV: 'production',
    DATABASE_SSL: '1',
    DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    DATABASE_SSL_CA: TEST_CA,
    DATABASE_SSL_CA_SHA256: TEST_CA_SHA256,
    DATABASE_SSL_RAILWAY_PRIVATE_HOSTNAME_COMPAT: '1',
  });

  assert.equal(ssl.rejectUnauthorized, true);
  assert.equal(ssl.ca, TEST_CA);
  assert.equal(typeof ssl.checkServerIdentity, 'function');
  assert.equal(ssl.checkServerIdentity('postgres.railway.internal', {
    subject: { CN: 'localhost' },
    subjectaltname: 'DNS:localhost',
  }), undefined);

  const unrelatedCertificate = ssl.checkServerIdentity('postgres.railway.internal', {
    subject: { CN: 'attacker.invalid' },
    subjectaltname: 'DNS:attacker.invalid',
  });
  assert.equal(unrelatedCertificate.code, 'ERR_TLS_CERT_ALTNAME_INVALID');

  const unrelatedHost = ssl.checkServerIdentity('other.railway.internal', {
    subject: { CN: 'localhost' },
    subjectaltname: 'DNS:localhost',
  });
  assert.equal(unrelatedHost.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
});

test('database TLS rejects invalid pins and connection-string TLS overrides', () => {
  const env = {
    NODE_ENV: 'production',
    DATABASE_SSL: '1',
    DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    DATABASE_SSL_CA: TEST_CA,
    DATABASE_SSL_CA_SHA256: `00${TEST_CA_SHA256.replace(/:/g, '').slice(2)}`,
  };
  assert.throws(
    () => createDatabaseSslConfig('postgresql://postgres.railway.internal/ninebelow', env),
    /does not match DATABASE_SSL_CA_SHA256/,
  );
  assert.throws(
    () => createDatabaseSslConfig('postgresql://postgres.railway.internal/ninebelow?sslmode=require', {}),
    /cannot contain TLS parameters/,
  );
  assert.throws(
    () => createDatabaseSslConfig('postgresql://postgres.railway.internal/ninebelow', {
      DATABASE_SSL: '1',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
      DATABASE_SSL_CA: TEST_CA,
      DATABASE_SSL_RAILWAY_PRIVATE_HOSTNAME_COMPAT: '1',
    }),
    /requires verified TLS, a CA certificate, and its SHA-256 fingerprint/,
  );
  assert.throws(
    () => createDatabaseSslConfig('postgresql://db.example.com/ninebelow', {
      DATABASE_SSL: '1',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
      DATABASE_SSL_CA: TEST_CA,
      DATABASE_SSL_CA_SHA256: TEST_CA_SHA256,
      DATABASE_SSL_RAILWAY_PRIVATE_HOSTNAME_COMPAT: '1',
    }),
    /limited to \*\.railway\.internal/,
  );
});

test('database TLS preserves ordinary verified TLS without Railway compatibility', () => {
  const ssl = createDatabaseSslConfig('postgresql://db.example.com/ninebelow', {
    DATABASE_SSL: '1',
    DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    DATABASE_SSL_CA: TEST_CA,
  });
  assert.equal(ssl.rejectUnauthorized, true);
  assert.equal(ssl.ca, TEST_CA);
  assert.equal('checkServerIdentity' in ssl, false);
});

test('hosted database connections cannot disable certificate verification', () => {
  assert.throws(
    () => createDatabaseSslConfig('postgresql://postgres.railway.internal/ninebelow', {
      RAILWAY_ENVIRONMENT_ID: 'preview-environment',
      DATABASE_SSL: '0',
    }),
    /cannot be disabled/i,
  );
  assert.throws(
    () => createDatabaseSslConfig('postgresql://postgres.railway.internal/ninebelow', {
      RAILWAY_ENVIRONMENT_ID: 'preview-environment',
      DATABASE_SSL: '1',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '0',
    }),
    /cannot be disabled in hosted environments/i,
  );
});

test('postgres health checks report live query latency without exposing database errors', async () => {
  const successful = new PostgresStore({
    query: async sql => {
      assert.match(sql, /SELECT 1 AS ok/);
      return { rows: [{ ok: 1 }] };
    },
  });
  const healthy = await successful.healthCheck();
  assert.equal(healthy.ok, true);
  assert.equal(typeof healthy.latencyMs, 'number');
  assert.equal(successful.runtimeStatus().lastHealthSuccessAt, healthy.checkedAt);

  const failed = new PostgresStore({
    query: async () => {
      const error = new Error('postgresql://user:password@secret-host/database');
      error.code = 'ECONNREFUSED';
      throw error;
    },
  });
  const unhealthy = await failed.healthCheck();
  assert.deepEqual(Object.keys(unhealthy).sort(), ['checkedAt', 'errorCode', 'latencyMs', 'ok']);
  assert.equal(unhealthy.ok, false);
  assert.equal(unhealthy.errorCode, 'ECONNREFUSED');
  assert.doesNotMatch(JSON.stringify(unhealthy), /password|secret-host/);
});

test('postgres store loads and saves economy config metadata', async () => {
  const savedQueries = [];
  const client = {
    query: async (sql, params = []) => {
      savedQueries.push({ sql, params });
      return { rows: [] };
    },
    release() {},
  };
  const pool = {
    query: async sql => {
      if (/SELECT key, value FROM golf9_meta/.test(sql)) {
        return {
          rows: [
            { key: 'rankedSeason', value: { id: 'season-one' } },
            { key: 'competitiveConfig', value: { live: { placementMatchesRequired: 5 } } },
            { key: 'economyConfig', value: { wagerTables: [{ id: 'wager-50000', buyIn: 50000 }] } },
            { key: 'notificationConfig', value: { enabled: true, types: { turn: { title: 'Turn ready' } } } },
            { key: 'afkConfig', value: { takeoverMisses: 2, coinPenalty: 100 } },
            { key: 'forfeitConfig', value: { rankedRollingWindowHours: 48, rankedRollingLockMinutes: [30, 240] } },
            { key: 'releasePolicy', value: { revision: 3, entries: { 'playtest.android': { latestBuild: 43 } } } },
            { key: 'earlyAccessConfig', value: { enrollmentStatus: 'paused' } },
          ],
        };
      }
      if (/SELECT data FROM golf9_early_access_signups/.test(sql)) return { rows: [{ data: { signupId: 'signup-1', emailHash: 'hash-1' } }] };
      if (/SELECT data FROM golf9_early_access_campaigns/.test(sql)) return { rows: [{ data: { campaignId: 'campaign-1', status: 'draft' } }] };
      if (/SELECT data FROM golf9_early_access_deliveries/.test(sql)) return { rows: [{ data: { deliveryId: 'delivery-1', campaignId: 'campaign-1', signupId: 'signup-1' } }] };
      return { rows: [] };
    },
    connect: async () => client,
  };
  const store = new PostgresStore(pool);

  const loaded = await store.load();
  assert.equal(loaded.economyConfig.wagerTables[0].buyIn, 50000);
  assert.equal(loaded.notificationConfig.types.turn.title, 'Turn ready');
  assert.equal(loaded.afkConfig.takeoverMisses, 2);
  assert.deepEqual(loaded.forfeitConfig.rankedRollingLockMinutes, [30, 240]);
  assert.equal(loaded.releasePolicy.entries['playtest.android'].latestBuild, 43);
  assert.equal(loaded.earlyAccessConfig.enrollmentStatus, 'paused');
  assert.equal(loaded.earlyAccessSignups[0].signupId, 'signup-1');
  assert.equal(loaded.earlyAccessCampaigns[0].campaignId, 'campaign-1');
  assert.equal(loaded.earlyAccessDeliveries[0].deliveryId, 'delivery-1');

  await store.save({
    rankedSeason: { id: 'season-two' },
    competitiveConfig: { live: { placementMatchesRequired: 7 } },
    economyConfig: { wagerTables: [{ id: 'wager-25000', buyIn: 25000 }] },
    notificationConfig: { enabled: false },
    afkConfig: { takeoverMisses: 3, coinPenalty: 250 },
    forfeitConfig: { rankedRollingWindowHours: 12, rankedRollingLockMinutes: [10, 60] },
    releasePolicy: { revision: 4, entries: { 'playtest.android': { latestBuild: 44 } } },
    earlyAccessConfig: { enrollmentStatus: 'open' },
    earlyAccessSignups: [{ signupId: 'signup-2', emailHash: 'hash-2' }],
    earlyAccessCampaigns: [{ campaignId: 'campaign-2', status: 'draft' }],
    earlyAccessDeliveries: [{ deliveryId: 'delivery-2', campaignId: 'campaign-2', signupId: 'signup-2' }],
  });

  const economySave = savedQueries.find(query => query.params[0] === 'economyConfig');
  assert.ok(economySave);
  assert.equal(JSON.parse(economySave.params[1]).wagerTables[0].buyIn, 25000);
  const notificationSave = savedQueries.find(query => query.params[0] === 'notificationConfig');
  assert.ok(notificationSave);
  assert.equal(JSON.parse(notificationSave.params[1]).enabled, false);
  const afkSave = savedQueries.find(query => query.params[0] === 'afkConfig');
  assert.ok(afkSave);
  assert.equal(JSON.parse(afkSave.params[1]).coinPenalty, 250);
  const forfeitSave = savedQueries.find(query => query.params[0] === 'forfeitConfig');
  assert.ok(forfeitSave);
  assert.deepEqual(JSON.parse(forfeitSave.params[1]).rankedRollingLockMinutes, [10, 60]);
  const releasePolicySave = savedQueries.find(query => query.params[0] === 'releasePolicy');
  assert.ok(releasePolicySave);
  assert.equal(JSON.parse(releasePolicySave.params[1]).entries['playtest.android'].latestBuild, 44);
  const earlyAccessConfigSave = savedQueries.find(query => query.params[0] === 'earlyAccessConfig');
  assert.ok(earlyAccessConfigSave);
  assert.equal(JSON.parse(earlyAccessConfigSave.params[1]).enrollmentStatus, 'open');
  assert.ok(savedQueries.some(query => query.params[0] === 'hash-2'));
  assert.ok(savedQueries.some(query => query.params[0] === 'campaign-2'));
  assert.ok(savedQueries.some(query => query.params[0] === 'delivery-2'));
});

test('postgres snapshot writes are fenced when another process advanced state', async () => {
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      if (/SELECT value FROM golf9_meta/.test(sql)) return { rows: [{ value: 2 }] };
      return { rows: [] };
    },
    release() {},
  };
  const store = new PostgresStore({
    query: async () => ({ rows: [] }),
    connect: async () => client,
  });
  store.stateRevision = 1;

  await assert.rejects(
    () => store.save({}),
    error => error?.code === 'STALE_STATE_WRITE',
  );
  assert.ok(queries.some(sql => /FOR UPDATE/.test(sql)));
  assert.ok(queries.includes('ROLLBACK'));
  assert.equal(queries.includes('COMMIT'), false);
});

test('queued stale snapshot writes notify the fatal-save handler once', async () => {
  const fatalCodes = [];
  const client = {
    async query(sql) {
      if (/SELECT value FROM golf9_meta/.test(sql)) return { rows: [{ value: 2 }] };
      return { rows: [] };
    },
    release() {},
  };
  const store = new PostgresStore({
    query: async () => ({ rows: [] }),
    connect: async () => client,
  }, {
    onFatalSaveError: error => fatalCodes.push(error.code),
  });
  store.stateRevision = 1;

  store.scheduleSave(() => ({}));
  await store.flush();
  store.scheduleSave(() => ({}));
  await store.flush();

  assert.deepEqual(fatalCodes, ['STALE_STATE_WRITE']);
  assert.equal(store.runtimeStatus().lastSaveErrorCode, 'STALE_STATE_WRITE');
});

test('mail reward claim locks and updates the user and mail entry in one transaction', async () => {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/SELECT value FROM golf9_meta/.test(sql)) return { rows: [{ value: 0 }] };
      if (/SELECT data FROM golf9_users/.test(sql)) return { rows: [{ data: { userId: 'user-1', currency: { coins: 10 } } }] };
      if (/SELECT data FROM golf9_mail_entries/.test(sql)) return { rows: [{ data: { mailId: 'mail-1', claimedAt: null } }] };
      return { rows: [] };
    },
    release() {},
  };
  const store = new PostgresStore({
    query: async () => ({ rows: [] }),
    connect: async () => client,
  });

  const claimed = await store.mutateMailClaim({ userId: 'user-1', mailId: 'mail-1' }, (user, mail) => {
    user.currency.coins += 25;
    mail.claimedAt = 123;
    return { ok: true };
  });

  assert.equal(claimed.user.currency.coins, 35);
  assert.equal(claimed.mail.claimedAt, 123);
  assert.ok(queries.some(query => /golf9_users.+FOR UPDATE/s.test(query.sql)));
  assert.ok(queries.some(query => /golf9_mail_entries.+FOR UPDATE/s.test(query.sql)));
  assert.ok(queries.some(query => /UPDATE golf9_users/.test(query.sql)));
  assert.ok(queries.some(query => /UPDATE golf9_mail_entries/.test(query.sql)));
  assert.ok(queries.some(query => query.sql === 'COMMIT'));
});

test('postgres delivery claims use row locking and return campaign context', async () => {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/SELECT delivery_id, data/.test(sql)) {
        return {
          rows: [{
            delivery_id: 'delivery-1',
            data: {
              deliveryId: 'delivery-1',
              campaignId: 'campaign-1',
              signupId: 'signup-1',
              status: 'queued',
              attempts: 1,
              nextAttemptAt: 100,
              updatedAt: 100,
            },
          }],
        };
      }
      if (/SELECT data FROM golf9_early_access_campaigns/.test(sql)) return { rows: [{ data: { campaignId: 'campaign-1', status: 'scheduled' } }] };
      if (/SELECT data FROM golf9_early_access_signups/.test(sql)) return { rows: [{ data: { signupId: 'signup-1', emailHash: 'hash-1', consentStatus: 'confirmed' } }] };
      return { rows: [] };
    },
    release() {},
  };
  const pool = {
    query: async () => ({ rows: [] }),
    connect: async () => client,
  };
  const store = new PostgresStore(pool);
  const claimed = await store.claimEarlyAccessDelivery({ now: 1_000, leaseMs: 5_000 });
  assert.equal(claimed.delivery.status, 'sending');
  assert.equal(claimed.delivery.attempts, 2);
  assert.equal(claimed.delivery.leaseExpiresAt, 6_000);
  assert.equal(claimed.campaign.campaignId, 'campaign-1');
  assert.equal(claimed.signup.signupId, 'signup-1');
  assert.ok(queries.some(query => /FOR UPDATE SKIP LOCKED/.test(query.sql)));
});

test('postgres queue completion updates only lifecycle fields on a still-consented signup', async () => {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      return { rows: [] };
    },
    release() {},
  };
  const store = new PostgresStore({ connect: async () => client });
  await store.saveEarlyAccessQueueContext({
    delivery: { deliveryId: 'delivery-1', updatedAt: 10 },
    campaign: { campaignId: 'campaign-1', updatedAt: 10 },
    signup: {
      emailHash: 'hash-1',
      signupId: 'signup-1',
      consentRefreshedAt: 5,
      testerStage: 'invited',
      invitedAt: 10,
      updatedAt: 10,
      consentStatus: 'confirmed',
      contactEncrypted: 'must-not-be-written-by-the-queue',
      activatedUserId: 'stale-player',
      activatedAt: 9,
    },
  });

  const signupUpdate = queries.find(query => /UPDATE golf9_early_access_signups/.test(query.sql));
  assert.ok(signupUpdate);
  assert.match(signupUpdate.sql, /consentStatus/);
  assert.match(signupUpdate.sql, /erasedAt/);
  const written = JSON.parse(signupUpdate.params[1]);
  assert.equal(written.testerStage, 'invited');
  assert.equal('contactEncrypted' in written, false);
  assert.equal('activatedUserId' in written, false);
  assert.equal('activatedAt' in written, false);
  assert.equal('consentStatus' in written, false);
});
