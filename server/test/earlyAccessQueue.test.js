import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import * as early from '../earlyAccess.js';

// Exercise the actual queue orchestration, including both await boundaries.
// No app startup, persistent connection, real recipients or transport.
const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const start = source.indexOf('async function processEarlyAccessEmailQueue(');
const end = source.indexOf('function publicSupportHoneypotFilled(', start);
assert.ok(start > 0 && end > start);
const worker = source.slice(start, end);
const at = Date.now();

async function exercise(change, expected, expectedSends = 0, rejectFirstSave = false) {
  const signup = { signupId: 's', emailHash: 'hash', contactEncrypted: 'fake', consentStatus: 'confirmed',
    consentRefreshedAt: at - 500, testerStage: 'selected', platforms: ['android'], updatedAt: at };
  const campaign = { campaignId: 'c', status: 'scheduled', type: 'selection', targetPlatform: 'android', updatedAt: at };
  const delivery = { deliveryId: 'd', signupId: 's', campaignId: 'c', status: 'queued', createdAt: at,
    updatedAt: at, inviteCodeEncrypted: 'unused' };
  const store = early.normalizeEarlyAccessStore({ signups: [signup], campaigns: [campaign], deliveries: [delivery] });
  const db = structuredClone({ signup, campaign, delivery });
  Object.assign(db.delivery, { status: 'sending', attempts: 1, leaseExpiresAt: at + 300000 });
  const saved = [];
  let sends = 0;
  const errors = [];
  const context = {
    ...early, process: { env: {} }, console: { error: () => errors.push('unexpected error') },
    earlyAccessStore: store, earlyAccessDeliveryRunning: false, storeReady: true,
    earlyAccessCampaignEmailStatus: () => ({ enabled: true }), lastEarlyAccessDeliveryAt: 0,
    EARLY_ACCESS_EMAILS_PER_MINUTE: 1, EARLY_ACCESS_POSTAL_ADDRESS: '', EARLY_ACCESS_REPLY_TO: '', PUBLIC_API_URL: '',
    postgresStore: {
      async claimEarlyAccessDelivery() { change('claim', store, db); return db; },
      async getEarlyAccessSignup() { change('read', store, db); return structuredClone(db.signup); },
      async saveEarlyAccessQueueContext(claim) {
        if (rejectFirstSave && !errors.length) throw new Error('Synthetic persistence error');
        saved.push(claim);
      },
    },
    renderEarlyAccessCampaignEmail: () => ({}),
    sendTransactionalEmail: async () => { sends++; return { accepted: ['fake'] }; },
  };
  runInNewContext(worker, context);
  await context.processEarlyAccessEmailQueue();
  assert.equal(errors.length, rejectFirstSave ? 1 : 0);
  assert.equal(sends, expectedSends);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].delivery.status, expected);
  assert.equal(saved[0].delivery.inviteCodeEncrypted, '');
  if (!expectedSends) assert.equal(saved[0].signup, undefined);
  else assert.equal(saved[0].signup, signup);
  return store;
}

test('matching SQL and live consent permit exactly one simulated handoff', async () => {
  const store = await exercise(() => {}, 'sent', 1);
  assert.equal(store.signups[0].testerStage, 'onboarding');
});

for (const phase of ['claim', 'read']) {
  test('equal timestamp withdrawal survives the ' + phase + ' await', async () => {
    const store = await exercise((step, live) => {
      if (step === phase) early.updateEarlyAccessSignup(live, 's', { unsubscribe: true }, null, { now: at });
    }, 'skipped');
    assert.equal(store.signups[0].consentStatus, 'unsubscribed');
  });
  test('a removed signup cannot be resurrected during ' + phase, async () => {
    const store = await exercise((step, live) => {
      if (step === phase) live.signups = [];
    }, 'skipped');
    assert.equal(store.signups.length, 0);
  });
}

test('cancelled campaign cannot be restored by a stale SQL lease', async () => {
  const store = await exercise((step, live) => {
    if (step === 'claim') early.cancelEarlyAccessCampaign(live, 'c', { now: at });
  }, 'skipped');
  assert.equal(store.campaigns[0].status, 'cancelled');
});

for (const phase of ['claim', 'read']) for (const status of ['skipped', 'sent', 'failed', 'missing']) {
  test('stale database result cannot replace a ' + status + ' delivery during ' + phase, async () => {
    const store = await exercise((step, live) => {
      if (step !== phase) return;
      if (status === 'missing') live.deliveries.length = 0;
      else Object.assign(live.deliveries[0], { status, inviteCodeEncrypted: '', sentAt: status === 'sent' ? at : null });
    }, status === 'missing' ? 'skipped' : status);
    assert.equal(store.deliveries.length, status === 'missing' ? 0 : 1);
    if (status !== 'missing') assert.equal(store.deliveries[0].status, status);
  });
}

test('a skipped delivery remains terminal when the first skip write fails mid-wave', async () => {
  const store = await exercise((step, live, db) => {
    if (step !== 'read') return;
    live.deliveries.push({ ...live.deliveries[0], deliveryId: 'other', signupId: 'other', status: 'queued' });
    db.signup = null;
  }, 'skipped', 0, true);
  assert.equal(store.deliveries[0].status, 'skipped');
  assert.equal(store.deliveries[1].status, 'queued');
});

for (const value of [0, null, 'false']) {
  test('a malformed renewal flag blocks transport at the final database read: ' + JSON.stringify(value), async () => {
    await exercise((step, live, db) => {
      if (step === 'read') db.signup.needsReconfirmation = value;
    }, 'skipped');
  });
}

test('reject an expired SQL lease before contacting the transport', async () => {
  await exercise((step, live, db) => {
    if (step === 'claim') db.delivery.leaseExpiresAt = at - 1;
  }, 'skipped');
});

for (const phase of ['claim', 'read']) {
  test('do not substitute changed persisted contact details during ' + phase, async () => {
    const store = await exercise((step, live, db) => {
      if (step === phase) db.signup.contactEncrypted = 'replacement';
    }, 'skipped');
    assert.equal(store.signups[0].contactEncrypted, 'fake');
  });
}
