import assert from 'node:assert/strict';
import test from 'node:test';
import { createRetentionJob } from '../retentionJob.js';
import {
  adminEarlyAccessSignups,
  applyEarlyAccessRetention,
  canSendEarlyAccessConfirmation,
  cancelEarlyAccessCampaign,
  claimEarlyAccessDelivery,
  completeEarlyAccessDelivery,
  completeEarlyAccessOnboarding,
  confirmEarlyAccessSignup,
  createEarlyAccessCampaign,
  decryptEarlyAccessContact,
  earlyAccessCsv,
  earlyAccessConfirmationEmail,
  earlyAccessPreferences,
  earlyAccessSecurityStatus,
  encryptEarlyAccessContact,
  eraseEarlyAccessSignup,
  failEarlyAccessDelivery,
  markEarlyAccessActivated,
  normalizeEarlyAccessStore,
  publicEarlyAccessConfig,
  renderEarlyAccessCampaignEmail,
  retryEarlyAccessCampaignFailures,
  scheduleEarlyAccessCampaign,
  submitEarlyAccessSignup,
  unsubscribeEarlyAccess,
  updateEarlyAccessSignup,
  updateEarlyAccessConfig,
  validateEarlyAccessFeedback,
} from '../earlyAccess.js';

const env = {
  NODE_ENV: 'test',
  EARLY_ACCESS_PII_KEY: 'test-pii-key-that-is-at-least-thirty-two-characters',
  EARLY_ACCESS_TOKEN_SECRET: 'test-token-secret-that-is-at-least-thirty-two-characters',
};

function openStore() {
  const store = normalizeEarlyAccessStore({});
  updateEarlyAccessConfig(store, { enrollmentStatus: 'open', statusMessage: 'Open for testing.' });
  return store;
}

function signupBody(overrides = {}) {
  return {
    email: 'tester@example.com',
    firstName: 'Taylor',
    platforms: ['android'],
    webFuture: true,
    consent: true,
    ageConfirmed: true,
    source: 'partner-meeting',
    ...overrides,
  };
}

const originalPolicy = 'privacy-2026-08-18';
const revisedPolicy = 'privacy-2026-12-25';
function originalConsent(store) {
  const { signup } = confirmedSignup(store);
  signup.policyVersion = originalPolicy;
  for (const event of signup.consentHistory) event.policyVersion = originalPolicy;
  return signup;
}

test('signup uses the served privacy revision, not the original effective date or a submitted value', () => {
  const store = openStore();
  store.config.policyVersion = originalPolicy;
  assert.equal(publicEarlyAccessConfig(store).policyVersion, revisedPolicy);
  const result = submitEarlyAccessSignup(store, signupBody({ policyVersion: 'wrong' }), { env, now: 1_000_000 });
  assert.equal(result.signup.policyVersion, revisedPolicy);
  assert.equal(result.signup.consentHistory.at(-1).policyVersion, revisedPolicy);
  assert.equal(result.signup.consentVersion, 'early-access-2026-08-18');
});

test('a pending preferences request cannot relabel confirmed consent; confirmation applies the offered revision', () => {
  const store = openStore();
  const signup = originalConsent(store);
  const request = submitEarlyAccessSignup(store, signupBody(), { env, now: 2_000_000 });
  assert.equal(signup.policyVersion, originalPolicy);
  assert.equal(signup.consentHistory.at(-1).policyVersion, revisedPolicy);
  const resumed = JSON.parse(JSON.stringify(store));
  const result = confirmEarlyAccessSignup(resumed, request.confirmationToken, { env, now: 2_000_001 });
  assert.equal(result.signup.policyVersion, revisedPolicy);
  assert.deepEqual(result.signup.consentHistory.map(e => e.policyVersion),
    [originalPolicy, originalPolicy, revisedPolicy, revisedPolicy]);
});

test('a renewal only applies its policy version after confirmation, never on expiry', () => {
  const store = openStore();
  const signup = originalConsent(store);
  const now = signup.consentRefreshedAt + 730 * 86400000;
  const [offer] = applyEarlyAccessRetention(store, { env, now }).reconfirmations;
  assert.equal(signup.policyVersion, originalPolicy);
  assert.equal(signup.consentHistory.at(-1).policyVersion, revisedPolicy);
  const expired = JSON.parse(JSON.stringify(store));
  applyEarlyAccessRetention(expired, { env, now: now + 30 * 86400000 });
  assert.equal(expired.signups[0].policyVersion, originalPolicy);
  assert.equal(confirmEarlyAccessSignup(store, offer.confirmationToken, { env, now: now + 1 }).signup.policyVersion, revisedPolicy);
});

test('a pending link from the prior notice does not claim a later revision after restart', () => {
  const store = openStore();
  const request = submitEarlyAccessSignup(store, signupBody(), { env, now: 1_000_000 });
  request.signup.policyVersion = originalPolicy;
  request.signup.consentHistory.at(-1).policyVersion = originalPolicy;
  const resumed = JSON.parse(JSON.stringify(store));
  const result = confirmEarlyAccessSignup(resumed, request.confirmationToken, { env, now: 1_000_001 });
  assert.equal(result.signup.policyVersion, originalPolicy);
  assert.equal(result.signup.consentHistory.at(-1).policyVersion, originalPolicy);
});

function confirmedSignup(store, at = 1_000_000, body = signupBody()) {
  const submitted = submitEarlyAccessSignup(store, body, { env, now: at, ipHash: 'ip-hash' });
  assert.equal(submitted.queued, true);
  const confirmed = confirmEarlyAccessSignup(store, submitted.confirmationToken, { env, now: at + 1000 });
  assert.equal(confirmed.ok, true);
  return { submitted, signup: confirmed.signup };
}

test('failed retention retries the same batch without overlapping or sending before commit', async () => {
  const day = 86_400_000;
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const pending = submitEarlyAccessSignup(store, signupBody({ email: 'unused@example.com' }), { env, now: 2_000_000 });
  let now = signup.consentRefreshedAt + 730 * day;
  let resume;
  const batches = [];
  const notices = [];
  const job = createRetentionJob({
    store, env, clock: () => now, eraseLinked: () => 0,
    persist: async batch => {
      batches.push(batch);
      if (batches.length === 1) {
        await new Promise(resolve => { resume = resolve; });
        throw new Error('simulated');
      }
    },
    notify: message => notices.push(message.signup.signupId),
  });
  const first = job.run();
  await job.run();
  assert.equal(job.status().running, true);
  assert.equal(batches.length, 1);
  resume();
  await first;
  assert.deepEqual(job.status(), { retry: true, running: false, lastCompletedAt: null, nextAt: now + 60_000 });
  now += 59_999;
  await job.run();
  assert.equal(batches.length, 1);
  assert.equal(notices.length, 0);
  now++;
  await job.run();
  assert.deepEqual(batches[0].removedSignupIds, [pending.signup.signupId]);
  assert.deepEqual(batches[0], batches[1]);
  assert.deepEqual(notices, [signup.signupId]);
  assert.deepEqual(job.status(), { retry: false, running: false, lastCompletedAt: now, nextAt: now + day });
  now += day - 1;
  await job.run();
  assert.equal(job.status().lastCompletedAt, now - day + 1);
  now++;
  await job.run();
  assert.equal(job.status().lastCompletedAt, now);
  assert.equal(notices.length, 1);
});

test('a delayed renewal is discarded after decline, withdrawal, token change or expiry', async () => {
  for (const change of ['unsubscribe', 'decline', 'withdrawal', 'token', 'expire']) {
    const store = openStore();
    const { signup } = confirmedSignup(store);
    let now = signup.consentRefreshedAt + 730 * 86_400_000;
    let sent = 0;
    const job = createRetentionJob({
      store, env, clock: () => now, eraseLinked: () => 0,
      persist: async () => {
        if (change === 'unsubscribe') signup.consentStatus = 'unsubscribed';
        if (change === 'decline') signup.testerStage = 'declined';
        if (change === 'withdrawal') signup.unsubscribedAt = now;
        if (change === 'token') signup.confirmationTokenHash = 'replacement';
        if (change === 'expire') now = signup.confirmationExpiresAt;
      },
      notify: () => { sent++; },
    });
    await job.run();
    assert.equal(job.status().retry, false);
    assert.equal(sent, 0);
  }
});

test('a previously declined tester ages out without an automatic renewal or synthetic send timestamp', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  signup.testerStage = 'declined';
  const lastSent = signup.lastConfirmationSentAt;
  const at = signup.consentRefreshedAt + 730 * 86_400_000;
  assert.equal(applyEarlyAccessRetention(store, { env, now: at }).reconfirmations.length, 0);
  assert.equal(signup.confirmationTokenHash, '');
  assert.equal(signup.lastConfirmationSentAt, lastSent);
  const resumed = normalizeEarlyAccessStore(JSON.parse(JSON.stringify(store)));
  assert.equal(submitEarlyAccessSignup(resumed, signupBody(), { env, now: at + 86_400_000 }).queued, false);
  assert.equal(applyEarlyAccessRetention(resumed, { env, now: at + 30 * 86_400_000 }).erased, 1);
  assert.equal(resumed.signups[0].contactEncrypted, '');
});

for (const reason of ['declined', 'withdrawn']) {
  test('a ' + reason + ' renewal cannot be sent or confirmed from its old link', () => {
    const store = openStore();
    const { signup } = confirmedSignup(store);
    const at = signup.consentRefreshedAt + 730 * 86_400_000;
    const [notice] = applyEarlyAccessRetention(store, { env, now: at }).reconfirmations;
    assert.equal(canSendEarlyAccessConfirmation(store, notice, { env, now: at }), true);
    if (reason === 'declined') signup.testerStage = 'declined';
    else signup.unsubscribedAt = at;
    assert.equal(canSendEarlyAccessConfirmation(store, notice, { env, now: at + 1 }), false);
    assert.ok(confirmEarlyAccessSignup(store, notice.confirmationToken, { env, now: at + 1 }).error);
  });
}

test('clearing a decline cannot revive a previous renewal, but a new explicit request can be confirmed', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const at = signup.consentRefreshedAt + 730 * 86_400_000;
  const [notice] = applyEarlyAccessRetention(store, { env, now: at }).reconfirmations;
  for (const testerStage of ['declined', 'waitlisted']) {
    const update = updateEarlyAccessSignup(store, signup.signupId, { testerStage }, null, { env, now: at + 1 });
    assert.equal(update.signup.testerStage, testerStage);
  }
  const resumed = normalizeEarlyAccessStore(JSON.parse(JSON.stringify(store)));
  assert.ok(confirmEarlyAccessSignup(resumed, notice.confirmationToken, { env, now: at + 2 }).error);
  const fresh = submitEarlyAccessSignup(resumed, signupBody(), { env, now: at + 86_400_000 });
  assert.equal(fresh.queued, true);
  assert.equal(confirmEarlyAccessSignup(resumed, fresh.confirmationToken, { env, now: at + 86_400_001 }).ok, true);
});

test('opt-out invalidates earlier update links without preventing a fresh opt-in', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const update = submitEarlyAccessSignup(store, signupBody({ firstName: 'Pending' }), { env, now: 2_100_000 });
  const token = decryptEarlyAccessContact(signup.contactEncrypted, env).manageToken;
  unsubscribeEarlyAccess(store, token, { env, now: 2_101_000 });
  assert.ok(confirmEarlyAccessSignup(store, update.confirmationToken, { env, now: 2_102_000 }).error);
  assert.equal(signup.pendingContactEncrypted, '');
  assert.equal(signup.consentStatus, 'unsubscribed');
  const fresh = submitEarlyAccessSignup(store, signupBody(), { env, now: 3_200_000 });
  assert.ok(confirmEarlyAccessSignup(store, fresh.confirmationToken, { env, now: 3_201_000 }).ok);
});

test('expired pending edits clear at the cutoff without losing the confirmed contact', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const contact = signup.contactEncrypted;
  submitEarlyAccessSignup(store, signupBody({ firstName: 'Pending' }), { env, now: 2_100_000 });
  const cutoff = signup.confirmationExpiresAt + 30 * 86_400_000;
  assert.equal(applyEarlyAccessRetention(store, { env, now: cutoff - 1 }).changed, false);
  assert.ok(signup.pendingContactEncrypted);
  assert.equal(applyEarlyAccessRetention(store, { env, now: cutoff }).changed, true);
  assert.equal(signup.pendingContactEncrypted, '');
  assert.equal(signup.pendingManageTokenHash, '');
  assert.equal(signup.consentStatus, 'confirmed');
  assert.equal(signup.contactEncrypted, contact);
});

test('early-access contact data encrypts with authenticated encryption', () => {
  const encrypted = encryptEarlyAccessContact({ email: 'tester@example.com', firstName: 'Taylor' }, env);
  assert.doesNotMatch(encrypted, /tester@example\.com/);
  assert.deepEqual(decryptEarlyAccessContact(encrypted, env), { email: 'tester@example.com', firstName: 'Taylor' });
  assert.equal(decryptEarlyAccessContact(`${encrypted}tampered`, env), null);
});

test('every production environment indicator requires explicit independent secrets', () => {
  const missing = earlyAccessSecurityStatus({ APP_ENV: 'production' });
  assert.equal(missing.ready, false);
  assert.equal(missing.production, true);
  assert.equal(missing.piiConfigured, false);
  assert.equal(missing.tokenConfigured, false);

  const configured = earlyAccessSecurityStatus({
    EXPO_PUBLIC_APP_ENV: 'prod',
    EARLY_ACCESS_PII_KEY: env.EARLY_ACCESS_PII_KEY,
    EARLY_ACCESS_TOKEN_SECRET: env.EARLY_ACCESS_TOKEN_SECRET,
  });
  assert.equal(configured.ready, true);
});

test('early-access signup requires double opt-in and verifies preference changes', () => {
  const store = openStore();
  const first = submitEarlyAccessSignup(store, signupBody(), { env, now: 1_000_000, ipHash: 'ip-hash' });
  assert.equal(first.signup.consentStatus, 'pending');
  assert.deepEqual(first.signup.platforms, ['android', 'web_future']);

  const throttled = submitEarlyAccessSignup(store, signupBody(), { env, now: 1_000_100 });
  assert.equal(throttled.throttled, true);
  assert.equal(store.signups.length, 1);

  const confirmed = confirmEarlyAccessSignup(store, first.confirmationToken, { env, now: 1_001_000 });
  assert.equal(confirmed.signup.consentStatus, 'confirmed');
  assert.equal(confirmed.signup.testerStage, 'waitlisted');
  assert.equal(confirmEarlyAccessSignup(store, first.confirmationToken, { env, now: 1_002_000 }).error.length > 0, true);

  const update = submitEarlyAccessSignup(store, signupBody({ firstName: 'Updated', platforms: ['ios'], webFuture: false }), { env, now: 2_000_000 });
  assert.equal(update.signup.consentStatus, 'confirmed');
  assert.deepEqual(update.signup.platforms, ['android', 'web_future']);
  confirmEarlyAccessSignup(store, update.confirmationToken, { env, now: 2_001_000 });
  const listed = adminEarlyAccessSignups(store, {}, { env })[0];
  assert.equal(listed.firstName, 'Updated');
  assert.deepEqual(listed.platforms, ['ios']);
});

test('preferences, unsubscribe, resubscribe, onboarding, and feedback preserve consent boundaries', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const contact = decryptEarlyAccessContact(signup.contactEncrypted, env);
  const preferences = earlyAccessPreferences(store, contact.manageToken, { env, now: 1_050_000 });
  assert.match(preferences.signup.email, /^te\*+@example\.com$/);

  const unsubscribed = unsubscribeEarlyAccess(store, contact.manageToken, { env, now: 1_100_000 });
  assert.equal(unsubscribed.signup.consentStatus, 'unsubscribed');
  assert.equal(unsubscribed.signup.testerStage, 'declined');

  const resubmitted = submitEarlyAccessSignup(store, signupBody(), { env, now: 2_100_000 });
  assert.equal(resubmitted.signup.consentStatus, 'pending');
  const rejoinedContact = decryptEarlyAccessContact(resubmitted.signup.contactEncrypted, env);
  assert.notEqual(rejoinedContact.manageToken, contact.manageToken);
  assert.ok(earlyAccessPreferences(store, contact.manageToken, { env, now: 2_100_500 }).error);
  const reconfirmed = confirmEarlyAccessSignup(store, resubmitted.confirmationToken, { env, now: 2_101_000 });
  updateEarlyAccessSignup(store, reconfirmed.signup.signupId, { testerStage: 'selected' }, { adminId: 'admin-1' }, { env, now: 2_101_500 });
  const onboarding = completeEarlyAccessOnboarding(store, rejoinedContact.manageToken, {
    platformEmail: 'play-tester@gmail.com',
    deviceModel: 'Pixel Test',
    osVersion: 'Android Test',
    acknowledged: true,
  }, { env, now: 2_102_000 });
  assert.equal(onboarding.signup.testerStage, 'ready');
  const protectedContact = decryptEarlyAccessContact(onboarding.signup.contactEncrypted, env);
  assert.equal(protectedContact.platformEmail, 'play-tester@gmail.com');
  assert.equal(protectedContact.deviceModel, 'Pixel Test');
  assert.doesNotMatch(JSON.stringify(onboarding.signup), /Pixel Test|Android Test/);

  const feedback = validateEarlyAccessFeedback(store, rejoinedContact.manageToken, {
    category: 'bug', severity: 'blocking', actual: 'The match stopped before the final card resolved.',
  }, { env, now: 2_103_000 });
  assert.equal(feedback.feedback.signupId, signup.signupId);
  assert.equal(feedback.feedback.severity, 'blocking');
});

test('staff can honor a withdrawal after the participant link expires, without changing other fields', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const at = signup.manageTokenExpiresAt + 1;
  const pending = submitEarlyAccessSignup(store, signupBody(), { env, now: at - 2 });
  const patch = { unsubscribe: true, tags: ['not-applicable'], testerStage: 'ready' };
  const result = updateEarlyAccessSignup(store, signup.signupId, patch, null, { env, now: at, includePii: false });
  assert.equal(result.signup.consentStatus, 'unsubscribed');
  assert.equal(result.signup.testerStage, 'declined');
  assert.equal(result.signup.unsubscribedAt, at);
  assert.deepEqual(result.signup.tags, []);
  assert.ok(confirmEarlyAccessSignup(store, pending.confirmationToken, { env, now: at + 1 }).error);
  assert.equal(updateEarlyAccessSignup(store, signup.signupId, patch, null, { env, now: at + 2 }).signup.unsubscribedAt, at);
  assert.equal(applyEarlyAccessRetention(store, { env, now: at + 30 * 86400000 }).erased, 1);
});

function queuedSelection() {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const { campaign } = createEarlyAccessCampaign(store, {
    type: 'selection', subject: 'Fixture', heading: 'Fixture', body: 'Fixture selection.',
    targetPlatform: 'android',
  }, null, { now: 2_000_000 });
  const { deliveries } = scheduleEarlyAccessCampaign(store, campaign.campaignId, null, { env, now: 2_001_000 });
  return { store, signup, campaign, delivery: deliveries[0] };
}

test('an erased signup cannot gain an admin note, activation or delayed delivery details', () => {
  const { store, signup, campaign, delivery } = queuedSelection();
  assert.ok(claimEarlyAccessDelivery(store, { now: 2_001_001 }));
  signup.legacyContact = 'fixture-old';
  eraseEarlyAccessSignup(store, signup.signupId, { env, now: 2_002_000 });
  assert.equal('legacyContact' in signup, false);
  normalizeEarlyAccessStore(store);
  const baseline = structuredClone(signup);
  assert.ok(updateEarlyAccessSignup(store, signup.signupId, { note: 'do not save' }, null, { env }).error);
  assert.equal(markEarlyAccessActivated(store, signup.signupId, 'player', { now: 2_003_000 }), null);
  completeEarlyAccessDelivery(store, delivery.deliveryId, { now: 2_004_000 });
  assert.equal(campaign.status, 'completed');
  assert.deepEqual(signup, baseline);
});

for (const [field, value] of [['needsReconfirmation', 'true'], ['needsReconfirmation', 'false'],
  ['needsReconfirmation', 0], ['needsReconfirmation', null], ['consentRefreshedAt', '1001000'],
  ['consentRefreshedAt', true], ['consentRefreshedAt', -123]]) {
  test('restart cannot upgrade malformed consent: ' + field + ' ' + JSON.stringify(value), () => {
    const { store, signup, delivery } = queuedSelection();
    signup[field] = value;
    normalizeEarlyAccessStore(store);
    const resumed = normalizeEarlyAccessStore(JSON.parse(JSON.stringify(store)));
    assert.equal(earlyAccessCsv(resumed, { format: 'google-play' }, { env, now: 2_001_001 }), '');
    assert.equal(claimEarlyAccessDelivery(resumed, { now: 2_001_001 }) === null, true);
    assert.equal(resumed.deliveries[0].status, 'skipped');
    assert.equal(resumed.deliveries[0].deliveryId, delivery.deliveryId);
    assert.equal(applyEarlyAccessRetention(resumed, { env, now: 800 * 86400000 }).reconfirmations.length, 0);
  });
}

test('a fresh confirmation restores export eligibility but cannot revive an older selection', () => {
  const { store, signup } = queuedSelection();
  signup.consentRefreshedAt = '1001000';
  const resumed = normalizeEarlyAccessStore(JSON.parse(JSON.stringify(store)));
  const list = () => earlyAccessCsv(resumed, { format: 'google-play' }, { env, now: 3_000_002 });
  const submitted = submitEarlyAccessSignup(resumed, signupBody(), { env, now: 3_000_000 });
  assert.equal(submitted.queued, true);
  assert.equal(list(), '');
  assert.equal(confirmEarlyAccessSignup(resumed, submitted.confirmationToken, { env, now: 3_000_001 }).ok, true);
  assert.equal(list(), 'tester@example.com');
  assert.equal(claimEarlyAccessDelivery(resumed, { now: 3_000_002 }), null);
  assert.equal(resumed.deliveries[0].status, 'skipped');
});

test('a missing legacy flag with a valid consent date remains eligible', () => {
  const { store, signup } = queuedSelection();
  delete signup.needsReconfirmation;
  const resumed = normalizeEarlyAccessStore(JSON.parse(JSON.stringify(store)));
  assert.equal(earlyAccessCsv(resumed, { format: 'google-play' }, { env, now: 2_001_001 }), 'tester@example.com');
  assert.ok(claimEarlyAccessDelivery(resumed, { now: 2_001_001 }));
});

for (const reason of ['expired', 'declined', 'reconfirmed', 'other platform', 'erased', 'no consent date']) {
  test('queued selection checks current consent at send: ' + reason, () => {
    const { store, signup, campaign, delivery } = queuedSelection();
    const at = signup.consentRefreshedAt + 730 * 86400000;
    if (reason === 'declined') signup.testerStage = 'declined';
    if (reason === 'reconfirmed') signup.consentRefreshedAt = at - 2;
    if (reason === 'other platform') signup.platforms = ['ios'];
    if (reason === 'erased') signup.erasedAt = at - 2;
    if (reason === 'no consent date') signup.consentRefreshedAt = null;
    delivery.inviteCodeEncrypted = 'unused-fixture';
    assert.equal(claimEarlyAccessDelivery(store, { now: reason === 'expired' ? at : at - 1 }) === null, true);
    assert.equal(delivery.status, 'skipped');
    assert.equal(delivery.inviteCodeEncrypted, '');
    assert.equal(campaign.status, 'completed');
  });
}

test('management credentials stop authorizing participant operations after expiry', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const manageToken = decryptEarlyAccessContact(signup.contactEncrypted, env).manageToken;
  signup.manageTokenExpiresAt = 1_049_999;
  assert.match(earlyAccessPreferences(store, manageToken, { env, now: 1_050_000 }).error, /invalid|expired|no longer active/i);
  const neutralUnsubscribe = unsubscribeEarlyAccess(store, manageToken, { env, now: 1_050_000 });
  assert.equal(neutralUnsubscribe.ok, true);
  assert.equal(neutralUnsubscribe.signup, undefined);
  assert.equal(signup.consentStatus, 'confirmed');
});

test('tester exports require live consent at the time of export', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const at = signup.consentRefreshedAt + 730 * 86400000;
  const list = now => earlyAccessCsv(store, { format: 'google-play' }, { env, now });
  assert.ok(list(at - 1));
  assert.equal(list(at), '');
  signup.testerStage = 'declined';
  assert.equal(list(at - 1), '');
  signup.testerStage = 'waitlisted';
  signup.needsReconfirmation = true;
  assert.equal(list(at - 1), '');
});

test('a confirmed resubmission cannot revive an expired management credential', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const originalToken = decryptEarlyAccessContact(signup.contactEncrypted, env).manageToken;
  signup.manageTokenExpiresAt = 1_049_999;

  const resubmitted = submitEarlyAccessSignup(store, signupBody({ platforms: ['ios'], webFuture: false }), {
    env,
    now: 2_000_000,
  });
  assert.equal(resubmitted.signup.consentStatus, 'confirmed');
  assert.deepEqual(resubmitted.signup.platforms, ['android', 'web_future']);
  assert.match(earlyAccessPreferences(store, originalToken, { env, now: 2_000_001 }).error, /invalid|expired|no longer active/i);

  const confirmed = confirmEarlyAccessSignup(store, resubmitted.confirmationToken, { env, now: 2_001_000 });
  assert.equal(confirmed.ok, true);
  const rotatedToken = decryptEarlyAccessContact(confirmed.signup.contactEncrypted, env).manageToken;
  assert.notEqual(rotatedToken, originalToken);
  assert.deepEqual(earlyAccessPreferences(store, rotatedToken, { env, now: 2_001_001 }).signup.platforms, ['ios']);
});

test('controlled campaigns segment recipients, queue once, render unsubscribe headers, and activate invite users', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const admin = { adminId: 'admin-1', displayName: 'Owner' };
  const selection = createEarlyAccessCampaign(store, {
    internalName: 'Android selection wave 1',
    type: 'selection',
    targetPlatform: 'android',
    waveSize: 25,
    subject: 'You were selected for Nine Below',
    heading: 'Your table is almost ready',
    body: 'Complete your private tester setup so we can prepare your access.',
  }, admin, { now: 2_000_000 });
  assert.equal(selection.error, undefined);
  const scheduledSelection = scheduleEarlyAccessCampaign(store, selection.campaign.campaignId, admin, { env, now: 2_001_000 });
  assert.equal(scheduledSelection.deliveries.length, 1);
  assert.equal(store.signups.find(item => item.signupId === signup.signupId).testerStage, 'selected');
  const claimedSelection = claimEarlyAccessDelivery(store, { now: 2_001_000 });
  const selectionMessage = renderEarlyAccessCampaignEmail(claimedSelection.campaign, claimedSelection.signup, claimedSelection.delivery, {
    env, baseUrl: 'https://ninebelow.potterwell.com', postalAddress: 'PO Box 9, Example, WI 00000',
  });
  assert.match(selectionMessage.text, /Complete tester setup/);
  assert.match(selectionMessage.headers['List-Unsubscribe'], /early-access\/unsubscribe/);
  const unsubscribeToken = decodeURIComponent(selectionMessage.headers['List-Unsubscribe'].match(/token=([^>]+)/)?.[1] || '');
  assert.match(unsubscribeToken, /^u1\./);
  assert.ok(earlyAccessPreferences(store, unsubscribeToken, { env }).error);
  completeEarlyAccessDelivery(store, claimedSelection.delivery.deliveryId, { now: 2_002_000 });
  assert.equal(store.signups.find(item => item.signupId === signup.signupId).testerStage, 'onboarding');

  const currentSignup = store.signups.find(item => item.signupId === signup.signupId);
  const manageToken = decryptEarlyAccessContact(currentSignup.contactEncrypted, env).manageToken;
  completeEarlyAccessOnboarding(store, manageToken, { acknowledged: true }, { env, now: 2_003_000 });
  const access = createEarlyAccessCampaign(store, {
    internalName: 'Android access wave 1', type: 'access', targetPlatform: 'android', waveSize: 25,
    subject: 'Nine Below early access starts now', heading: 'Welcome to the first deal',
    body: 'Install the testing build and use your private one-use game code.',
    accessUrl: 'https://play.google.com/apps/testing/com.potterwell.ninebelow',
  }, admin, { now: 2_004_000 });
  const scheduledAccess = scheduleEarlyAccessCampaign(store, access.campaign.campaignId, admin, {
    env,
    now: 2_005_000,
    createInvite: () => ({ inviteId: 'invite-1', code: 'WAVE1-CODE' }),
  });
  assert.equal(scheduledAccess.deliveries.length, 1);
  assert.equal(scheduleEarlyAccessCampaign(store, access.campaign.campaignId, admin, { env, now: 2_006_000 }).error.length > 0, true);
  const claimedAccess = claimEarlyAccessDelivery(store, { now: 2_005_000 });
  const accessMessage = renderEarlyAccessCampaignEmail(claimedAccess.campaign, claimedAccess.signup, claimedAccess.delivery, {
    env, baseUrl: 'https://ninebelow.potterwell.com', postalAddress: 'PO Box 9, Example, WI 00000',
  });
  assert.match(accessMessage.text, /WAVE1-CODE/);
  completeEarlyAccessDelivery(store, claimedAccess.delivery.deliveryId, { now: 2_006_000 });
  assert.equal(store.signups.find(item => item.signupId === signup.signupId).testerStage, 'invited');
  markEarlyAccessActivated(store, signup.signupId, 'user-1', { now: 2_007_000 });
  assert.equal(store.signups.find(item => item.signupId === signup.signupId).testerStage, 'activated');
  assert.equal(store.signups.find(item => item.signupId === signup.signupId).activatedUserId, 'user-1');
});

test('exports neutralize spreadsheet formulas and retention erases or removes expired records', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store, 1_000_000, signupBody({ firstName: '=HYPERLINK("bad")' }));
  const csv = earlyAccessCsv(store, {}, { env, now: 1_050_000 });
  assert.match(csv, /"'=HYPERLINK/);

  const contact = decryptEarlyAccessContact(signup.contactEncrypted, env);
  unsubscribeEarlyAccess(store, contact.manageToken, { env, now: 2_000_000 });
  const retention = applyEarlyAccessRetention(store, { now: 2_000_000 + (31 * 24 * 60 * 60 * 1000) });
  assert.equal(retention.erased, 1);
  assert.equal(store.signups[0].contactEncrypted, '');
  assert.deepEqual(store.signups[0].platforms, []);
  assert.deepEqual(store.signups[0].attribution, {});
  assert.deepEqual(store.signups[0].notes, []);
  assert.ok(store.signups[0].consentHistory.some(event => event.type === 'confirmed'));
  assert.ok(store.signups[0].consentHistory.every(event => !('ipHash' in event)));
  assert.deepEqual(store.signups[0].confirmationSendHistory, []);

  const pending = submitEarlyAccessSignup(store, signupBody({ email: 'pending@example.com' }), { env, now: 5_000_000 });
  assert.equal(pending.signup.consentStatus, 'pending');
  applyEarlyAccessRetention(store, { now: pending.signup.confirmationExpiresAt + (31 * 24 * 60 * 60 * 1000) });
  assert.equal(store.signups.some(item => item.signupId === pending.signup.signupId), false);

});

test('queued confirmations stop on replacement, expiry, unsubscribe or removal; duplicate opt-outs do not add journal events', () => {
  const store = openStore();
  const first = submitEarlyAccessSignup(store, signupBody(), { env, now: 1000000 });
  const next = submitEarlyAccessSignup(store, signupBody(), { env, now: 2000000 });
  const events = [];
  const options = { env, now: 2000001, onWithdrawal: (...args) => events.push(args) };
  assert.equal(canSendEarlyAccessConfirmation(store, first, options), false);
  assert.equal(canSendEarlyAccessConfirmation(store, next, options), true);
  assert.equal(canSendEarlyAccessConfirmation(store, next, { env, now: next.signup.confirmationExpiresAt }), false);
  assert.equal(canSendEarlyAccessConfirmation(openStore(), next, options), false);
  const token = decryptEarlyAccessContact(next.signup.contactEncrypted, env).manageToken;
  unsubscribeEarlyAccess(store, token, options);
  assert.equal(canSendEarlyAccessConfirmation(store, next, options), false);
  unsubscribeEarlyAccess(store, token, options);
  updateEarlyAccessSignup(store, next.signup.signupId, { unsubscribe: true }, null, options);
  assert.deepEqual(events, [[next.signup.signupId, options.now]]);
});

test('a last-day request cannot outlive the earlier deadline even before the daily scan', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const at = 2_000_000;
  const cutoff = at + 30 * 86400000;
  updateEarlyAccessSignup(store, signup.signupId, { unsubscribe: true }, null, { env, now: at });
  const message = submitEarlyAccessSignup(store, signupBody(), { env, now: cutoff - 86400000 });
  assert.equal(message.signup.confirmationExpiresAt, cutoff);
  const email = earlyAccessConfirmationEmail({ ...message, baseUrl: 'https://example.com', expiresAt: cutoff });
  for (const body of [email.text, email.html]) {
    assert.ok(body.includes(new Date(cutoff).toUTCString()));
    assert.doesNotMatch(body, /48 hours/);
  }
  assert.equal(canSendEarlyAccessConfirmation(store, message, { env, now: cutoff - 1 }), true);
  // Even an outstanding old link issued without a capped expiry must stop here.
  signup.confirmationExpiresAt = cutoff + 86400000;
  assert.equal(canSendEarlyAccessConfirmation(store, message, { env, now: cutoff }), false);
  assert.ok(confirmEarlyAccessSignup(store, message.confirmationToken, { env, now: cutoff }).error);
});

test('an unfinished rejoin cannot remove suppression or move the original withdrawal date', () => {
  const day = 86400000;
  const abandonedStore = openStore();
  const { signup: previous } = confirmedSignup(abandonedStore, 10_000_000, signupBody({ email: 'resubscribe@example.com' }));
  const previousToken = decryptEarlyAccessContact(previous.contactEncrypted, env).manageToken;
  unsubscribeEarlyAccess(abandonedStore, previousToken, { env, now: 11_000_000 });
  const abandoned = submitEarlyAccessSignup(abandonedStore, signupBody({ email: 'resubscribe@example.com' }), { env, now: 12_000_000 });
  const at = 11_000_000;
  const result = applyEarlyAccessRetention(abandonedStore, { env, now: at + 30 * day });
  assert.deepEqual(result.erasedSignupIds, [previous.signupId]);
  assert.equal(abandoned.signup.contactEncrypted, '');
  assert.equal(abandoned.signup.unsubscribedAt, at);
  assert.ok(confirmEarlyAccessSignup(abandonedStore, abandoned.confirmationToken, { env, now: at + 30 * day }).error);
  const retry = submitEarlyAccessSignup(abandonedStore, signupBody({ email: 'resubscribe@example.com' }), { env, now: at + 40 * day });
  assert.equal(applyEarlyAccessRetention(abandonedStore, { env, now: at + 41 * day }).changed, false);
  assert.equal(applyEarlyAccessRetention(abandonedStore, { env, now: retry.signup.confirmationExpiresAt + 1 }).erased, 1);
  assert.equal(applyEarlyAccessRetention(abandonedStore, { env, now: at + 729 * day }).changed, false);
  assert.equal(abandonedStore.signups.length, 1);
  assert.deepEqual(applyEarlyAccessRetention(abandonedStore, { env, now: at + 730 * day }).removedSignupIds, [previous.signupId]);
});

test('rejoining after cleanup accepts fresh details and a fresh confirmation only', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const at = 2_000_000;
  const prior = decryptEarlyAccessContact(signup.contactEncrypted, env);
  updateEarlyAccessSignup(store, signup.signupId, { testerStage: 'selected' }, null, { env, now: at - 2 });
  completeEarlyAccessOnboarding(store, prior.manageToken, { acknowledged: true, deviceModel: 'old', platformEmail: 'old@example.com' }, { env, now: at - 1 });
  unsubscribeEarlyAccess(store, prior.manageToken, { env, now: at });
  const cutoff = at + 30 * 86400000;
  const first = submitEarlyAccessSignup(store, signupBody(), { env, now: at + 86400000 });
  assert.equal(decryptEarlyAccessContact(first.signup.contactEncrypted, env).platformEmail, '');
  assert.equal(first.signup.onboarding, null);
  applyEarlyAccessRetention(store, { env, now: cutoff });
  const next = submitEarlyAccessSignup(store, signupBody({ firstName: 'New' }), { env, now: cutoff + 1 });
  applyEarlyAccessRetention(store, { env, now: cutoff + 2 });
  assert.equal(confirmEarlyAccessSignup(store, next.confirmationToken, { env, now: cutoff + 3 }).ok, true);
  assert.equal(signup.unsubscribedAt, null);
  assert.equal(decryptEarlyAccessContact(signup.contactEncrypted, env).firstName, 'New');
  assert.equal(signup.testerStage, 'waitlisted');
});

for (const action of ['withdraw', 'cancel']) {
  test('late SMTP failure after ' + action + ' discards the payload instead of retrying', () => {
    const { store, campaign, delivery, signup } = queuedSelection();
    delivery.inviteCodeEncrypted = 'must-remove';
    claimEarlyAccessDelivery(store, { now: 2_002_000 });
    if (action === 'cancel') cancelEarlyAccessCampaign(store, campaign.campaignId, { now: 2_002_001 });
    else updateEarlyAccessSignup(store, signup.signupId, { unsubscribe: true }, null, { env, now: 2_002_001 });
    failEarlyAccessDelivery(store, delivery.deliveryId, new Error('late'), { now: 2_002_002 });
    assert.equal(delivery.status, 'skipped');
    assert.equal(delivery.inviteCodeEncrypted, '');
    assert.equal(campaign.status, action === 'cancel' ? 'cancelled' : 'completed');
    const retried = retryEarlyAccessCampaignFailures(store, campaign.campaignId, { now: 2_002_003 });
    if (action === 'cancel') assert.match(retried.error, /Cancelled/);
    else assert.equal(retried.count, 0);
  });
}

for (const expired of [true, false]) {
  test('a manual retry rechecks consent; expired=' + expired, () => {
    const { store, campaign, delivery, signup } = queuedSelection();
    claimEarlyAccessDelivery(store, { now: 2_002_000 });
    failEarlyAccessDelivery(store, delivery.deliveryId, new Error('fixture'), { now: 2_002_001, permanent: true });
    assert.equal(campaign.status, 'completed');
    const now = expired ? signup.consentRefreshedAt + 730 * 86400000 : 2_002_002;
    const result = retryEarlyAccessCampaignFailures(store, campaign.campaignId, { now });
    assert.equal(result.count, expired ? 0 : 1);
    assert.equal(delivery.status, expired ? 'skipped' : 'queued');
    assert.equal(!!claimEarlyAccessDelivery(store, { now }), !expired);
  });
}

test('delivery errors redact addresses and bearer values before persistence', () => {
  const store = openStore();
  const { signup } = confirmedSignup(store);
  const campaign = createEarlyAccessCampaign(store, {
    type: 'update', subject: 'Update', heading: 'Update', body: 'Testing update.',
  }, { adminId: 'admin-1', displayName: 'Owner' }).campaign;
  scheduleEarlyAccessCampaign(store, campaign.campaignId, { adminId: 'admin-1' }, { env, now: 2_000_000 });
  const claimed = claimEarlyAccessDelivery(store, { now: 2_000_000 });
  failEarlyAccessDelivery(store, claimed.delivery.deliveryId, new Error('Rejected tester@example.com token=abcdefghijklmnopqrstuvwxyz123456'), { now: 2_000_100 });
  assert.doesNotMatch(claimed.delivery.lastError, /tester@example\.com|abcdefghijklmnopqrstuvwxyz123456/);
  assert.match(claimed.delivery.lastError, /\[redacted-email\]|\[redacted\]/);
  assert.equal(signup.signupId, claimed.signup.signupId);
});

test('retention requests renewed consent after 24 months and erases PII when it is not renewed', () => {
  const day = 24 * 60 * 60 * 1000;
  const renewedStore = openStore();
  const { signup: renewable } = confirmedSignup(renewedStore, 1_000_000, signupBody({ email: 'renew@example.com' }));
  const renewalAt = renewable.consentRefreshedAt + (730 * day) + 1;
  const renewal = applyEarlyAccessRetention(renewedStore, { env, now: renewalAt });
  assert.equal(renewal.changed, true);
  assert.equal(renewal.reconfirmations.length, 1);
  assert.equal(renewable.consentStatus, 'pending');
  assert.equal(renewable.needsReconfirmation, true);
  const confirmed = confirmEarlyAccessSignup(renewedStore, renewal.reconfirmations[0].confirmationToken, { env, now: renewalAt + 1000 });
  assert.equal(confirmed.ok, true);
  assert.equal(renewable.consentStatus, 'confirmed');
  assert.equal(renewable.needsReconfirmation, false);
  assert.equal(renewable.consentHistory.at(-1).type, 'reconfirmed');

  const expiredStore = openStore();
  const { signup: expired } = confirmedSignup(expiredStore, 1_000_000, signupBody({ email: 'expire@example.com' }));
  const requestAt = expired.consentRefreshedAt + (730 * day) + 1;
  applyEarlyAccessRetention(expiredStore, { env, now: requestAt });
  const retry = submitEarlyAccessSignup(expiredStore, signupBody({ email: 'expire@example.com' }), { env, now: requestAt + 29 * day });
  assert.equal(retry.signup.needsReconfirmation, true);
  assert.equal(retry.signup.reconfirmationRequestedAt, requestAt);
  assert.equal(retry.signup.confirmationExpiresAt, requestAt + 30 * day);
  assert.ok(confirmEarlyAccessSignup(expiredStore, retry.confirmationToken, { env, now: requestAt + 30 * day }).error);
  const erased = applyEarlyAccessRetention(expiredStore, { env, now: requestAt + (31 * day) });
  assert.equal(erased.erased, 1);
  assert.equal(expired.consentStatus, 'unsubscribed');
  assert.equal(expired.contactEncrypted, '');
  assert.equal(expired.erasedAt, requestAt + (31 * day));
});
