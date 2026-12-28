import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import test from 'node:test';
import { generateTotp } from '../adminMfa.js';
import { normalizeAdminStore, replaceOwnRecoveryCodes, requireAdmin, verifyAdminMfa } from '../admin.js';
import crypto from 'node:crypto';
import { encryptEarlyAccessContact } from '../earlyAccess.js';

const require = createRequire(import.meta.url);
const { io } = require('socket.io-client');
const DAY_MS = 24 * 60 * 60 * 1000;

async function freePort() {
  const server = createServer();
  server.unref();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const selected = address && typeof address === 'object' ? address.port : 0;
  await new Promise(resolve => server.close(resolve));
  return selected;
}

async function waitForHealth(baseUrl) {
  const deadline = Date.now() + 5000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw lastError || new Error('server did not become healthy');
}

async function json(res) {
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function authHeaders(token) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'X-Golf9-Build': '40',
  };
}

function adminHeaders(session) {
  return { 'Content-Type': 'application/json', Cookie: session.cookie };
}

let testNameCounter = 0;
function testDisplayName(prefix = 'Player') {
  const base = String(prefix).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 9) || 'Player';
  const suffix = (++testNameCounter).toString(36).padStart(3, '0').slice(-3);
  return `${base.slice(0, 12 - suffix.length)}${suffix}`;
}

function emitAck(socket, event, payload) {
  return new Promise(resolve => socket.emit(event, payload, resolve));
}

function waitForSocketEvent(socket, event, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const handler = payload => {
      if (!predicate(payload)) return;
      clearTimeout(timeout);
      socket.off(event, handler);
      resolve(payload);
    };
    const timeout = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}`));
    }, timeoutMs);
    socket.on(event, handler);
  });
}

async function signup(baseUrl, displayName, inviteCode = '') {
  const playerName = testDisplayName(displayName);
  return json(await fetch(`${baseUrl}/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName: playerName, password: 'StrongPass9!', inviteCode }),
  }));
}

const adminTotpSecrets = new Map();

function adminTotpKey(baseUrl, displayName) {
  return `${baseUrl}:${String(displayName || '').trim().toLowerCase()}`;
}

async function enrollAdminMfa(baseUrl, cookie, displayName) {
  const setup = await json(await fetch(`${baseUrl}/admin/api/auth/mfa/enroll/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
  }));
  adminTotpSecrets.set(adminTotpKey(baseUrl, displayName), setup.secret);
  const confirmed = await json(await fetch(`${baseUrl}/admin/api/auth/mfa/enroll/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ code: generateTotp(setup.secret) }),
  }));
  assert.equal(confirmed.admin.authenticatorConfigured, true);
  assert.equal(confirmed.recoveryCodes.length, 10);
  return confirmed;
}

async function loginAdminCredentials(baseUrl, {
  displayName,
  password,
  legacyCode = '000000',
}) {
  const loginRes = await fetch(`${baseUrl}/admin/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName, password }),
  });
  const login = await json(loginRes);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  let verification = null;
  let enrollment = null;
  if (login.mfaRequired) {
    const secret = adminTotpSecrets.get(adminTotpKey(baseUrl, displayName));
    verification = await json(await fetch(`${baseUrl}/admin/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ code: secret ? generateTotp(secret) : legacyCode }),
    }));
  }
  if (login.mfaEnrollmentRequired || verification?.mfaEnrollmentRequired) {
    enrollment = await enrollAdminMfa(baseUrl, cookie, displayName);
  }
  return { token: login.token, cookie, login, enrollment };
}

async function adminLogin(baseUrl) {
  return loginAdminCredentials(baseUrl, {
    displayName: 'admin',
    password: 'admin9',
  });
}

async function earnFreeCoins(baseUrl, token) {
  return json(await fetch(`${baseUrl}/economy/daily-bonus/claim`, {
    method: 'POST',
    headers: authHeaders(token),
  }));
}

async function adminSetLevel(baseUrl, admin, userId, level) {
  return json(await fetch(`${baseUrl}/admin/api/users/${encodeURIComponent(userId)}/progression/adjust`, {
    method: 'POST',
    headers: adminHeaders(admin),
    body: JSON.stringify({ level, reason: 'Test progression setup.' }),
  }));
}

async function adminAdjustCoins(baseUrl, admin, userId, amount) {
  return json(await fetch(`${baseUrl}/admin/api/users/${encodeURIComponent(userId)}/coins/adjust`, {
    method: 'POST',
    headers: {
      ...authHeaders(admin.token),
      Cookie: admin.cookie,
    },
    body: JSON.stringify({ amount, reason: 'Test club economy funding.' }),
  }));
}

async function withServer(fn, extraEnv = {}) {
  const serverPort = await freePort();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'golf9-server-test-'));
  await fnWithServer(dataDir, serverPort, fn, extraEnv);
}

async function fnWithServer(dataDir, serverPort, fn, extraEnv = {}) {
  const child = spawn(process.execPath, ['index.js'], {
    cwd: path.resolve('..', 'server'),
    env: { ...process.env, ...extraEnv, PORT: String(serverPort), DATA_DIR: dataDir, CLIENT_ORIGINS: '*' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderr = [];
  child.stderr.on('data', chunk => stderr.push(String(chunk)));
  const baseUrl = `http://127.0.0.1:${serverPort}`;
  try {
    await waitForHealth(baseUrl);
    await fn(baseUrl, dataDir);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 1000))]);
    await rm(dataDir, { recursive: true, force: true });
    if (stderr.length) console.error(stderr.join(''));
  }
}

async function withSeededServer(seed, fn, extraEnv = {}) {
  const serverPort = await freePort();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'golf9-server-test-'));
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'auth-store.json'), JSON.stringify(seed, null, 2));
  await fnWithServer(dataDir, serverPort, fn, extraEnv);
}

async function waitForExit(child, timeoutMs = 5000) {
  return Promise.race([
    once(child, 'exit'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit')), timeoutMs)),
  ]);
}

test('public policy pages are available for store and social auth review', async () => {
  await withServer(async (baseUrl) => {
    const pages = [
      ['/privacy', 'Privacy Policy'],
      ['/terms', 'Terms of Service'],
      ['/account/delete', 'Account Deletion'],
    ];

    for (const [route, title] of pages) {
      const res = await fetch(`${baseUrl}${route}`);
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/html/);
      assert.match(html, new RegExp(`<h1>${title}</h1>`));
      if (route !== '/account/delete') {
        assert.match(html, /support@potterwell\.com/);
      }
    }

    const privacy = await (await fetch(`${baseUrl}/privacy`)).text();
    const notice = await (await fetch(`${baseUrl}/early-access/config`)).json();
    assert.match(privacy, /Effective date: August 18, 2026 · Last updated: December 25, 2026/);
    assert.equal(notice.policyVersion, 'privacy-2026-12-25');
    assert.match(privacy, /Settings &gt; Account and sign-in &gt; Delete My Account/);
    assert.match(privacy, /including people who are not your friends/);
    assert.match(privacy, /up to five recent matches/);
    assert.match(privacy, /does not itself erase identifiers held by delivery providers/);
    assert.match(privacy, /without copying the reply text/);
    assert.match(privacy, /href="\/account\/delete"/);
    assert.doesNotMatch(privacy, /request deletion at <a href="mailto:/);

    const deletion = await (await fetch(`${baseUrl}/account/delete`)).text();
    for (const page of [privacy, deletion]) {
      assert.match(page, /If your version does not show/);
      assert.match(page, /recovery copies have no automatic expiration/);
    }
    assert.match(deletion, /href="#fallback-title"/);
    assert.match(deletion, /id="fallback-title"/);
    assert.match(deletion, /Primary path/);
    assert.match(deletion, /Cannot access the app\?/);
    assert.match(deletion, /Apple, Google, or Facebook/);
    assert.match(deletion, /relay address/);
    assert.match(deletion, /Not every sign-in method shares a verified email/);
    assert.match(deletion, /Ownership verification is still required/);
    for (const page of [privacy, deletion]) assert.ok(page.includes('href="/?support=1&amp;topic=deletion"'));
    assert.match(deletion, /web form does not clear data stored on your devices/);
    assert.doesNotMatch(deletion, /Any retained operational history has been detached/);
    assert.match(privacy, /Website support requests and early-access registrations are separate/);
    assert.match(privacy, /730 days after unsubscribe/);
    assert.match(privacy, /30 days after the confirmation link expires/);
    assert.match(deletion, /deleting the game account does not unsubscribe you/);
    assert.doesNotMatch(deletion, /mailto:/);
  });
});

test('admin health dashboard requires authentication and returns safe live diagnostics', async () => {
  await withServer(async (baseUrl) => {
    assert.deepEqual(await json(await fetch(`${baseUrl}/health`)), { ok: true });
    assert.deepEqual(await json(await fetch(`${baseUrl}/health/ready`)), { ok: true, ready: true });
    const denied = await fetch(`${baseUrl}/admin/api/health`);
    assert.equal(denied.status, 401);

    const admin = await adminLogin(baseUrl);
    const response = await fetch(`${baseUrl}/admin/api/health?refresh=1`, {
      headers: adminHeaders(admin),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const { health } = await json(response);
    assert.ok(['healthy', 'warning', 'critical'].includes(health.status));
    assert.equal(health.refreshAfterMs, 10_000);
    assert.equal(health.checks.length, 8);
    assert.deepEqual(health.checks.map(check => check.id), [
      'api-runtime',
      'database',
      'email',
      'early-access',
      'game-services',
      'notifications-support',
      'privacy-retention',
      'security-deployment',
    ]);
    assert.equal(health.checks.find(check => check.id === 'database').summary, 'Local JSON persistence is active outside production.');
    assert.equal(health.checks.find(check => check.id === 'email').status, 'healthy');
    assert.equal(health.checks.find(check => check.id === 'email').metrics[0].value, 'Test outbox');
    const operations = health.checks.find(check => check.id === 'notifications-support');
    const metrics = Object.fromEntries(operations.metrics.map(item => [item.label, item.value]));
    assert.equal(metrics.Retention, undefined);
    const privacy = health.checks.find(check => check.id === 'privacy-retention');
    const retention = Object.fromEntries(privacy.metrics.map(item => [item.label, item.value]));
    assert.ok(['Pending', 'Running', 'Complete'].includes(retention.Retention));
    assert.equal(retention['Legacy deleted cases for review'], '0');
    assert.match(privacy.details.join(' '), /not people or completed deletions/);
    const serialized = JSON.stringify(health);
    assert.doesNotMatch(serialized, /health-dashboard-secret|smtp-secret-host|EARLY_ACCESS_TOKEN_SECRET|ADMIN_SMTP_PASS/);
  }, {
    SEED_ADMIN_ACCOUNT: '1',
    ADMIN_EMAIL_TEST_MODE: '1',
    ADMIN_SMTP_PASS: 'health-dashboard-secret',
    ADMIN_SMTP_HOST: 'smtp-secret-host.invalid',
    EARLY_ACCESS_TOKEN_SECRET: 'early-access-health-secret-at-least-32-characters',
  });
});

test('public support returns a private tracking link and queues both email copies', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/support/public`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'ninebelow',
        product: 'ninebelow',
        website: 'https://ninebelow.potterwell.com',
        name: 'Support Tester',
        email: 'support-test@example.com',
        category: 'general',
        subject: 'Support form verification',
        message: 'This request verifies private tracking and queued delivery.',
        supportFaxNumber__nb_71: '',
      }),
    });
    const payload = await json(response);

    assert.equal(response.status, 201);
    assert.match(payload.reference, /^NB-/);
    assert.ok(payload.accessToken);
    assert.match(payload.trackingUrl, /\/support\/ticket\?reference=/);
    assert.match(payload.trackingUrl, /#token=/);
    assert.equal(payload.emailDelivery, 'queued');

    const tracked = await json(await fetch(`${baseUrl}/support/public/${encodeURIComponent(payload.reference)}/access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: payload.accessToken }),
    }));
    assert.equal(tracked.ticket.subject, 'Support form verification');
    const reply = await json(await fetch(`${baseUrl}/support/public/${payload.reference}/replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: payload.accessToken, message: 'Secret reply body.' }),
    }));
    assert.equal(reply.emailDelivery, 'queued');

    await new Promise(resolve => setTimeout(resolve, 50));
    const admin = await adminLogin(baseUrl);
    const ticketsUrl = baseUrl + '/admin/api/support/tickets';
    const inbox = await json(await fetch(ticketsUrl, { headers: adminHeaders(admin) }));
    const ticket = inbox.tickets.find(item => item.publicReference === payload.reference);
    assert.ok(ticket);
    const url = ticketsUrl + '/' + ticket.ticketId;
    for (const note of [{ public: false, note: 'Internal detail.' }, { public: true, note: 'Private staff response.' }]) {
      await json(await fetch(url + '/notes', {
        method: 'POST', headers: adminHeaders(admin), body: JSON.stringify(note),
      }));
    }
    const updated = await json(await fetch(`${baseUrl}/support/public/${payload.reference}/access`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: payload.accessToken }),
    }));
    assert.match(JSON.stringify(updated.ticket), /Private staff response/);
    assert.doesNotMatch(JSON.stringify(updated.ticket), /Internal detail/);
    for (const status of ['resolved', 'closed']) {
      await json(await fetch(url, {
        method: 'PATCH', headers: adminHeaders(admin), body: JSON.stringify({ status }),
      }));
    }
    const outbox = await json(await fetch(`${baseUrl}/admin/api/auth/recovery/test-outbox`, {
      headers: adminHeaders(admin),
    }));
    const requester = outbox.messages.filter(message => message.to === 'support-test@example.com');
    assert.equal(requester.length, 4);
    assert.doesNotMatch(JSON.stringify(outbox.messages), /Support Tester|form verification|verifies private|Secret reply|Internal detail|Private staff response/i);
    const opened = requester.find(message => message.type === 'support-opened-requester');
    assert.ok(opened.text.includes(payload.trackingUrl));
    const updates = requester.filter(message => message.type === 'support-requester-update');
    assert.equal(updates.length, 3);
    assert.ok(updates.every(message => !message.text.includes(payload.accessToken)));
    assert.ok(updates.some(message => message.text.includes('new reply')));
    assert.ok(updates.some(message => message.text.includes('marked resolved')));
    assert.ok(updates.some(message => message.text.includes('closure receipt')));
    const alerts = outbox.messages.filter(message => message.to === 'support@potterwell.com');
    assert.deepEqual(alerts.map(message => message.type).sort(), ['support-opened-staff', 'support-requester-reply']);
    for (const alert of alerts) {
      assert.ok(alert.text.includes(payload.reference));
      assert.equal(alert.replyTo, undefined);
      assert.doesNotMatch(JSON.stringify(alert), /Support Tester|support-test@|form verification|verifies private|Secret reply|#token=/i);
      assert.ok(!JSON.stringify(alert).includes(payload.accessToken));
    }
    assert.ok(!outbox.messages.some(message => message.to === 'app-developer@potterwell.com'));
  }, {
    SUPPORT_INBOX_EMAIL: 'support@potterwell.com',
    SEED_ADMIN_ACCOUNT: '1',
    ADMIN_EMAIL_TEST_MODE: '1',
  });
});

test('early-access website confirms consent, onboards a controlled wave, sends access, and records activation', async () => {
  await withServer(async (baseUrl, dataDir) => {
    const home = await (await fetch(baseUrl)).text();
    assert.match(home, /Join Early Access/);
    const page = await fetch(`${baseUrl}/early-access`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Put your name on the list/);

    const admin = await adminLogin(baseUrl);
    await json(await fetch(`${baseUrl}/admin/api/early-access/config`, {
      method: 'PATCH',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        config: { enrollmentStatus: 'open', statusMessage: 'Mobile testing signup is open.' },
        reason: 'Open integration-test registration.',
      }),
    }));

    const signupResponse = await fetch(`${baseUrl}/early-access/signups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Early',
        email: 'early-access@example.com',
        platforms: ['android'],
        webFuture: true,
        consent: true,
        ageConfirmed: true,
        source: 'integration-test',
        utmCampaign: 'partner-preview',
        faxNumber__nb_ea_29: '',
      }),
    });
    assert.equal(signupResponse.status, 202);
    assert.deepEqual(await signupResponse.json(), { ok: true, message: 'Check your email to confirm your signup.' });

    async function outboxMessages() {
      const outbox = await json(await fetch(`${baseUrl}/admin/api/auth/recovery/test-outbox`, { headers: adminHeaders(admin) }));
      return outbox.messages || [];
    }

    async function waitForMessage(predicate) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const found = (await outboxMessages()).find(predicate);
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('Timed out waiting for early-access email.');
    }

    const confirmation = await waitForMessage(message => message.type === 'early-access-confirmation');
    assert.equal(confirmation.to, 'early-access@example.com');
    assert.ok(confirmation.confirmationToken);
    const confirmed = await json(await fetch(`${baseUrl}/early-access/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: confirmation.confirmationToken }),
    }));
    assert.equal(confirmed.ok, true);

    let signups = await json(await fetch(`${baseUrl}/admin/api/early-access/signups`, { headers: adminHeaders(admin) }));
    assert.equal(signups.signups.length, 1);
    assert.equal(signups.signups[0].consentStatus, 'confirmed');
    assert.deepEqual(signups.signups[0].platforms, ['android', 'web_future']);

    await json(await fetch(`${baseUrl}/admin/api/admins`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        displayName: 'Early Support',
        email: 'early-support@example.com',
        role: 'support',
        temporaryPassword: 'EarlySupport9!',
        reason: 'Verify early-access support permissions.',
      }),
    }));
    const support = await loginAdminCredentials(baseUrl, { displayName: 'Early Support', password: 'EarlySupport9!' });
    const supportMe = await json(await fetch(`${baseUrl}/admin/api/auth/me`, { headers: adminHeaders(support) }));
    assert.ok(supportMe.admin.permissions.includes('earlyAccess:read'));
    assert.ok(supportMe.admin.permissions.includes('earlyAccess:write'));
    assert.equal(supportMe.admin.permissions.includes('earlyAccess:send'), false);
    assert.equal((await fetch(`${baseUrl}/admin/api/early-access/summary`, { headers: adminHeaders(support) })).status, 200);
    const supportSignupsResponse = await fetch(`${baseUrl}/admin/api/early-access/signups`, { headers: adminHeaders(support) });
    assert.equal(supportSignupsResponse.status, 200);
    const supportSignups = await json(supportSignupsResponse);
    assert.match(supportSignups.signups[0].email, /^ea\*+@example\.com$/);
    assert.equal(supportSignups.signups[0].firstName, '');
    assert.equal(supportSignups.signups[0].platformEmail, '');
    const filters = { q: 'example.com', status: 'confirmed', stage: '', platform: 'android' };
    const filtered = (session, resource, body) => fetch(baseUrl + '/admin/api/early-access/' + resource, {
      method: 'POST', headers: adminHeaders(session), body: JSON.stringify(body),
    });
    const read = await json(await filtered(support, 'signups/search', filters));
    assert.deepEqual(read, supportSignups);
    assert.equal((await filtered(support, 'export.csv', { ...filters, format: 'general' })).status, 403);
    const exportCsv = data => filtered(admin, 'export.csv', data);
    for (const bad of [{}, filters, { ...filters, format: 'other' }, { ...filters, q: [], format: 'general' },
      { ...filters, platform: 'private-filter', format: 'general' }, { ...filters, status: undefined, format: 'general' }]) {
      assert.equal((await exportCsv(bad)).status, 400);
    }
    const noMatch = await exportCsv({ ...filters, q: 'private-filter', format: 'general' });
    assert.equal(noMatch.status, 200);
    assert.equal((await noMatch.text()).trim().split('\n').length, 1);
    const csv = await exportCsv({ ...filters, format: 'general' });
    assert.match(await csv.text(), /early-access@example\.com/);
    assert.ok(!(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8')).includes('private-filter'));
    const supportUpdate = await json(await fetch(`${baseUrl}/admin/api/early-access/signups/${signups.signups[0].signupId}`, {
      method: 'PATCH',
      headers: adminHeaders(support),
      body: JSON.stringify({ reason: 'Record support review without revealing contact data.', tags: ['support-reviewed'] }),
    }));
    assert.match(supportUpdate.signup.email, /^ea\*+@example\.com$/);
    assert.equal(supportUpdate.signup.firstName, '');
    assert.equal(supportUpdate.signup.platformEmail, '');
    assert.equal((await fetch(`${baseUrl}/admin/api/early-access/signups/${signups.signups[0].signupId}/erase`, {
      method: 'POST', headers: adminHeaders(support), body: JSON.stringify({ reason: 'Support must not erase PII.' }),
    })).status, 403);
    assert.equal((await fetch(`${baseUrl}/admin/api/early-access/campaigns`, { headers: adminHeaders(support) })).status, 403);
    assert.equal((await fetch(`${baseUrl}/admin/api/early-access/export.csv`, { headers: adminHeaders(support) })).status, 403);

    const selectionCampaign = await json(await fetch(`${baseUrl}/admin/api/early-access/campaigns`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        reason: 'Create the first controlled selection wave.',
        internalName: 'Android selection wave',
        type: 'selection',
        targetPlatform: 'android',
        waveSize: 1,
        subject: 'You were selected for Nine Below',
        heading: 'Your table is almost ready',
        body: 'Complete tester setup so Potterwell can prepare your mobile access.',
      }),
    }));
    const preview = await json(await fetch(`${baseUrl}/admin/api/early-access/campaigns/${selectionCampaign.campaign.campaignId}/preview`, { headers: adminHeaders(admin) }));
    assert.equal(preview.recipientCount, 1);
    await json(await fetch(`${baseUrl}/admin/api/early-access/campaigns/${selectionCampaign.campaign.campaignId}/schedule`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({ reason: 'Schedule one selected Android tester.', scheduledAt: new Date().toISOString() }),
    }));

    const selectionEmail = await waitForMessage(message => message.type === 'early-access-campaign' && message.campaignId === selectionCampaign.campaign.campaignId);
    const onboardingToken = decodeURIComponent(selectionEmail.text.match(/\/early-access\/onboarding#token=([^\s]+)/)?.[1] || '');
    assert.ok(onboardingToken);
    await json(await fetch(`${baseUrl}/early-access/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: onboardingToken,
        platformEmail: 'early-access@gmail.com',
        deviceModel: 'Pixel integration test',
        osVersion: 'Android test',
        acknowledged: true,
      }),
    }));

    const feedback = await json(await fetch(`${baseUrl}/early-access/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: onboardingToken,
        category: 'gameplay',
        severity: 'medium',
        build: 'integration-1',
        actual: 'The test feedback path correctly created a support case.',
      }),
    }));
    assert.match(feedback.reference, /^NB-/);
    const protectedSnapshot = JSON.parse(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8'));
    const storedFeedback = protectedSnapshot.supportTickets.find(ticket => ticket.publicReference === feedback.reference);
    assert.match(storedFeedback.protectedPayloadEncrypted, /^v1\./);
    assert.equal(storedFeedback.earlyAccessSignupId, signups.signups[0].signupId);
    assert.equal(storedFeedback.contactEmail, '');
    const protectedText = JSON.stringify(protectedSnapshot);
    assert.equal(protectedText.includes('early-access@example.com'), false);
    assert.equal(protectedText.includes('early-access@gmail.com'), false);
    assert.equal(protectedText.includes('Pixel integration test'), false);
    assert.equal(protectedText.includes('The test feedback path correctly created a support case.'), false);
    assert.equal(protectedText.includes(admin.token), false);
    const supportTickets = await json(await fetch(`${baseUrl}/admin/api/support/tickets`, { headers: adminHeaders(support) }));
    const supportVisibleFeedback = supportTickets.tickets.find(ticket => ticket.publicReference === feedback.reference);
    assert.equal(supportVisibleFeedback.contactName, 'Early access tester');
    assert.equal(supportVisibleFeedback.contactEmail, null);
    assert.match(supportVisibleFeedback.message, /correctly created a support case/);

    const ownerTickets = await json(await fetch(`${baseUrl}/admin/api/support/tickets`, { headers: adminHeaders(admin) }));
    const ownerVisibleFeedback = ownerTickets.tickets.find(ticket => ticket.publicReference === feedback.reference);
    assert.equal(ownerVisibleFeedback.contactEmail, 'early-access@example.com');

    const accessCampaign = await json(await fetch(`${baseUrl}/admin/api/early-access/campaigns`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        reason: 'Create the first Android access wave.',
        internalName: 'Android access wave',
        type: 'access',
        targetPlatform: 'android',
        waveSize: 1,
        subject: 'Nine Below early access starts now',
        heading: 'Welcome to the first deal',
        body: 'Install the private testing build and use your one-use Nine Below code.',
        accessUrl: 'https://play.google.com/apps/testing/com.potterwell.ninebelow',
      }),
    }));
    await json(await fetch(`${baseUrl}/admin/api/early-access/campaigns/${accessCampaign.campaign.campaignId}/schedule`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({ reason: 'Schedule one ready Android tester.', scheduledAt: new Date().toISOString() }),
    }));
    const accessEmail = await waitForMessage(message => message.type === 'early-access-campaign' && message.campaignId === accessCampaign.campaign.campaignId);
    const inviteCode = accessEmail.text.match(/one-use Nine Below invite code: ([A-Z0-9-]+)/)?.[1];
    assert.ok(inviteCode);
    assert.equal(accessEmail.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');

    const activatedPlayer = await json(await fetch(`${baseUrl}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: testDisplayName('EarlyUser'), password: 'StrongPass9!', inviteCode }),
    }));
    assert.ok(activatedPlayer.user.userId);
    signups = await json(await fetch(`${baseUrl}/admin/api/early-access/signups`, { headers: adminHeaders(admin) }));
    assert.equal(signups.signups[0].testerStage, 'activated');
    assert.equal(signups.signups[0].activatedUserId, activatedPlayer.user.userId);

    const googlePlayExport = await fetch(`${baseUrl}/admin/api/early-access/export.csv?format=google-play`, { headers: adminHeaders(admin) });
    assert.equal(googlePlayExport.status, 200);
    assert.match(googlePlayExport.headers.get('cache-control') || '', /no-store/);
    assert.match(await googlePlayExport.text(), /early-access@gmail\.com/);
    const postExport = await exportCsv({ ...filters, format: 'google-play', stage: 'activated' });
    assert.match(postExport.headers.get('cache-control'), /no-store/);
    assert.equal((await postExport.text()).trim(), 'early-access@gmail.com');
    const finalSnapshot = await readFile(path.join(dataDir, 'auth-store.json'), 'utf8');
    assert.equal(finalSnapshot.includes(activatedPlayer.token), false);
    assert.equal(finalSnapshot.includes(inviteCode), false);

    const trackingToken = new URLSearchParams(new URL(feedback.trackingUrl).hash.slice(1)).get('token');
    assert.ok(trackingToken);
    assert.equal((await fetch(`${baseUrl}/support/public/${feedback.reference}/access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: trackingToken }),
    })).status, 200);
    await json(await fetch(`${baseUrl}/admin/api/early-access/signups/${signups.signups[0].signupId}/erase`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({ reason: 'Verify linked early-access feedback erasure.' }),
    }));
    assert.equal((await fetch(`${baseUrl}/support/public/${feedback.reference}/access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: trackingToken }),
    })).status, 404);
    const erasedSnapshot = JSON.parse(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8'));
    assert.ok(!erasedSnapshot.supportTickets.some(ticket => ticket.publicReference === feedback.reference
      || ticket.ticketId === storedFeedback.ticketId || ticket.earlyAccessSignupId === storedFeedback.earlyAccessSignupId));
    const erasedFeedback = erasedSnapshot.supportTickets.find(ticket => ticket.source === 'early_access' && ticket.accountErased);
    assert.deepEqual(Object.keys(erasedFeedback).sort(),
      ['accountErased', 'category', 'createdAt', 'source', 'status', 'ticketId', 'updatedAt', 'userId']);
    assert.equal(erasedFeedback.userId, null);
    assert.equal(erasedFeedback.status, 'closed');
  }, {
    SEED_ADMIN_ACCOUNT: '1',
    ADMIN_BOOTSTRAP_EMAIL: 'owner@example.com',
    ADMIN_EMAIL_TEST_MODE: '1',
    EARLY_ACCESS_PII_KEY: 'integration-pii-key-that-is-at-least-thirty-two-characters',
    EARLY_ACCESS_TOKEN_SECRET: 'integration-token-key-that-is-at-least-thirty-two-characters',
    EARLY_ACCESS_POSTAL_ADDRESS: 'PO Box 9, Madison, WI 53701',
    REQUIRE_INVITE_CODE: '1',
  });
});

test('Potterwell contact requests use parent branding and the shared support inbox', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/support/public`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'potterwell',
        product: 'potterwell',
        website: 'https://potterwell.com/?support=1',
        name: 'Potterwell Visitor',
        email: 'potterwell-contact@example.com',
        category: 'partnership',
        subject: 'Partnership inquiry',
        message: 'This request verifies Potterwell contact routing and private tracking.',
        supportFaxNumber__nb_71: '',
      }),
    });
    const payload = await json(response);

    assert.equal(response.status, 201);
    assert.match(payload.reference, /^PW-/);
    assert.ok(payload.accessToken);
    assert.match(payload.trackingUrl, /\/support\/ticket\?reference=/);
    assert.match(payload.trackingUrl, /#token=/);

    const tracked = await json(await fetch(`${baseUrl}/support/public/${encodeURIComponent(payload.reference)}/access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: payload.accessToken }),
    }));
    assert.equal(tracked.ticket.source, 'potterwell');
    assert.equal(tracked.ticket.category, 'partnership');
    assert.equal(tracked.ticket.subject, 'Partnership inquiry');
    const reserved = await json(await fetch(baseUrl + '/support/public', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Example', email: 'APP-DEVELOPER@potterwell.com',
        category: 'general', subject: 'Reserved destination', message: 'Do not mail a recovery inbox.' }),
    }));
    assert.equal(reserved.emailDelivery, payload.emailDelivery);

    await new Promise(resolve => setTimeout(resolve, 50));
    const admin = await adminLogin(baseUrl);
    const outbox = await json(await fetch(`${baseUrl}/admin/api/auth/recovery/test-outbox`, {
      headers: adminHeaders(admin),
    }));
    assert.ok(outbox.messages.some(message => (
      message.type === 'support-opened-requester'
      && message.to === 'potterwell-contact@example.com'
    )));
    assert.ok(!outbox.messages.some(message => message.type === 'support-opened-staff'));
    assert.ok(!outbox.messages.some(message => message.to === 'app-developer@potterwell.com'));
    const inbox = await json(await fetch(`${baseUrl}/admin/api/support/tickets`, { headers: adminHeaders(admin) }));
    assert.equal(inbox.staffAlertsEnabled, false);
    assert.ok(inbox.tickets.some(ticket => ticket.publicReference === payload.reference));
  }, {
    SUPPORT_INBOX_EMAIL: 'app-developer@potterwell.com',
    SEED_ADMIN_ACCOUNT: '1',
    ADMIN_EMAIL_TEST_MODE: '1',
  });
});

test('public support quietly rejects submissions whose bot trap was filled', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/support/public`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'ninebelow',
        product: 'ninebelow',
        website: 'https://ninebelow.potterwell.com',
        name: 'Automated Submission',
        email: 'bot@example.com',
        category: 'general',
        subject: 'Automated submission',
        message: 'This should not create a ticket.',
        supportFaxNumber__nb_71: 'filled-by-automation',
      }),
    });
    const payload = await json(response);

    assert.equal(response.status, 202);
    assert.deepEqual(payload, { ok: true });
  });
});

test('web deletion uses linked credentials only and clears the same support data as in-app deletion', async () => {
  await withServer(async (baseUrl, dataDir) => {
    const admin = await adminLogin(baseUrl);
    const post = (route, body, token) => fetch(baseUrl + route, {
      method: 'POST', headers: token ? authHeaders(token) : { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(json);
    const outbox = async () => (await json(await fetch(baseUrl + '/admin/api/auth/recovery/test-outbox', {
      headers: adminHeaders(admin),
    }))).messages;
    for (const [method, email] of [
      ['password', ''], ['apple', 'hidden@privaterelay.appleid.com'],
      ['google', 'verified@example.com'], ['facebook', 'linked@example.com'], ['facebook', ''],
    ]) {
      const { token, user: { displayName } } = await signup(baseUrl, method);
      const credential = { provider: method, idToken: `mock:${method}:linked:${email}:Player` };
      if (method !== 'password') {
        await post('/auth/social/link', credential, token);
        const saved = JSON.parse(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8'));
        const link = saved.users.find(user => user.displayName === displayName).authProviders[method];
        assert.equal(link.displayName, '');
        assert.equal(link.email, '');
        if (email) {
          assert.ok(link.contactEncrypted);
          assert.ok(!JSON.stringify(link).includes(email));
        }
      }
      await post('/support/tickets', { message: 'Deletion path fixture' }, token);
      const confirmation = 'DELETE';
      if (method === 'password') {
        await post('/account/delete/password', { displayName, password: 'StrongPass9!', confirmation });
      } else {
        const { requestId } = await post('/account/delete/request', { displayName, email: email || 'other@example.com' });
        const notice = (await outbox()).find(item => item.requestId === requestId);
        if (email) {
          assert.equal(notice?.to, email);
          await post('/account/delete/confirm', { requestId, code: notice.code, confirmation });
        } else {
          assert.equal(notice, undefined);
          assert.equal((await fetch(baseUrl + '/auth/me', { headers: authHeaders(token) })).status, 200);
          await json(await fetch(baseUrl + '/auth/account', {
            method: 'DELETE', headers: authHeaders(token),
            body: JSON.stringify({ ...credential, method, confirmation }),
          }));
        }
      }
      assert.equal((await fetch(baseUrl + '/auth/me', { headers: authHeaders(token) })).status, 401);
      const stored = JSON.parse(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8'));
      assert.ok(stored.supportTickets.every(t => t.accountErased && !t.protectedPayloadEncrypted));
    }
  }, { SOCIAL_AUTH_TEST_MODE: '1', ADMIN_EMAIL_TEST_MODE: '1' });
});

test('deleting a former player removes their room chat without closing the lobby or erasing other posts', async () => {
  await withServer(async baseUrl => {
    const host = await signup(baseUrl, 'ChatHost');
    const guest = await signup(baseUrl, 'ChatGuest');
    const { room: { code } } = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST', headers: authHeaders(host.token), body: JSON.stringify({ maxPlayers: 3, rounds: 5 }),
    }));
    await json(await fetch(`${baseUrl}/rooms/${code}/join`, { method: 'POST', headers: authHeaders(guest.token) }));
    const sockets = [host, guest].map(({ token }) =>
      io(baseUrl, { transports: ['websocket'], auth: { token }, forceNew: true }));
    try {
      await Promise.all(sockets.map(socket => once(socket, 'connect')));
      for (const socket of sockets) await emitAck(socket, 'room:join', { code });
      await emitAck(sockets[0], 'chat:send', { code, text: 'Keep this greeting' });
      await emitAck(sockets[1], 'chat:send', { code, text: 'Former guest greeting' });
      assert.ok((await emitAck(sockets[1], 'room:leave', { code })).ok);
      const read = async () => (await emitAck(sockets[0], 'room:join', { code })).chat.map(row => row.text);
      assert.deepEqual(await read(), ['Keep this greeting', 'Former guest greeting']);
      await json(await fetch(`${baseUrl}/auth/account`, {
        method: 'DELETE', headers: authHeaders(guest.token),
        body: JSON.stringify({ method: 'password', password: 'StrongPass9!', confirmation: 'DELETE' }),
      }));
      assert.deepEqual(await read(), ['Keep this greeting']);
    } finally {
      for (const socket of sockets) socket.disconnect();
    }
  });
});

test('authenticated account deletion requires fresh credentials and revokes the account', async () => {
  await withServer(async (baseUrl, dataDir) => {
    const player = await signup(baseUrl, 'DeleteMe');
    const { ticket } = await json(await fetch(`${baseUrl}/support/tickets`, {
      method: 'POST', headers: authHeaders(player.token),
      body: JSON.stringify({ message: 'Account deletion fixture' }),
    }));
    const tickets = async () => JSON.parse(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8')).supportTickets;

    const missingConfirmation = await fetch(`${baseUrl}/auth/account`, {
      method: 'DELETE',
      headers: authHeaders(player.token),
      body: JSON.stringify({
        method: 'password',
        password: 'StrongPass9!',
        confirmation: 'NOT DELETE',
      }),
    });
    assert.equal(missingConfirmation.status, 400);

    const wrongPassword = await fetch(`${baseUrl}/auth/account`, {
      method: 'DELETE',
      headers: authHeaders(player.token),
      body: JSON.stringify({
        method: 'password',
        password: 'wrong-password',
        confirmation: 'DELETE',
      }),
    });
    assert.equal(wrongPassword.status, 401);
    assert.ok((await tickets()).some(t => t.ticketId === ticket.ticketId && t.protectedPayloadEncrypted));

    const deleted = await json(await fetch(`${baseUrl}/auth/account`, {
      method: 'DELETE',
      headers: authHeaders(player.token),
      body: JSON.stringify({
        method: 'password',
        password: 'StrongPass9!',
        confirmation: 'DELETE',
      }),
    }));
    assert.equal(deleted.ok, true);
    assert.equal(deleted.deletedUserId, player.user.userId);
    const after = await tickets();
    assert.ok(!after.some(t => t.ticketId === ticket.ticketId || t.userId === player.user.userId));
    assert.ok(after.some(t => t.accountErased && !t.protectedPayloadEncrypted));

    const oldSession = await fetch(`${baseUrl}/auth/me`, {
      headers: authHeaders(player.token),
    });
    assert.equal(oldSession.status, 401);

    const relogin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        displayName: player.user.displayName,
        password: 'StrongPass9!',
      }),
    });
    assert.equal(relogin.status, 401);
  });
});

test('admin config is canonical and malformed nested admin URLs redirect', async () => {
  await withServer(async (baseUrl) => {
    const config = await json(await fetch(`${baseUrl}/auth/config`));
    assert.equal(Object.hasOwn(config, 'apiUrl'), false);
    assert.equal(Object.hasOwn(config, 'adminUrl'), false);

    const nested = await fetch(`${baseUrl}/admin/https://ninebelow.potterwell.com/admin/`, { redirect: 'manual' });
    assert.equal(nested.status, 302);
    assert.equal(nested.headers.get('location'), '/admin/');
  }, {
    PUBLIC_API_URL: 'https://ninebelow.potterwell.com',
    ADMIN_PUBLIC_URL: 'https://ninebelow.potterwell.com/admin/https://ninebelow.potterwell.com/admin/',
  });
});

test('local JSON storage remains available outside production', async () => {
  await withServer(async (baseUrl) => {
    const admin = await adminLogin(baseUrl);
    const { health } = await json(await fetch(`${baseUrl}/admin/api/health`, { headers: adminHeaders(admin) }));
    const database = health.checks.find(check => check.id === 'database');
    assert.equal(database.status, 'healthy');
    assert.equal(database.metrics.find(metric => metric.label === 'Provider').value, 'Local JSON');
  }, { NODE_ENV: 'development', APP_ENV: 'development', DATABASE_URL: '', SEED_ADMIN_ACCOUNT: '1' });
});

test('production refuses to start without durable database storage', async () => {
  const serverPort = await freePort();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'golf9-server-test-'));
  const child = spawn(process.execPath, ['index.js'], {
    cwd: path.resolve('..', 'server'),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      APP_ENV: 'production',
      EXPO_PUBLIC_APP_ENV: 'production',
      DATABASE_URL: '',
      ALLOW_JSON_STORE_IN_PRODUCTION: '',
      ALLOW_JSON_FALLBACK_ON_DB_ERROR: '',
      PORT: String(serverPort),
      DATA_DIR: dataDir,
      CLIENT_ORIGINS: 'https://ninebelow.potterwell.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderr = [];
  child.stderr.on('data', chunk => stderr.push(String(chunk)));
  try {
    const [code] = await waitForExit(child);
    assert.notEqual(code, 0);
    assert.match(stderr.join(''), /DATABASE_URL is required in production/);
  } finally {
    child.kill('SIGTERM');
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('logout drops only its own push registrations even if the prior removal never arrived', async () => {
  await withServer(async baseUrl => {
    const first = await signup(baseUrl, 'AlertOwner');
    async function signInAgain() {
      return json(await fetch(baseUrl + '/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: first.user.displayName, password: 'StrongPass9!' }),
      }));
    }
    const other = await signInAgain();
    const renewed = await signInAgain();
    const post = async (user, route, body = {}) => json(await fetch(baseUrl + route, {
      method: 'POST', headers: authHeaders(user.token), body: JSON.stringify(body),
    }));
    const register = (user, deviceId) => post(user, '/push/register', {
      deviceId, expoPushToken: 'ExponentPushToken[local-' + deviceId + ']', platform: 'android',
    });
    assert.equal((await register(first, 'phone')).pushTokenCount, 1);
    assert.equal((await register(other, 'tablet')).pushTokenCount, 2);
    await post(first, '/auth/logout');
    assert.equal((await post(other, '/push/unregister', { deviceId: 'absent' })).pushTokenCount, 1);
    assert.equal((await register(other, 'tablet')).pushTokenCount, 1);
    assert.equal((await fetch(baseUrl + '/auth/me', { headers: authHeaders(first.token) })).status, 401);
    assert.equal((await register(renewed, 'tablet')).pushTokenCount, 1);
    const delayed = await post(other, '/push/unregister', {
      deviceId: 'tablet', expoPushToken: 'ExponentPushToken[local-tablet]',
    });
    assert.equal(delayed.pushTokenCount, 1, 'stale unregister cannot clear a renewed session');
    await assert.rejects(register(other, 'tablet'), /registration has changed/);
    await post(other, '/auth/logout');
    const remaining = await post(renewed, '/push/unregister', { deviceId: 'phone' });
    assert.equal(remaining.pushTokenCount, 1, 'stale logout cannot clear a renewed session');
    const disabled = await signInAgain();
    assert.equal((await post(disabled, '/push/unregister', { deviceId: 'tablet' })).pushTokenCount, 0,
      'a new login with alerts disabled can opt out without a cached token');
  }, { PUSH_TEST_MODE: '1' });
});

test('session revocation clears alerts for that account only, including password reset', async () => {
  await withServer(async baseUrl => {
    const owner = await adminLogin(baseUrl);
    const stats = async () => (await json(await fetch(baseUrl + '/admin/api/notifications', {
      headers: adminHeaders(owner),
    }))).stats.registeredTokens;
    const register = async (player, deviceId) => json(await fetch(baseUrl + '/push/register', {
      method: 'POST', headers: authHeaders(player.token),
      body: JSON.stringify({ deviceId, expoPushToken: 'ExpoPushToken[local-' + deviceId + ']' }),
    }));
    await register(await signup(baseUrl, 'Unaffected'), 'other');
    for (const route of ['sessions/revoke', 'password-reset', 'bulk']) {
      const player = await signup(baseUrl, 'Alerts');
      const id = player.user.userId;
      await register(player, 'left');
      await register(player, 'right');
      assert.equal(await stats(), 3);
      const path = route === 'bulk' ? 'bulk' : id + '/' + route;
      await json(await fetch(baseUrl + '/admin/api/users/' + path, {
        method: 'POST', headers: adminHeaders(owner),
        body: JSON.stringify({ action: 'revokeSessions', userIds: [id], reason: 'Synthetic alert lifecycle' }),
      }));
      assert.equal((await fetch(baseUrl + '/auth/me', { headers: authHeaders(player.token) })).status, 401);
      assert.equal(await stats(), 1);
    }
  }, { PUSH_TEST_MODE: '1' });
});

test('push notification tokens can register, rotate, and unregister', async () => {
  await withServer(async (baseUrl) => {
    const player = await signup(baseUrl, `PushTester${Date.now()}`);
    const secondPlayer = await signup(baseUrl, `PushOther${Date.now()}`);
    const first = await json(await fetch(`${baseUrl}/push/register`, {
      method: 'POST',
      headers: authHeaders(player.token),
      body: JSON.stringify({
        expoPushToken: 'ExponentPushToken[test-token-one]',
        deviceId: 'test-device',
        platform: 'android',
      }),
    }));
    assert.equal(first.ok, true);
    assert.equal(first.pushTokenCount, 1);

    const rotated = await json(await fetch(`${baseUrl}/push/register`, {
      method: 'POST',
      headers: authHeaders(player.token),
      body: JSON.stringify({
        expoPushToken: 'ExponentPushToken[test-token-two]',
        deviceId: 'test-device',
        platform: 'android',
      }),
    }));
    assert.equal(rotated.pushTokenCount, 1);

    const transferred = await json(await fetch(`${baseUrl}/push/register`, {
      method: 'POST',
      headers: authHeaders(secondPlayer.token),
      body: JSON.stringify({
        expoPushToken: 'ExponentPushToken[test-token-two]',
        deviceId: 'other-device',
        platform: 'android',
      }),
    }));
    assert.equal(transferred.pushTokenCount, 1);

    const removed = await json(await fetch(`${baseUrl}/push/unregister`, {
      method: 'POST',
      headers: authHeaders(player.token),
      body: JSON.stringify({ deviceId: 'test-device' }),
    }));
    assert.equal(removed.pushTokenCount, 0);
    const removedFromNewOwner = await json(await fetch(`${baseUrl}/push/unregister`, {
      method: 'POST',
      headers: authHeaders(secondPlayer.token),
      body: JSON.stringify({ deviceId: 'other-device' }),
    }));
    assert.equal(removedFromNewOwner.pushTokenCount, 0);
  }, { PUSH_TEST_MODE: '1' });
});

test('Player Mail requires a matching one-use review and an explicit broadcast decision', async () => {
  await withServer(async baseUrl => {
    const owner = await adminLogin(baseUrl);
    const player = await signup(baseUrl, 'MailReviewPlayer');
    const id = player.user.userId;
    await json(await fetch(baseUrl + '/push/register', {
      method: 'POST', headers: authHeaders(player.token),
      body: JSON.stringify({ expoPushToken: 'ExponentPushToken[mail-test]', deviceId: 'mail-device', platform: 'android' }),
    }));
    const draft = { title: 'Test mail', message: 'Local only', reason: 'Review test' };
    const post = (path, fields, admin = owner) => fetch(baseUrl + '/admin/api/mail' + path, {
      method: 'POST', headers: adminHeaders(admin), body: JSON.stringify({ ...draft, ...fields }),
    });
    const preview = fields => post('/preview', fields).then(json);
    const send = fields => post('', fields);
    const all = { targetType: 'all' };
    const one = { targetType: 'one', targetUsers: id };
    for (const invalid of [
      {}, { mode: 'all' }, { targetType: ' all ' }, { ...all, userId: id }, { ...all, targetUsers: id },
      { ...all, mode: 'one' }, { targetType: 'selected', targetUsers: ' , ' }, { targetType: 'one' },
      { ...one, targetUsers: id + ',MailReviewPlayer' }, { ...one, confirmBroadcast: true },
      { ...one, expiresAt: 'invalid' }, { ...one, coins: -1 }, { ...one, coins: 1.2 },
    ]) assert.equal((await post('/preview', invalid)).status, 400);
    assert.equal((await send(one)).status, 409);
    const first = await preview(all);
    assert.equal(first.count, 1);
    assert.equal(first.broadcast, true);
    assert.equal((await send({ ...all, reviewId: first.reviewId })).status, 400);
    assert.equal((await send({ ...all, reviewId: first.reviewId, confirmBroadcast: 'true' })).status, 400);
    const confirmed = { ...all, reviewId: first.reviewId, confirmBroadcast: true };
    const other = await signup(baseUrl, 'AnotherMailPlayer');
    assert.equal((await send(confirmed)).status, 409);
    const read = path => fetch(baseUrl + '/admin/api/' + path, { headers: adminHeaders(owner) }).then(json);
    assert.equal((await read('mail')).history.length, 0);
    assert.equal((await read('notifications/test-outbox')).messages.length, 0);
    const selected = { targetType: 'selected', targetUsers: id + ', ' + player.user.displayName, coins: 2 };
    const reviewed = await preview(selected);
    assert.equal(reviewed.count, 1);
    const ready = { ...selected, reviewId: reviewed.reviewId };
    for (const change of [{ coins: 5 }, { message: 'different' }, { targetUsers: other.user.userId }, { reason: 'edited' }]) {
      assert.equal((await send({ ...ready, ...change })).status, 409);
    }
    const results = await Promise.all([send(ready), send(ready)]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    const sent = await json(results.find(r => r.ok));
    assert.equal(sent.count, 1);
    assert.equal(sent.pushQueued, 1);
    const updated = await preview(all);
    assert.equal(updated.count, 2);
    assert.equal((await json(await send({ ...confirmed, reviewId: updated.reviewId }))).count, 2);
    assert.equal((await read('mail')).history.length, 2);

    await json(await fetch(baseUrl + '/admin/api/admins', {
      method: 'POST', headers: adminHeaders(owner),
      body: JSON.stringify({ displayName: 'Mail Support', role: 'support', email: 'mail@example.com',
        temporaryPassword: 'StrongPass9!', reason: 'Local support mail test' }),
    }));
    const support = await loginAdminCredentials(baseUrl, { displayName: 'Mail Support', password: 'StrongPass9!' });
    assert.equal((await post('/preview', all, support)).status, 403);
    assert.equal((await post('/preview', { ...one, coins: 1 }, support)).status, 403);
    const targeted = await json(await post('/preview', one, support));
    assert.equal((await send({ ...one, reviewId: targeted.reviewId })).status, 409);
    assert.equal((await post('', { ...one, reviewId: targeted.reviewId }, support)).status, 201);
  }, { PUSH_TEST_MODE: '1', SEED_ADMIN_ACCOUNT: '1', ADMIN_EMAIL_TEST_MODE: '1' });
});

test('admin notifications can configure templates and send custom pushes', async () => {
  await withServer(async (baseUrl) => {
    const admin = await adminLogin(baseUrl);
    const player = await signup(baseUrl, `NotifyCustom${Date.now()}`);
    await json(await fetch(`${baseUrl}/push/register`, {
      method: 'POST',
      headers: authHeaders(player.token),
      body: JSON.stringify({
        expoPushToken: 'ExponentPushToken[custom-token-one]',
        deviceId: 'custom-device',
        platform: 'android',
      }),
    }));

    const overview = await json(await fetch(`${baseUrl}/admin/api/notifications`, { headers: adminHeaders(admin) }));
    assert.equal(overview.stats.registeredUsers, 1);
    assert.equal(overview.stats.registeredTokens, 1);
    assert.equal(overview.config.types.turn.enabled, true);

    const saved = await json(await fetch(`${baseUrl}/admin/api/notifications`, {
      method: 'PATCH',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        reason: 'Integration test notification templates',
        config: {
          enabled: true,
          custom: { enabled: true },
          types: {
            ...overview.config.types,
            turn: { enabled: true, title: 'Nine Below turn', body: 'Room {roomCode} needs you.' },
          },
        },
      }),
    }));
    assert.equal(saved.config.types.turn.title, 'Nine Below turn');
    assert.equal(saved.config.types.turn.body, 'Your table is waiting.');

    const send = audience => fetch(`${baseUrl}/admin/api/notifications/send`, {
      method: 'POST', headers: adminHeaders(admin),
      body: JSON.stringify({ title: 'Audience test', body: 'Test only', reason: 'Check targeting', ...audience }),
    });
    for (const audience of [{}, { target: '  ' }, { confirmBroadcast: 'true' }, { target: player.user.userId, confirmBroadcast: true }]) {
      assert.equal((await send(audience)).status, 400);
    }
    assert.equal((await send({ target: 'unknown-player' })).status, 404);

    const sent = await json(await fetch(`${baseUrl}/admin/api/notifications/send`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        target: player.user.userId,
        title: 'Test broadcast',
        body: 'This is a custom admin notification.',
        reason: 'Integration test custom push',
      }),
    }));
    assert.equal(sent.queued, 1);
    assert.equal(sent.targetedUsers, 1);

    const outbox = await json(await fetch(`${baseUrl}/admin/api/notifications/test-outbox`, { headers: adminHeaders(admin) }));
    assert.ok(outbox.messages.some(message => message.title === 'Test broadcast' && message.to === 'ExponentPushToken[custom-token-one]'));
    assert.equal(outbox.messages.length, 1);
    const lifetime = outbox.messages[0].expiration * 1000 - outbox.messages[0].sentAt;
    assert.ok(lifetime > 86_398_000 && lifetime <= 86_400_000);
    const broadcast = await json(await send({ confirmBroadcast: true }));
    assert.equal(broadcast.queued, 1);
  }, { PUSH_TEST_MODE: '1', SEED_ADMIN_ACCOUNT: '1' });
});

test('turn push waits for background, targets the next player once and respects opt-out', async () => {
  await withServer(async (baseUrl) => {
    const admin = await adminLogin(baseUrl);
    const one = await signup(baseUrl, `TurnPushOne${Date.now()}`);
    const two = await signup(baseUrl, `TurnPushTwo${Date.now()}`);

    await json(await fetch(`${baseUrl}/push/register`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ expoPushToken: 'ExponentPushToken[turn-token-one]', deviceId: 'turn-one', platform: 'android' }),
    }));
    await json(await fetch(`${baseUrl}/push/register`, {
      method: 'POST',
      headers: authHeaders(two.token),
      body: JSON.stringify({ expoPushToken: 'ExponentPushToken[turn-token-two]', deviceId: 'turn-two', platform: 'ios' }),
    }));

    const created = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5, matchType: 'ranked', buyIn: 50_000 }),
    }));
    const code = created.room.code;
    assert.equal(created.room.matchType, 'casual');
    assert.equal(created.room.economy.buyIn, 0);
    await json(await fetch(`${baseUrl}/rooms/${code}/join`, { method: 'POST', headers: authHeaders(two.token) }));

    const socketOne = io(baseUrl, { transports: ['websocket'], auth: { token: one.token }, forceNew: true });
    const socketTwo = io(baseUrl, { transports: ['websocket'], auth: { token: two.token }, forceNew: true });
    await Promise.all([once(socketOne, 'connect'), once(socketTwo, 'connect')]);

    try {
      assert.equal((await emitAck(socketOne, 'room:join', { code })).room.code, code);
      assert.equal((await emitAck(socketTwo, 'room:join', { code })).room.code, code);
      assert.deepEqual(await emitAck(socketOne, 'room:start', { code }), { ok: true });

      assert.equal((await emitAck(socketOne, 'game:intent', { code, actionId: 'peek-one-a1', type: 'peek', payload: { r: 0, c: 0 } })).ok, true);
      assert.equal((await emitAck(socketTwo, 'game:intent', { code, actionId: 'peek-two-a1', type: 'peek', payload: { r: 0, c: 0 } })).ok, true);
      assert.equal((await emitAck(socketOne, 'game:intent', { code, actionId: 'peek-one-b1', type: 'peek', payload: { r: 0, c: 1 } })).ok, true);
      assert.equal((await emitAck(socketTwo, 'game:intent', { code, actionId: 'peek-two-b1', type: 'peek', payload: { r: 0, c: 1 } })).ok, true);

      await new Promise(resolve => setTimeout(resolve, 30));
      let outbox = await json(await fetch(`${baseUrl}/admin/api/notifications/test-outbox`, { headers: adminHeaders(admin) }));
      assert.equal(outbox.messages.some(message => message.data?.type === 'turn'), false);

      const game = (await emitAck(socketOne, 'room:join', { code })).game;
      const activeUserId = game.players[game.currentPlayerIndex].userId;
      const activeSocket = activeUserId === one.user.userId ? socketOne : socketTwo;
      assert.deepEqual(await emitAck(activeSocket, 'presence:state', { code, foreground: false }), { ok: true });

      await new Promise(resolve => setTimeout(resolve, 30));
      outbox = await json(await fetch(`${baseUrl}/admin/api/notifications/test-outbox`, { headers: adminHeaders(admin) }));
      const turnMessages = outbox.messages.filter(message => message.data?.type === 'turn');
      assert.equal(turnMessages.length, 1);
      assert.equal(turnMessages[0].channelId, 'game-alerts');
      assert.equal(turnMessages[0].expiration, Math.floor(game.turnEndsAt / 1000));
      assert.ok(turnMessages[0].expiration * 1000 > turnMessages[0].sentAt);
      assert.equal(turnMessages[0].ttl, undefined);
      assert.deepEqual(turnMessages[0].data, { type: 'turn' });
      assert.equal(turnMessages[0].body, 'Your table is waiting.');

      const waitingSocket = activeSocket === socketOne ? socketTwo : socketOne;
      const targetFor = socket => socket === socketOne
        ? 'ExponentPushToken[turn-token-one]'
        : 'ExponentPushToken[turn-token-two]';
      const presence = async (socket, foreground) => {
        assert.deepEqual(await emitAck(socket, 'presence:state', { code, foreground }), { ok: true });
      };
      const finishTurn = async (socket, id) => {
        // Both players flipped (0, 0) during Peek, so a direct swap is legal.
        for (const type of ['draw', 'replace']) {
          const payload = type === 'draw' ? {} : { r: 0, c: 0 };
          const action = { code, actionId: id + '-' + type, type, payload };
          assert.equal((await emitAck(socket, 'game:intent', action)).ok, true);
        }
      };
      const turnTargets = async () => {
        const result = await json(await fetch(`${baseUrl}/admin/api/notifications/test-outbox`, { headers: adminHeaders(admin) }));
        return result.messages.filter(message => message.data?.type === 'turn').map(message => message.to);
      };

      // Lock the waiting phone before handoff. Repeated presence events must not duplicate an alert.
      await presence(activeSocket, false);
      await presence(activeSocket, true);
      await presence(waitingSocket, false);
      assert.deepEqual(await turnTargets(), [targetFor(activeSocket)]);
      await finishTurn(activeSocket, 'handoff');
      const expected = [targetFor(activeSocket), targetFor(waitingSocket)];
      assert.deepEqual(await turnTargets(), expected);
      await presence(waitingSocket, false);
      assert.deepEqual(await turnTargets(), expected);

      // A cold restart with alerts disabled removes by installation ID, without a cached push token.
      const firstPlayer = activeSocket === socketOne ? one : two;
      const removed = await json(await fetch(`${baseUrl}/push/unregister`, {
        method: 'POST',
        headers: authHeaders(firstPlayer.token),
        body: JSON.stringify({ deviceId: activeSocket === socketOne ? 'turn-one' : 'turn-two' }),
      }));
      assert.equal(removed.pushTokenCount, 0);
      await presence(waitingSocket, true);
      await presence(activeSocket, false);
      await finishTurn(waitingSocket, 'opt-out');
      assert.deepEqual(await turnTargets(), expected);
    } finally {
      socketOne.disconnect();
      socketTwo.disconnect();
    }
  }, { PUSH_TEST_MODE: '1', SEED_ADMIN_ACCOUNT: '1' });
});

test('dev test accounts can be seeded for local playtesting', async () => {
  await withServer(async (baseUrl) => {
    const one = await json(await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 't1test', password: 't1test' }),
    }));
    const two = await json(await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 't2test', password: 't2test' }),
    }));
    const three = await json(await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 't3test', password: 't3test' }),
    }));
    const forgivingMobileEntry = await json(await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'T1TEST', password: ' T1TEST ' }),
    }));

    assert.equal(one.user.displayName, 't1test');
    assert.equal(two.user.displayName, 't2test');
    assert.equal(three.user.displayName, 't3test');
    assert.equal(forgivingMobileEntry.user.displayName, 't1test');
    assert.ok(one.user.currency.coins >= 5000);
    assert.ok(two.user.currency.coins >= 5000);
    assert.ok(three.user.currency.coins >= 5000);
  }, { SEED_TEST_ACCOUNTS: '1' });
});

test('signup enforces compact player names', async () => {
  await withServer(async (baseUrl) => {
    const tooShort = await fetch(`${baseUrl}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'A', password: 'StrongPass9!' }),
    });
    assert.equal(tooShort.status, 400);

    const tooLong = await fetch(`${baseUrl}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: '1234567890123', password: 'StrongPass9!' }),
    });
    assert.equal(tooLong.status, 400);

    const badCharacters = await fetch(`${baseUrl}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Bad Name!', password: 'StrongPass9!' }),
    });
    assert.equal(badCharacters.status, 400);

    const accepted = await json(await fetch(`${baseUrl}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Ace_12-Play', password: 'StrongPass9!' }),
    }));
    assert.equal(accepted.user.displayName, 'Ace_12-Play');
  });
});

test('pre-alpha invite gate blocks open signup and consumes admin-created invites once', async () => {
  await withServer(async (baseUrl, dataDir) => {
    const config = await json(await fetch(`${baseUrl}/auth/config`));
    assert.equal(config.inviteRequired, true);

    const blocked = await fetch(`${baseUrl}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: testDisplayName('NoInvite'), password: 'StrongPass9!' }),
    });
    assert.equal(blocked.status, 403);

    const admin = await adminLogin(baseUrl);
    const created = await json(await fetch(`${baseUrl}/admin/api/invites`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        code: 'ALPHA1',
        label: 'Alpha smoke',
        maxUses: 1,
        reason: 'integration test',
      }),
    }));
    assert.equal(created.invite.code, 'ALPHA1');
    assert.equal(created.invite.remainingUses, 1);

    const accepted = await json(await fetch(`${baseUrl}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: testDisplayName('Invited'), password: 'StrongPass9!', inviteCode: 'ALPHA1' }),
    }));
    assert.ok(accepted.token);

    const invites = await json(await fetch(`${baseUrl}/admin/api/invites`, { headers: adminHeaders(admin) }));
    assert.equal(invites.invites[0].uses.length, 1);
    assert.equal(invites.invites[0].status, 'exhausted');
    assert.equal(invites.invites[0].code, null);
    assert.equal(invites.invites[0].codePreview, 'PHA1');

    const persisted = await readFile(path.join(dataDir, 'auth-store.json'), 'utf8');
    assert.equal(persisted.includes('ALPHA1'), false);
    assert.equal(persisted.includes(admin.token), false);
    assert.equal(persisted.includes(accepted.token), false);

    const exhausted = await fetch(`${baseUrl}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: testDisplayName('Late'), password: 'StrongPass9!', inviteCode: 'ALPHA1' }),
    });
    assert.equal(exhausted.status, 403);
  }, { REQUIRE_INVITE_CODE: '1', SEED_ADMIN_ACCOUNT: '1' });
});

test('login, linking and deletion never forward verifier errors to players', async () => {
  await withServer(async baseUrl => {
    const player = await signup(baseUrl, 'PrivateAuth');
    const headers = authHeaders(player.token);
    for (const provider of ['google', 'facebook', 'apple']) {
      const field = provider === 'facebook' ? 'accessToken' : 'idToken';
      const bad = { provider, [field]: 'private-fixture' };
      const expectSafeError = async (route, body, method = 'POST') => {
        const res = await fetch(baseUrl + route, { method, headers, body: JSON.stringify(body) });
        assert.equal(res.status, 401);
        assert.deepEqual(await res.json(), { error: 'Sign-in expired or could not be verified. Please start again.' });
      };
      await expectSafeError('/auth/social/login', bad);
      await expectSafeError('/auth/social/link', bad);
      await json(await fetch(baseUrl + '/auth/social/link', {
        method: 'POST', headers,
        body: JSON.stringify({ provider, [field]: `mock:${provider}:fixture::Player` }),
      }));
      await expectSafeError('/auth/account', { ...bad, method: provider, confirmation: 'DELETE' }, 'DELETE');
    }
    assert.equal((await fetch(baseUrl + '/auth/me', { headers })).status, 200);
  }, { SOCIAL_AUTH_TEST_MODE: '1' });
});

test('social auth gates new accounts and links existing profiles', async () => {
  await withServer(async (baseUrl) => {
    const config = await json(await fetch(`${baseUrl}/auth/config`));
    assert.equal(config.providers.google, true);
    assert.equal(config.providers.facebook, true);

    const googleToken = 'mock:google:g-1:golf@example.com:Golfy Google';
    const needsProfile = await json(await fetch(`${baseUrl}/auth/social/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google', idToken: googleToken }),
    }));
    assert.equal(needsProfile.requiresProfile, true);
    assert.equal(needsProfile.provider, 'google');
    assert.equal(needsProfile.inviteRequired, true);
    assert.equal(needsProfile.suggestedDisplayName, '');
    assert.doesNotMatch(JSON.stringify(needsProfile), /Golfy|golf@example/);

    const blocked = await fetch(`${baseUrl}/auth/social/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google', idToken: googleToken, displayName: testDisplayName('Social') }),
    });
    assert.equal(blocked.status, 403);

    const admin = await adminLogin(baseUrl);
    await json(await fetch(`${baseUrl}/admin/api/invites`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        code: 'SOCIAL1',
        label: 'Social smoke',
        maxUses: 1,
        reason: 'integration test',
      }),
    }));
    await json(await fetch(`${baseUrl}/admin/api/invites`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        code: 'PASS1',
        label: 'Password smoke',
        maxUses: 1,
        reason: 'integration test',
      }),
    }));

    const displayName = testDisplayName('Google');
    const accepted = await json(await fetch(`${baseUrl}/auth/social/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google', idToken: googleToken, displayName, inviteCode: 'SOCIAL1' }),
    }));
    assert.ok(accepted.token);
    assert.equal(accepted.user.displayName, displayName);
    assert.equal(accepted.user.authProviders.google, true);
    assert.equal(accepted.user.authProviders.facebook, false);

    const repeat = await json(await fetch(`${baseUrl}/auth/social/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google', idToken: googleToken }),
    }));
    assert.equal(repeat.user.userId, accepted.user.userId);

    const passwordUser = await signup(baseUrl, `Pass${Date.now()}`, 'PASS1');
    const facebookToken = 'mock:facebook:fb-1:face@example.com:Face Friend';
    const linked = await json(await fetch(`${baseUrl}/auth/social/link`, {
      method: 'POST',
      headers: authHeaders(passwordUser.token),
      body: JSON.stringify({ provider: 'facebook', accessToken: facebookToken }),
    }));
    assert.equal(linked.user.userId, passwordUser.user.userId);
    assert.equal(linked.user.authProviders.facebook, true);

    const facebookLogin = await json(await fetch(`${baseUrl}/auth/social/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'facebook', accessToken: facebookToken }),
    }));
    assert.equal(facebookLogin.user.userId, passwordUser.user.userId);

    const conflict = await fetch(`${baseUrl}/auth/social/link`, {
      method: 'POST',
      headers: authHeaders(accepted.token),
      body: JSON.stringify({ provider: 'facebook', accessToken: facebookToken }),
    });
    assert.equal(conflict.status, 409);
  }, { REQUIRE_INVITE_CODE: '1', SEED_ADMIN_ACCOUNT: '1', SOCIAL_AUTH_TEST_MODE: '1' });
});

test('Apple links to the existing cross-platform player without email merges and supports verified deletion', async () => {
  await withServer(async (baseUrl, dataDir) => {
    const player = await signup(baseUrl, testDisplayName('Existing'));
    const headers = authHeaders(player.token);
    const appleToken = 'mock:apple:apple-one:hidden@privaterelay.appleid.com:Apple';
    const payload = { provider: 'apple', idToken: appleToken };
    const linked = await json(await fetch(baseUrl + '/auth/social/link', { method: 'POST', headers, body: JSON.stringify(payload) }));
    assert.equal(linked.user.userId, player.user.userId);
    assert.equal(linked.user.authProviders.apple, true);
    assert.equal(linked.user.passwordSignIn, true);
    for (const platform of ['ios', 'android']) {
      const login = await json(await fetch(baseUrl + '/auth/social/login', {
        method: 'POST', headers: { ...headers, 'X-Golf9-Platform': platform }, body: JSON.stringify(payload),
      }));
      assert.equal(login.user.userId, player.user.userId);
      assert.equal(login.user.currency.coins, player.user.currency.coins);
      assert.equal(login.user.currency.lifetimeCoins, player.user.currency.lifetimeCoins);
      assert.deepEqual(login.user.stats, player.user.stats);
    }
    const stored = JSON.parse(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8'));
    const appleLink = stored.users.find(user => user.userId === player.user.userId).authProviders.apple;
    assert.ok(appleLink.contactEncrypted);
    assert.equal(appleLink.email, '');
    assert.doesNotMatch(JSON.stringify(linked), /contactEncrypted|appleGrantsEncrypted|privaterelay/);
    const stranger = await json(await fetch(baseUrl + '/auth/social/login', { method: 'POST', headers,
      body: JSON.stringify({ provider: 'apple', idToken: 'mock:apple:different-sub:hidden@privaterelay.appleid.com:Other' }) }));
    assert.equal(stranger.requiresProfile, true, 'same email must not merge identities');
    const other = await signup(baseUrl, testDisplayName('Other'));
    const conflict = await fetch(baseUrl + '/auth/social/link', { method: 'POST', headers: authHeaders(other.token), body: JSON.stringify(payload) });
    assert.equal(conflict.status, 409);
    const wrongDeletion = await fetch(baseUrl + '/auth/account', { method: 'DELETE', headers,
      body: JSON.stringify({ confirmation: 'DELETE', method: 'apple', idToken: 'mock:apple:someone-else::Other' }) });
    assert.equal(wrongDeletion.status, 401);
    const deleted = await json(await fetch(baseUrl + '/auth/account', { method: 'DELETE', headers,
      body: JSON.stringify({ confirmation: 'DELETE', method: 'apple', idToken: appleToken }) }));
    assert.equal(deleted.ok, true);
    assert.equal((await fetch(baseUrl + '/auth/me', { headers })).status, 401);
  }, { SOCIAL_AUTH_TEST_MODE: '1' });
});

test('verified mobile identities continue profile setup without replaying provider tokens and are consumed once', async () => {
  const verifier = 'test-device-verifier'.padEnd(64, 'x');
  const records = ['apple', 'facebook'].map(provider => ({
    requestId: provider + '-verified-challenge', provider, platform: 'ios', purpose: 'login', userId: null,
    codeChallenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    nonce: 'already-verified-nonce', status: 'verified', expiresAt: Date.now() + 600000,
    profileEncrypted: encryptEarlyAccessContact({ provider, providerUserId: provider + '-identity',
      email: '', emailVerified: false, displayName: '' }),
  }));
  await withSeededServer({ providerTransactions: records }, async (baseUrl, dataDir) => {
    for (const provider of ['apple', 'facebook']) {
      const payload = { provider, challengeId: provider + '-verified-challenge', verifier };
      const request = body => fetch(baseUrl + '/auth/social/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const needsProfile = await json(await request(payload));
      assert.equal(needsProfile.requiresProfile, true);
      const retryBadName = await request({ ...payload, displayName: 'not a valid name' });
      assert.equal(retryBadName.status, 400);
      const signedUp = await json(await request({ ...payload, displayName: testDisplayName(provider) }));
      assert.equal(signedUp.user.authProviders[provider], true);
      assert.equal((await request(payload)).status, 401);
    }
    const stored = JSON.parse(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8'));
    assert.deepEqual(stored.providerTransactions, []);
  }, { SOCIAL_AUTH_TEST_MODE: '1', REQUIRE_INVITE_CODE: '0' });
});

test('unconfigured Apple remains hidden and callbacks/challenges cannot bypass authentication', async () => {
  await withServer(async baseUrl => {
    const config = await json(await fetch(baseUrl + '/auth/config'));
    assert.equal(config.providers.apple, false);
    assert.equal(config.mobileProviders.appleIos, false);
    assert.equal(config.mobileProviders.appleAndroid, false);
    const challenge = await fetch(baseUrl + '/auth/social/challenge', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'apple', platform: 'ios', purpose: 'link', codeChallenge: 'a'.repeat(43) }) });
    assert.equal(challenge.status, 401);
    const callback = await fetch(baseUrl + '/auth/apple/callback', { method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://appleid.apple.com' },
      body: 'state=forged&code=forged' });
    assert.equal(callback.status, 400);
    assert.equal(callback.headers.get('cache-control'), 'no-store');
    assert.equal(callback.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(callback.headers.get('location'), null);
  }, { APPLE_SIGN_IN_ENABLED: '0', SOCIAL_AUTH_TEST_MODE: '0' });
});

test('admin searches keep terms out of audit data and distinguish tester lookup from updates', async () => {
  await withServer(async (baseUrl, dataDir) => {
    const player = await signup(baseUrl, 'Lookup');
    const headers = adminHeaders(await adminLogin(baseUrl));
    const call = (path, data, auth = headers) => fetch(baseUrl + '/admin/api/' + path, {
      headers: auth, ...(data && { method: 'POST', body: JSON.stringify(data) }),
    });
    const marker = 'synthetic-query-41';
    const legacy = await call('users?q=' + marker);
    assert.equal(legacy.status, 200);
    assert.ok(!(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8')).includes(marker));
    for (const resource of ['users', 'live-ops/testers', 'clubs']) {
      const route = resource + '/search';
      const query = { q: 'Lookup' };
      assert.equal((await call(route, query, authHeaders(player.token))).status, 401);
      assert.equal((await call(route, { q: [marker] })).status, 400);
      const result = await call(route, query);
      assert.match(result.headers.get('cache-control'), /no-store/);
      const data = await json(result);
      const old = await json(await call(resource + '?q=Lookup'));
      const ids = x => x.users?.map(u => u.userId) ?? x.clubs.map(c => c.clubId);
      assert.deepEqual(ids(data), ids(old));
      if (data.users) assert.ok(ids(data).includes(player.user.userId));
      const empty = await json(await call(route, { q: marker }));
      assert.equal(ids(empty).length, 0);
    }
    assert.equal((await call('users/search', { q: '', archived: 'false' })).status, 400);
    assert.equal((await json(await call('users/search', { q: 'Lookup', archived: true }))).users.length, 0);
    const { audit } = await json(await call('audit'));
    const events = audit.filter(e => e.action === 'admin.users.search');
    assert.equal(events.length, 5);
    assert.ok(events.every(e => !Object.hasOwn(e.details, 'query')));
    assert.deepEqual(events[0].details, { filtered: true, archived: true });
    assert.ok(!audit.some(e => e.action === 'admin.live_ops.testers.update'));
    assert.ok(!(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8')).includes(marker));
  }, { SEED_ADMIN_ACCOUNT: '1', ADMIN_EMAIL_TEST_MODE: '1', PUSH_TEST_MODE: '1' });
});

test('admin console supports MFA login, audited player ops, support tickets, and bans', async () => {
  await withServer(async (baseUrl) => {
    const player = await signup(baseUrl, `Ops${Date.now()}`);

    const denied = await fetch(`${baseUrl}/admin/api/users`, {
      headers: authHeaders(player.token),
    });
    assert.equal(denied.status, 401);

    const ticket = await json(await fetch(`${baseUrl}/support/tickets`, {
      method: 'POST',
      headers: { ...authHeaders(player.token), 'X-Golf9-Device-Id': 'ops-device' },
      body: JSON.stringify({ subject: 'Coin issue', message: 'I need help with my test balance.' }),
    }));
    assert.equal(ticket.ticket.status, 'open');

    const { cookie } = await adminLogin(baseUrl);

    const usersList = await json(await fetch(`${baseUrl}/admin/api/users?q=Ops`, { headers: { Cookie: cookie } }));
    assert.ok(usersList.users.some(user => user.userId === player.user.userId));

    const adjustment = await json(await fetch(`${baseUrl}/admin/api/users/${player.user.userId}/coins/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ amount: 250, reason: 'Support test credit' }),
    }));
    assert.equal(adjustment.after, adjustment.before + 250);

    const xpAdjustment = await json(await fetch(`${baseUrl}/admin/api/users/${player.user.userId}/progression/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ xpDelta: 1200, reason: 'Support test XP credit' }),
    }));
    assert.equal(xpAdjustment.before.level, 1);
    assert.equal(xpAdjustment.after.level, 2);

    const levelAdjustment = await json(await fetch(`${baseUrl}/admin/api/users/${player.user.userId}/progression/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ level: 10, reason: 'Support test level correction' }),
    }));
    assert.equal(levelAdjustment.after.level, 10);
    assert.equal(levelAdjustment.user.progression.level, 10);

    const tickets = await json(await fetch(`${baseUrl}/admin/api/support/tickets`, { headers: { Cookie: cookie } }));
    assert.ok(tickets.tickets.some(item => item.ticketId === ticket.ticket.ticketId));

    const archived = await json(await fetch(`${baseUrl}/admin/api/users/${player.user.userId}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ reason: 'Automated archive test' }),
    }));
    assert.equal(archived.user.archived, true);
    assert.equal(archived.revokedSessions, 1);

    const hiddenAfterArchive = await json(await fetch(`${baseUrl}/admin/api/users?q=Ops`, { headers: { Cookie: cookie } }));
    assert.equal(hiddenAfterArchive.users.some(user => user.userId === player.user.userId), false);
    const archivedList = await json(await fetch(`${baseUrl}/admin/api/users?q=Ops&archived=1`, { headers: { Cookie: cookie } }));
    assert.ok(archivedList.users.some(user => user.userId === player.user.userId));
    const archivedBlocked = await fetch(`${baseUrl}/auth/me`, { headers: authHeaders(player.token) });
    assert.equal(archivedBlocked.status, 401);

    const restored = await json(await fetch(`${baseUrl}/admin/api/users/${player.user.userId}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ reason: 'Automated restore test' }),
    }));
    assert.equal(restored.user.archived, false);

    const bulkCoins = await json(await fetch(`${baseUrl}/admin/api/users/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        action: 'grantCoins',
        userIds: [player.user.userId],
        amount: 75,
        reason: 'Automated bulk coin test',
      }),
    }));
    assert.equal(bulkCoins.results[0].ok, true);
    assert.equal(bulkCoins.results[0].after, bulkCoins.results[0].before + 75);

    const bulkMute = await json(await fetch(`${baseUrl}/admin/api/users/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        action: 'chat_mute',
        userIds: [player.user.userId],
        durationMs: 60 * 60 * 1000,
        reason: 'Automated bulk mute test',
      }),
    }));
    assert.equal(bulkMute.results[0].ok, true);

    const relogin = await json(await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: player.user.displayName, password: 'StrongPass9!' }),
    }));
    assert.equal(relogin.user.userId, player.user.userId);

    await json(await fetch(`${baseUrl}/admin/api/users/${player.user.userId}/moderation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ action: 'account_ban', reason: 'Automated admin test' }),
    }));

    const blocked = await fetch(`${baseUrl}/auth/me`, { headers: authHeaders(relogin.token) });
    assert.equal(blocked.status, 403);

    const audit = await json(await fetch(`${baseUrl}/admin/api/audit`, { headers: { Cookie: cookie } }));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.users.coins.adjust'));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.users.progression.adjust'));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.users.archive'));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.users.restore'));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.users.moderation'));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.users.bulk.grantCoins'));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.users.bulk.chat_mute'));
  }, { SEED_ADMIN_ACCOUNT: '1' });
});

test('owner can replace only their own codes with fresh TOTP, not a recovery code or expired session', async () => {
  await withServer(async (baseUrl, dataDir) => {
    const owner = await adminLogin(baseUrl);
    const headers = adminHeaders(owner);
    const getState = async () => JSON.parse(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8'));
    const initial = await getState();
    const oldCode = owner.enrollment.recoveryCodes[0];
    const secret = adminTotpSecrets.get(adminTotpKey(baseUrl, 'admin'));
    const replace = body => fetch(baseUrl + '/admin/api/auth/mfa/recovery-codes/replace', {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    const manager = await json(await fetch(baseUrl + '/admin/api/admins', { headers }));
    assert.equal(manager.canReplaceOwnRecoveryCodes, true);
    assert.equal((await replace({ code: oldCode, confirmed: true })).status, 400);
    const code = generateTotp(secret, { time: Date.now() + 30_000 });
    assert.equal((await replace({ code })).status, 400);
    assert.equal((await replace({ code, confirmed: true, adminId: 'other' })).status, 400);
    const attempts = await Promise.all([replace({ code, confirmed: true }), replace({ code, confirmed: true })]);
    assert.equal(attempts.filter(r => r.status === 200).length, 1);
    assert.ok(attempts.some(r => [403, 409].includes(r.status)));
    const success = attempts.find(r => r.ok);
    assert.match(success.headers.get('cache-control'), /no-store/);
    const { recoveryCodes } = await json(success);
    assert.equal(new Set(recoveryCodes).size, 10);
    const saved = await getState();
    assert.equal(saved.admins[0].mfaSecretEncrypted, initial.admins[0].mfaSecretEncrypted);
    assert.equal(saved.admins[0].mfaRecoveryCodeHashes.length, 10);
    assert.ok(saved.adminAudit.some(entry => entry.action === 'admin.mfa.recovery_codes.replaced'));
    assert.ok(!recoveryCodes.some(value => JSON.stringify(saved).includes(value)));
    assert.equal((await fetch(baseUrl + '/admin/api/auth/me', { headers })).status, 200);
    const verify = value => fetch(baseUrl + '/admin/api/auth/mfa/verify', {
      method: 'POST', headers, body: JSON.stringify({ code: value }),
    });
    assert.equal((await verify(oldCode)).status, 403);
    assert.equal((await verify(recoveryCodes[0])).status, 200);
    assert.equal((await verify(recoveryCodes[0])).status, 403);
    await withSeededServer(await getState(), async (restarted, dir) => {
      const useCode = value => fetch(restarted + '/admin/api/auth/mfa/verify', {
        method: 'POST', headers, body: JSON.stringify({ code: value }),
      });
      assert.equal((await useCode(oldCode)).status, 403);
      assert.equal((await useCode(recoveryCodes[0])).status, 403);
      assert.equal((await useCode(recoveryCodes[1])).status, 200);
      const reloaded = JSON.parse(await readFile(path.join(dir, 'auth-store.json'), 'utf8'));
      assert.equal(reloaded.admins[0].mfaRecoveryCodeHashes.length, 8);
    });

    const store = normalizeAdminStore(initial);
    const req = { headers: {}, admin: { admin: store.admins[0], session: store.adminSessions[0] },
      body: { confirmed: true, code: generateTotp(secret, { time: Date.now() + 30_000 }) } };
    req.admin.session.mfaVerifiedAt = Date.now() - 301_000;
    req.headers.cookie = owner.cookie;
    let status;
    const denied = requireAdmin(store)(req, {
      status(value) { status = value; return this; }, json: value => value,
    }, () => assert.fail('expired session accepted'));
    assert.equal(status, 403);
    assert.equal(denied.code, 'ADMIN_MFA_REQUIRED');
    req.admin = { admin: store.admins[0], session: store.adminSessions[0] };
    const previous = [...req.admin.admin.mfaRecoveryCodeHashes];
    assert.equal((await replaceOwnRecoveryCodes(store, req, assert.fail)).status, 403);
    req.admin.session.mfaVerifiedAt = Date.now();
    const failed = await replaceOwnRecoveryCodes(store, req, async () => {
      normalizeAdminStore(store);
      throw new Error('test storage failure');
    });
    assert.equal(failed.status, 503);
    assert.equal(failed.recoveryCodes, undefined);
    assert.deepEqual(store.admins[0].mfaRecoveryCodeHashes, previous);

    store.adminSessions[0].mfaVerifiedAt = null;
    store.adminSessions[0].challengeExpiresAt = Date.now() + 60_000;
    const token = decodeURIComponent(owner.cookie.split('=')[1]);
    const unspent = await verifyAdminMfa(store, req, token, oldCode, async () => {
      throw new Error('test storage failure');
    });
    assert.equal(unspent.status, 503);
    assert.equal(store.adminSessions[0].mfaVerifiedAt, null);
    assert.deepEqual(store.admins[0].mfaRecoveryCodeHashes, previous);
  }, { SEED_ADMIN_ACCOUNT: '1' });
});

test('admin authenticator recovery codes are single use', async () => {
  await withServer(async (baseUrl) => {
    const enrolled = await adminLogin(baseUrl);
    const recoveryCode = enrolled.enrollment?.recoveryCodes?.[0];
    assert.ok(recoveryCode);

    const firstLoginRes = await fetch(`${baseUrl}/admin/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'admin', password: 'admin9' }),
    });
    const firstLogin = await json(firstLoginRes);
    assert.equal(firstLogin.mfaRequired, true);
    const firstCookie = firstLoginRes.headers.get('set-cookie').split(';')[0];
    const firstUse = await json(await fetch(`${baseUrl}/admin/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: firstCookie },
      body: JSON.stringify({ code: recoveryCode }),
    }));
    assert.equal(firstUse.admin.recoveryCodesRemaining, 9);

    const secondLoginRes = await fetch(`${baseUrl}/admin/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'admin', password: 'admin9' }),
    });
    await json(secondLoginRes);
    const secondCookie = secondLoginRes.headers.get('set-cookie').split(';')[0];
    const reused = await fetch(`${baseUrl}/admin/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: secondCookie },
      body: JSON.stringify({ code: recoveryCode }),
    });
    assert.equal(reused.status, 403);
  }, { SEED_ADMIN_ACCOUNT: '1' });
});

test('admin authenticator codes cannot be replayed and repeated MFA failures lock verification', async () => {
  await withServer(async (baseUrl, dataDir) => {
    await adminLogin(baseUrl);
    const secret = adminTotpSecrets.get(adminTotpKey(baseUrl, 'admin'));
    assert.ok(secret);
    const futureCode = generateTotp(secret, { time: Date.now() + 30_000 });

    const login = async () => {
      const response = await fetch(`${baseUrl}/admin/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'admin', password: 'admin9' }),
      });
      assert.equal(response.status, 200);
      const payload = await json(response);
      assert.equal(Object.hasOwn(payload.admin, 'email'), false);
      assert.equal(Object.hasOwn(payload.admin, 'role'), false);
      assert.equal(Object.hasOwn(payload.admin, 'permissions'), false);
      return response.headers.get('set-cookie').split(';')[0];
    };
    const verify = (cookie, code) => fetch(`${baseUrl}/admin/api/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ code }),
    });

    assert.equal((await verify(await login(), futureCode)).status, 200);
    const replayCookie = await login();
    assert.equal((await verify(replayCookie, futureCode)).status, 403);
    for (let attempt = 0; attempt < 7; attempt += 1) {
      assert.equal((await verify(replayCookie, '111111')).status, 403);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    const persisted = JSON.parse(await readFile(path.join(dataDir, 'auth-store.json'), 'utf8'));
    const persistedAdmin = persisted.admins.find(admin => admin.displayName === 'admin');
    assert.equal(persistedAdmin.mfaFailedAttempts, 8);
    assert.equal(persistedAdmin.mfaLockedUntil > Date.now(), true);
  }, { SEED_ADMIN_ACCOUNT: '1' });
});

test('device moderation checks still apply without attributing denied logins to another player', async () => {
  await withServer(async baseUrl => {
    const owner = await adminLogin(baseUrl);
    const target = await json(await fetch(baseUrl + '/auth/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Golf9-Device-Id': 'moderated-fixture' },
      body: JSON.stringify({ displayName: testDisplayName('Target'), password: 'Test9!' + crypto.randomUUID() }),
    }));
    const other = await signup(baseUrl, 'Other');
    await json(await fetch(baseUrl + '/admin/api/users/' + target.user.userId + '/moderation', {
      method: 'POST', headers: adminHeaders(owner),
      body: JSON.stringify({ action: 'device_ban', reason: 'Temporary fixture only' }),
    }));
    const signIn = deviceId => fetch(baseUrl + '/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Golf9-Device-Id': deviceId },
      body: JSON.stringify({ displayName: other.user.displayName, password: 'StrongPass9!' }),
    });
    assert.equal((await signIn('moderated-fixture')).status, 403);
    assert.equal((await signIn('allowed-fixture')).status, 200);
    const profile = await json(await fetch(baseUrl + '/admin/api/users/' + other.user.userId, { headers: adminHeaders(owner) }));
    assert.equal(profile.user.knownDevices.length, 1);
  }, { SEED_ADMIN_ACCOUNT: '1', ADMIN_EMAIL_TEST_MODE: '1' });
});

test('staff role boundaries protect the same ticket, reward, export and session across roles', async () => {
  await withServer(async baseUrl => {
    const owner = await adminLogin(baseUrl);
    const player = await json(await fetch(baseUrl + '/auth/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Golf9-Device-Id': 'role-test-device' },
      body: JSON.stringify({ displayName: testDisplayName('RoleTest'), password: 'Test9!' + crypto.randomUUID() }),
    }));
    const id = player.user.userId;
    const call = (session, route, body) => fetch(baseUrl + '/admin/api/' + route, {
      method: body ? 'POST' : 'GET', headers: adminHeaders(session),
      body: body ? JSON.stringify(body) : undefined,
    });
    const reason = 'Isolated role regression';
    const ticket = await json(await fetch(baseUrl + '/support/public', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'potterwell', product: 'potterwell', name: 'Case Fixture',
        email: 'case-fixture@example.com', category: 'general',
        subject: 'Private test subject', message: 'Private test description',
      }),
    }));
    const draft = { title: 'Reward preview', message: 'Preview only', reason, targetType: 'one', targetUsers: id, coins: 2 };
    const before = await json(await call(owner, 'users/' + id));
    assert.equal(before.user.knownDevices.length, 1);
    for (const role of ['support', 'moderator', 'readOnly', 'economy']) {
      const displayName = 'Staff ' + role;
      const password = 'Test9!' + crypto.randomUUID();
      const created = await json(await call(owner, 'admins', {
        displayName, email: role.toLowerCase() + '@example.com', role, temporaryPassword: password, reason,
      }));
      assert.equal(created.admin.role, role);
      const staff = await loginAdminCredentials(baseUrl, { displayName, password });
      const profile = await json(await call(staff, 'users/' + id));
      assert.deepEqual(profile.user.knownDevices, []);
      const audit = await call(staff, 'audit');
      if (role === 'moderator' || role === 'readOnly') {
        const entries = (await json(audit)).audit;
        assert.ok(entries.length);
        assert.ok(entries.every(entry => !Object.hasOwn(entry, 'details')));
      } else {
        assert.equal(audit.status, 403, role);
      }
      const tickets = await call(staff, 'support/tickets');
      if (role === 'economy') {
        assert.equal(tickets.status, 403);
      } else {
        const inbox = await json(tickets);
        const record = inbox.tickets.find(item => item.publicReference === ticket.reference);
        assert.ok(record, role);
        if (role === 'support') {
          assert.equal(record.contactEmail, 'case-fixture@example.com');
          assert.equal(record.message, 'Private test description');
        } else {
          assert.equal(record.contactEmail, null);
          assert.doesNotMatch(JSON.stringify(inbox), /case-fixture@|Case Fixture|Private test/);
        }
      }
      assert.equal((await call(staff, 'admins')).status, 403, role);
      assert.equal((await call(staff, 'early-access/export.csv')).status, 403, role);
      assert.equal((await call(staff, 'mail/preview', { ...draft, targetType: 'all', targetUsers: undefined })).status, 403, role);
      const reward = await call(staff, 'mail/preview', draft);
      if (role === 'economy') {
        assert.equal((await json(reward)).count, 1);
      } else {
        assert.equal(reward.status, 403, role);
        assert.equal((await call(staff, 'users/' + id + '/coins/adjust', { amount: 2, reason })).status, 403, role);
        assert.equal((await call(staff, 'users/bulk', { userIds: [id], action: 'grantCoins', amount: 2, reason })).status, 403, role);
      }
      const revoke = await json(await call(owner, 'admins/' + created.admin.adminId + '/sessions/revoke', { reason }));
      assert.equal(revoke.revokedSessions, 1);
      assert.equal((await call(staff, 'users/' + id)).status, 401, role);
    }
    assert.equal((await json(await call(owner, 'mail'))).history.length, 0);
    const after = await json(await call(owner, 'users/' + id));
    assert.equal(typeof before.user.currency.coins, 'number');
    assert.equal(after.user.currency.coins, before.user.currency.coins);
  }, { SEED_ADMIN_ACCOUNT: '1', PUSH_TEST_MODE: '1', ADMIN_EMAIL_TEST_MODE: '1' });
});

test('owner admins can manage admin accounts and email recovery unlocks password reset', async () => {
  await withServer(async (baseUrl) => {
    const owner = await adminLogin(baseUrl);

    const created = await json(await fetch(`${baseUrl}/admin/api/admins`, {
      method: 'POST',
      headers: adminHeaders(owner),
      body: JSON.stringify({
        displayName: 'Ops Admin',
        email: 'ops-admin@example.com',
        role: 'support',
        temporaryPassword: 'StrongPass9!',
        reason: 'Automated admin management test.',
      }),
    }));
    assert.equal(created.admin.role, 'support');
    assert.equal(created.admin.email, 'ops-admin@example.com');
    assert.equal(created.temporaryPassword, null);

    const support = await loginAdminCredentials(baseUrl, {
      displayName: 'Ops Admin',
      password: 'StrongPass9!',
    });
    const supportCookie = support.cookie;

    const forbidden = await fetch(`${baseUrl}/admin/api/admins`, { headers: { Cookie: supportCookie } });
    assert.equal(forbidden.status, 403);
    const denied = await fetch(baseUrl + '/admin/api/auth/mfa/recovery-codes/replace', {
      method: 'POST', headers: adminHeaders(support), body: JSON.stringify({ code: '123456', confirmed: true }),
    });
    assert.equal(denied.status, 403);

    const reset = await json(await fetch(`${baseUrl}/admin/api/admins/${created.admin.adminId}/password-reset`, {
      method: 'POST',
      headers: adminHeaders(owner),
      body: JSON.stringify({ temporaryPassword: 'ResetPass9!ok', reason: 'Force a reset before lockout test.' }),
    }));
    assert.equal(reset.temporaryPassword, null);

    for (let index = 0; index < 5; index += 1) {
      const failed = await fetch(`${baseUrl}/admin/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Ops Admin', password: 'wrong-password' }),
      });
      assert.ok(failed.status === 401 || failed.status === 429);
    }
    const loginAfterFailures = await fetch(`${baseUrl}/admin/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Ops Admin', password: 'ResetPass9!ok' }),
    });
    assert.equal(loginAfterFailures.status, 200);
    assert.equal((await loginAfterFailures.json()).mfaRequired, true);

    const requestRecovery = await json(await fetch(`${baseUrl}/admin/api/auth/recovery/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'ops-admin@example.com' }),
    }));
    assert.equal(requestRecovery.ok, true);

    const outbox = await json(await fetch(`${baseUrl}/admin/api/auth/recovery/test-outbox`, { headers: adminHeaders(owner) }));
    const message = outbox.messages.find(item => item.to === 'ops-admin@example.com');
    assert.ok(message?.code);

    await json(await fetch(`${baseUrl}/admin/api/auth/recovery/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: 'ops-admin@example.com',
        code: message.code,
        newPassword: 'RecoveredPass9!',
      }),
    }));

    const recovered = await loginAdminCredentials(baseUrl, {
      displayName: 'Ops Admin',
      password: 'RecoveredPass9!',
    });
    assert.equal(recovered.login.admin.displayName, 'Ops Admin');

    const audit = await json(await fetch(`${baseUrl}/admin/api/audit`, { headers: adminHeaders(owner) }));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.admins.create'));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.password_recovery.completed'));
  }, { SEED_ADMIN_ACCOUNT: '1', ADMIN_EMAIL_TEST_MODE: '1' });
});

test('admin competitive operations manage config, players, and ranked queues', async () => {
  await withServer(async (baseUrl) => {
    const player = await signup(baseUrl, `RankOps${Date.now()}`);

    const { cookie } = await adminLogin(baseUrl);

    const overview = await json(await fetch(`${baseUrl}/admin/api/competitive/overview`, { headers: { Cookie: cookie } }));
    assert.ok(overview.overview.season.id);
    assert.ok(overview.overview.config.leagueBands.some(band => band.league === 'Legend'));
    assert.deepEqual(Object.keys(overview.overview.ladders), ['2', '3', '4']);

    const config = await json(await fetch(`${baseUrl}/admin/api/competitive/config`, { headers: { Cookie: cookie } }));
    assert.equal(config.live.placementMatchesRequired, 5);
    assert.equal(config.preflight.valid, true);

    const simulation = await json(await fetch(`${baseUrl}/admin/api/competitive/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ playerCount: 4, placement: 1, stage: 'established', mmr: 1000, opponentMmr: 1000 }),
    }));
    assert.equal(simulation.simulation.delta, 36);

    const draft = await json(await fetch(`${baseUrl}/admin/api/competitive/config/draft`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ reason: 'Integration test draft', config: { placementMatchesRequired: 6 } }),
    }));
    assert.equal(draft.draft.placementMatchesRequired, 6);

    const stillLive = await json(await fetch(`${baseUrl}/admin/api/competitive/config`, { headers: { Cookie: cookie } }));
    assert.equal(stillLive.live.placementMatchesRequired, 5);

    const published = await json(await fetch(`${baseUrl}/admin/api/competitive/config/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ reason: 'Integration test publish' }),
    }));
    assert.equal(published.live.placementMatchesRequired, 6);

    const adjusted = await json(await fetch(`${baseUrl}/admin/api/users/${player.user.userId}/competitive/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ reason: 'Integration test MMR correction', playerCount: 4, mmr: 2500, placementsPlayed: 6 }),
    }));
    assert.equal(adjusted.competitive.playerCount, 4);
    assert.equal(adjusted.competitive.mmr, 2500);
    assert.equal(adjusted.competitive.league.league, 'Gold');
    assert.equal(adjusted.competitive.placementComplete, true);

    const emblem = await json(await fetch(`${baseUrl}/ranked/display-emblem`, {
      method: 'PATCH',
      headers: authHeaders(player.token),
      body: JSON.stringify({ playerCount: 4, source: 'current' }),
    }));
    assert.equal(emblem.displayRankEmblem.playerCount, 4);
    assert.equal(emblem.displayRankEmblem.league.league, 'Gold');

    const rollback = await json(await fetch(`${baseUrl}/admin/api/competitive/config/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ reason: 'Integration test rollback', versionId: published.version.versionId }),
    }));
    assert.equal(rollback.live.placementMatchesRequired, 5);

    await json(await fetch(`${baseUrl}/ranked/queue`, {
      method: 'POST',
      headers: authHeaders(player.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    const queues = await json(await fetch(`${baseUrl}/admin/api/competitive/queues`, { headers: { Cookie: cookie } }));
    assert.ok(queues.queues.some(entry => entry.userId === player.user.userId));

    const cancelled = await json(await fetch(`${baseUrl}/admin/api/competitive/queues/${player.user.userId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ reason: 'Integration test stuck queue' }),
    }));
    assert.equal(cancelled.existed, true);

    const audit = await json(await fetch(`${baseUrl}/admin/api/audit`, { headers: { Cookie: cookie } }));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.competitive.config.publish'));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.users.competitive.adjust'));
    assert.ok(audit.audit.some(entry => entry.action === 'admin.competitive.queue.cancel'));
  }, { SEED_ADMIN_ACCOUNT: '1' });
});

test('auth, room readiness, authoritative intents, duplicate rejection, and held-card reconnect', async () => {
  await withServer(async (baseUrl) => {
    const one = await signup(baseUrl, `One${Date.now()}`);
    const two = await signup(baseUrl, `Two${Date.now()}`);

    const created = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    const code = created.room.code;
    assert.equal(created.room.players[0].cosmetics.tableTheme, undefined);

    await json(await fetch(`${baseUrl}/rooms/${code}/join`, { method: 'POST', headers: authHeaders(two.token) }));

    const socketOne = io(baseUrl, { transports: ['websocket'], auth: { token: one.token }, forceNew: true });
    const socketTwo = io(baseUrl, { transports: ['websocket'], auth: { token: two.token }, forceNew: true });
    await Promise.all([once(socketOne, 'connect'), once(socketTwo, 'connect')]);

    try {
      assert.equal((await emitAck(socketOne, 'room:join', { code })).room.code, code);
      assert.equal((await emitAck(socketTwo, 'room:join', { code })).room.code, code);
      assert.equal((await emitAck(socketOne, 'room:ready', { code, ready: true })).room.players[0].ready, true);
      assert.equal((await emitAck(socketTwo, 'room:ready', { code, ready: true })).room.players[1].ready, true);
      assert.deepEqual(await emitAck(socketOne, 'room:start', { code }), { ok: true });
      assert.equal((await emitAck(socketOne, 'room:start', { code })).error, 'Game already started.');

      const malformedPayload = await emitAck(socketOne, 'game:intent', null);
      assert.equal(malformedPayload.error, 'Game not found.');
      assert.equal(socketOne.connected, true);

      let joinOne = await emitAck(socketOne, 'room:join', { code });
      assert.equal(joinOne.game.phase, 'peek');
      assert.equal(joinOne.game.simultaneousPeek, true);
      assert.equal(joinOne.game.viewerHeldCard, null);
      assert.equal(joinOne.game.players.every(player => player.cosmetics?.tableTheme === undefined), true);

      const malformed = await emitAck(socketOne, 'game:intent', { code, actionId: 'bad', type: 'peek', payload: { r: 99, c: 0 } });
      assert.equal(malformed.error, 'Invalid action id.');

      assert.equal((await emitAck(socketOne, 'game:intent', { code, actionId: 'peek-one-a', type: 'peek', payload: { r: 0, c: 0 } })).ok, true);
      assert.equal((await emitAck(socketTwo, 'game:intent', { code, actionId: 'peek-two-a', type: 'peek', payload: { r: 0, c: 0 } })).ok, true);
      assert.equal((await emitAck(socketOne, 'game:intent', { code, actionId: 'peek-one-b', type: 'peek', payload: { r: 0, c: 1 } })).ok, true);
      assert.equal((await emitAck(socketTwo, 'game:intent', { code, actionId: 'peek-two-b', type: 'peek', payload: { r: 0, c: 1 } })).ok, true);

      joinOne = await emitAck(socketOne, 'room:join', { code });
      const currentUserId = joinOne.game.players[joinOne.game.currentPlayerIndex].userId;
      const currentSocket = currentUserId === one.user.userId ? socketOne : socketTwo;
      const currentToken = currentUserId === one.user.userId ? one.token : two.token;
      const otherSocket = currentUserId === one.user.userId ? socketTwo : socketOne;

      const outOfTurn = await emitAck(otherSocket, 'game:intent', { code, actionId: 'out-of-turn-draw', type: 'draw', payload: {} });
      assert.equal(outOfTurn.error, 'Not your turn.');

      const draw = await emitAck(currentSocket, 'game:intent', { code, actionId: 'current-draw', type: 'draw', payload: {} });
      assert.equal(draw.ok, true);
      assert.equal(typeof draw.drawn.rank, 'string');

      const duplicate = await emitAck(currentSocket, 'game:intent', { code, actionId: 'current-draw', type: 'draw', payload: {} });
      assert.equal(duplicate.duplicate, true);

      const secondDraw = await emitAck(currentSocket, 'game:intent', { code, actionId: 'second-draw', type: 'draw', payload: {} });
      assert.equal(secondDraw.error, 'You already have a held card.');

      const earlyDiscardDrawn = await emitAck(currentSocket, 'game:intent', {
        code,
        actionId: 'reject-early-discard-drawn',
        type: 'discard',
        payload: {},
      });
      assert.equal(earlyDiscardDrawn.error, 'Drawn cards can only be discarded when you have one face-down card left.');

      currentSocket.disconnect();
      const reconnected = io(baseUrl, { transports: ['websocket'], auth: { token: currentToken }, forceNew: true });
      await once(reconnected, 'connect');
      try {
        const rejoin = await emitAck(reconnected, 'room:join', { code });
        assert.equal(rejoin.game.viewerHeldCard.rank, draw.drawn.rank);
        assert.equal(rejoin.game.viewerHeldSource, 'draw');
        assert.equal(rejoin.game.viewerHeldCanDiscard, false);

        const prematureReplace = await emitAck(reconnected, 'game:intent', {
          code,
          actionId: 'premature-hidden-replace',
          type: 'replace',
          payload: { r: 0, c: 2 },
        });
        assert.equal(prematureReplace.error, 'Reveal that card before choosing whether to replace it.');

        const reveal = await emitAck(reconnected, 'game:intent', {
          code,
          actionId: 'reveal-hidden-card',
          type: 'reveal',
          payload: { r: 0, c: 2 },
        });
        assert.equal(reveal.ok, true);

        const revealedState = await emitAck(reconnected, 'room:join', { code });
        assert.equal(revealedState.game.pendingDecision.r, 0);
        assert.equal(revealedState.game.pendingDecision.c, 2);
        assert.equal(revealedState.game.players[revealedState.game.currentPlayerIndex].grid[0][2].faceUp, true);
        assert.equal(revealedState.game.viewerHeldCard.rank, draw.drawn.rank);
        assert.equal(revealedState.game.viewerHeldSource, 'draw');
        const revealedCardId = revealedState.game.pendingDecision.cardId;
        const opponentState = await emitAck(otherSocket, 'room:join', { code });
        assert.equal(opponentState.game.players[revealedState.game.currentPlayerIndex].grid[0][2].faceUp, true);
        assert.equal(opponentState.game.pendingDecision.cardId, revealedCardId);
        assert.equal(opponentState.game.tableHeld.card.id, draw.drawn.id);
        assert.equal(opponentState.game.viewerHeldCard, null);

        const keepRevealed = await emitAck(reconnected, 'game:intent', {
          code,
          actionId: 'keep-revealed-card',
          type: 'discard',
          payload: {},
        });
        assert.equal(keepRevealed.ok, true);

        const afterDecision = await emitAck(reconnected, 'room:join', { code });
        assert.equal(afterDecision.game.pendingDecision, null);
        assert.equal(afterDecision.game.viewerHeldCard, null);

        const activeUserId = afterDecision.game.players[afterDecision.game.currentPlayerIndex].userId;
        const activeSocket = activeUserId === currentUserId
          ? reconnected
          : activeUserId === one.user.userId
            ? socketOne
            : socketTwo;
        const takeDiscard = await emitAck(activeSocket, 'game:intent', {
          code,
          actionId: 'take-discard-source-lock',
          type: 'takeDiscard',
          payload: {},
        });
        assert.equal(takeDiscard.ok, true);

        const afterTakeDiscard = await emitAck(activeSocket, 'room:join', { code });
        assert.equal(afterTakeDiscard.game.viewerHeldSource, 'discard');
        assert.equal(afterTakeDiscard.game.viewerHeldMustReplace, false);

        const rejectDiscardingTakenCard = await emitAck(activeSocket, 'game:intent', {
          code,
          actionId: 'reject-discard-source-card',
          type: 'discard',
          payload: {},
        });
        assert.equal(rejectDiscardingTakenCard.error, 'Cards taken from the discard pile must be played to your grid.');

        const activePlayer = afterTakeDiscard.game.players[afterTakeDiscard.game.currentPlayerIndex];
        const hidden = activePlayer.grid.flatMap((row, r) => row.map((card, c) => ({ card, r, c }))).find(cell => cell.card && !cell.card.faceUp);
        assert.ok(hidden);

        const revealDiscardTarget = await emitAck(activeSocket, 'game:intent', {
          code,
          actionId: 'reveal-discard-source-card',
          type: 'reveal',
          payload: { r: hidden.r, c: hidden.c },
        });
        assert.equal(revealDiscardTarget.ok, true);

        const revealedDiscardState = await emitAck(activeSocket, 'room:join', { code });
        assert.equal(revealedDiscardState.game.pendingDecision.r, hidden.r);
        assert.equal(revealedDiscardState.game.pendingDecision.c, hidden.c);
        assert.equal(revealedDiscardState.game.viewerHeldSource, 'discard');

        const keepRevealedAfterDiscardTake = await emitAck(activeSocket, 'game:intent', {
          code,
          actionId: 'keep-revealed-after-discard-take',
          type: 'discard',
          payload: {},
        });
        assert.equal(keepRevealedAfterDiscardTake.ok, true);

        const afterDiscardDecision = await emitAck(activeSocket, 'room:join', { code });
        const switchUserId = afterDiscardDecision.game.players[afterDiscardDecision.game.currentPlayerIndex].userId;
        const switchSocket = switchUserId === currentUserId
          ? reconnected
          : switchUserId === one.user.userId
            ? socketOne
            : socketTwo;
        const takeForSwitch = await emitAck(switchSocket, 'game:intent', {
          code,
          actionId: 'take-discard-before-switch',
          type: 'takeDiscard',
          payload: {},
        });
        assert.equal(takeForSwitch.ok, true);
        assert.ok(takeForSwitch.drawn);

        const switchToDeck = await emitAck(switchSocket, 'game:intent', {
          code,
          actionId: 'switch-discard-to-deck',
          type: 'switchDiscardToDraw',
          payload: {},
        });
        assert.equal(switchToDeck.ok, true);
        assert.ok(switchToDeck.drawn);

        const afterSwitch = await emitAck(switchSocket, 'room:join', { code });
        assert.equal(afterSwitch.game.viewerHeldSource, 'draw');
        assert.equal(afterSwitch.game.topDiscard.id, takeForSwitch.drawn.id);
        assert.notEqual(afterSwitch.game.viewerHeldCard.id, takeForSwitch.drawn.id);
        const switchObserver = await emitAck(switchSocket === reconnected ? otherSocket : reconnected, 'room:join', { code });
        assert.deepEqual(switchObserver.game.tableHeld, afterSwitch.game.tableHeld);
        assert.equal(switchObserver.game.viewerHeldCard, null);
        assert.equal(afterSwitch.game.tableHeld.source, 'draw');
        assert.equal(afterSwitch.game.tableHeld.card.id, switchToDeck.drawn.id);
      } finally {
        reconnected.disconnect();
      }
    } finally {
      socketOne.disconnect();
      socketTwo.disconnect();
    }
  });
});

test('active playing matches force rejoin and block new tables', async () => {
  await withServer(async (baseUrl) => {
    const one = await signup(baseUrl, `ActiveOne${Date.now()}`);
    const two = await signup(baseUrl, `ActiveTwo${Date.now()}`);
    const three = await signup(baseUrl, `ActiveThree${Date.now()}`);

    const created = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    const code = created.room.code;
    await json(await fetch(`${baseUrl}/rooms/${code}/join`, { method: 'POST', headers: authHeaders(two.token) }));

    const socketOne = io(baseUrl, { transports: ['websocket'], auth: { token: one.token }, forceNew: true });
    const socketTwo = io(baseUrl, { transports: ['websocket'], auth: { token: two.token }, forceNew: true });
    await Promise.all([once(socketOne, 'connect'), once(socketTwo, 'connect')]);

    try {
      assert.equal((await emitAck(socketOne, 'room:join', { code })).room.code, code);
      assert.equal((await emitAck(socketTwo, 'room:join', { code })).room.code, code);
      assert.deepEqual(await emitAck(socketOne, 'room:start', { code }), { ok: true });

      const active = await json(await fetch(`${baseUrl}/rooms/active`, { headers: authHeaders(one.token) }));
      assert.equal(active.active, true);
      assert.equal(active.mustRejoin, true);
      assert.equal(active.room.code, code);
      assert.equal(active.game.players.length, 2);

      const leave = await emitAck(socketOne, 'room:leave', { code });
      assert.equal(leave.error, 'Finish your active match before leaving the table.');
      assert.equal(leave.activeRoom.code, code);

      socketOne.disconnect();
      const activeAfterDisconnect = await json(await fetch(`${baseUrl}/rooms/active`, { headers: authHeaders(one.token) }));
      assert.equal(activeAfterDisconnect.active, true);
      assert.equal(activeAfterDisconnect.room.players.some(player => player.userId === one.user.userId), true);

      const otherRoom = await json(await fetch(`${baseUrl}/rooms`, {
        method: 'POST',
        headers: authHeaders(three.token),
        body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
      }));

      const conflictRequests = [
        fetch(`${baseUrl}/rooms`, {
          method: 'POST',
          headers: authHeaders(one.token),
          body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
        }),
        fetch(`${baseUrl}/rooms/${otherRoom.room.code}/join`, { method: 'POST', headers: authHeaders(one.token) }),
        fetch(`${baseUrl}/rooms/quick-play`, {
          method: 'POST',
          headers: authHeaders(one.token),
          body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
        }),
        fetch(`${baseUrl}/rooms/wager-play`, {
          method: 'POST',
          headers: authHeaders(one.token),
          body: JSON.stringify({ maxPlayers: 2, rounds: 5, buyIn: 50 }),
        }),
        fetch(`${baseUrl}/ranked/queue`, {
          method: 'POST',
          headers: authHeaders(one.token),
          body: JSON.stringify({ maxPlayers: 2, rounds: 9 }),
        }),
      ];

      for (const request of conflictRequests) {
        const res = await request;
        const body = await res.json();
        assert.equal(res.status, 409);
        assert.equal(body.activeRoom.code, code);
      }

      await json(await fetch(`${baseUrl}/friends/requests`, {
        method: 'POST',
        headers: authHeaders(three.token),
        body: JSON.stringify({ userId: one.user.userId }),
      }));
      const oneSocial = await json(await fetch(`${baseUrl}/social/me`, { headers: authHeaders(one.token) }));
      const requestId = oneSocial.social.incomingRequests[0].id;
      await json(await fetch(`${baseUrl}/friends/requests/${requestId}/accept`, {
        method: 'POST',
        headers: authHeaders(one.token),
      }));
      const invite = await json(await fetch(`${baseUrl}/rooms/${otherRoom.room.code}/invites`, {
        method: 'POST',
        headers: authHeaders(three.token),
        body: JSON.stringify({ userId: one.user.userId }),
      }));
      const acceptInvite = await fetch(`${baseUrl}/rooms/invites/${invite.invite.id}/accept`, {
        method: 'POST',
        headers: authHeaders(one.token),
      });
      const acceptInviteBody = await acceptInvite.json();
      assert.equal(acceptInvite.status, 409);
      assert.equal(acceptInviteBody.activeRoom.code, code);
    } finally {
      socketOne.disconnect();
      socketTwo.disconnect();
    }
  });
});

test('confirmed online forfeits leave the UI, permanently hand the seat to autoplay, and remain distinct from reconnects', async () => {
  await withServer(async (baseUrl) => {
    const one = await signup(baseUrl, `ForfeitOne${Date.now()}`);
    const two = await signup(baseUrl, `ForfeitTwo${Date.now()}`);
    const created = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    const code = created.room.code;
    await json(await fetch(`${baseUrl}/rooms/${code}/join`, { method: 'POST', headers: authHeaders(two.token) }));

    const socketOne = io(baseUrl, { transports: ['websocket'], auth: { token: one.token }, forceNew: true });
    const socketTwo = io(baseUrl, { transports: ['websocket'], auth: { token: two.token }, forceNew: true });
    await Promise.all([once(socketOne, 'connect'), once(socketTwo, 'connect')]);
    try {
      await emitAck(socketOne, 'room:join', { code });
      await emitAck(socketTwo, 'room:join', { code });
      assert.deepEqual(await emitAck(socketOne, 'room:start', { code }), { ok: true });

      const forfeited = await emitAck(socketOne, 'game:forfeit', { code });
      assert.equal(forfeited.ok, true);
      assert.equal(forfeited.matchType, 'casual');
      assert.equal(forfeited.pendingUntilMatchEnds, true);

      const active = await json(await fetch(`${baseUrl}/rooms/active`, { headers: authHeaders(one.token) }));
      assert.equal(active.active, false);
      assert.equal(active.mustRejoin, false);

      const opponentView = await emitAck(socketTwo, 'room:join', { code });
      const forfeitedSeat = opponentView.room.players.find(player => player.userId === one.user.userId);
      assert.equal(forfeitedSeat.forfeited, true);
      assert.equal(forfeitedSeat.autoplayActive, true);
      assert.equal(forfeitedSeat.connected, false);

      const rejoin = await emitAck(socketOne, 'room:join', { code });
      assert.equal(rejoin.error, 'You forfeited this match and cannot rejoin it.');
      const reclaim = await emitAck(socketOne, 'game:take-control', { code });
      assert.equal(reclaim.error, 'A forfeited seat remains under permanent autoplay.');

      const newRoom = await fetch(`${baseUrl}/rooms`, {
        method: 'POST',
        headers: authHeaders(one.token),
        body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
      });
      const conflict = await newRoom.json();
      assert.equal(newRoom.status, 409);
      assert.equal(conflict.pendingForfeit, true);
    } finally {
      socketOne.disconnect();
      socketTwo.disconnect();
    }
  });
});

test('both AFK seats can reclaim after foreground return and reconnect, cancelling queued AI moves', async () => {
  await withSeededServer({ afkConfig: { takeoverMisses: 1, sourceCueMs: 1500, commitMs: 5000 } }, async baseUrl => {
    const one = await signup(baseUrl, 'AfkHost');
    const two = await signup(baseUrl, 'AfkGuest');
    const outsider = await signup(baseUrl, 'AfkOther');
    const { room } = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST', headers: authHeaders(one.token), body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    const code = room.code;
    await json(await fetch(`${baseUrl}/rooms/${code}/join`, { method: 'POST', headers: authHeaders(two.token) }));
    const connectPlayer = player => io(baseUrl, { transports: ['websocket'], auth: { token: player.token }, forceNew: true });
    const host = connectPlayer(one);
    let guest = connectPlayer(two);
    const other = connectPlayer(outsider);
    try {
      await Promise.all([once(host, 'connect'), once(guest, 'connect'), once(other, 'connect')]);
      await emitAck(host, 'room:join', { code });
      await emitAck(guest, 'room:join', { code });
      assert.equal((await emitAck(host, 'room:start', { code })).ok, true);
      await emitAck(host, 'presence:state', { code, foreground: false });
      await emitAck(guest, 'presence:state', { code, foreground: false });
      // Let the real initial-peek deadline expire for both players, not a forged AFK flag.
      const [hostAuto, guestAuto] = await Promise.all([
        waitForSocketEvent(host, 'game:state', game => game.phase === 'turn' && game.viewerAutoplay?.active, 35_000),
        waitForSocketEvent(guest, 'game:state', game => game.phase === 'turn' && game.viewerAutoplay?.active, 35_000),
      ]);
      assert.equal((await emitAck(other, 'game:take-control', { code })).error, 'You are not seated in this game.');

      guest.disconnect();
      guest = connectPlayer(two);
      await once(guest, 'connect');
      const returned = await emitAck(guest, 'room:join', { code });
      assert.equal(returned.game.viewerAutoplay.active, true);
      await emitAck(guest, 'presence:state', { code, foreground: true });
      await emitAck(host, 'presence:state', { code, foreground: true });
      // The starting seat is randomized; exercise both roles without assuming host goes first.
      const activeUserId = hostAuto.players[hostAuto.currentPlayerIndex].userId;
      const hostIsActive = activeUserId === one.user.userId;
      const activeSocket = hostIsActive ? host : guest;
      const waitingSocket = hostIsActive ? guest : host;
      const activeAuto = hostIsActive ? hostAuto : guestAuto;
      const waitingAuto = hostIsActive ? guestAuto : hostAuto;
      const cueArrives = waitForSocketEvent(activeSocket, 'game:autoplay:cue', cue => cue.userId === activeUserId, 4000);
      const waitingReclaimed = await emitAck(waitingSocket, 'game:take-control', { code });
      assert.equal(waitingReclaimed.ok, true);
      assert.equal(waitingReclaimed.game.viewerAutoplay.active, false);
      assert.equal(waitingReclaimed.game.viewerAutoplay.automatedWindows, waitingAuto.viewerAutoplay.automatedWindows);

      // Let the scheduled cue arrive, then cancel that already queued move.
      await cueArrives;
      const reclaimed = await emitAck(activeSocket, 'game:take-control', { code });
      assert.equal(reclaimed.game.viewerAutoplay.active, false);
      assert.ok(reclaimed.game.turnEndsAt > Date.now() + 40_000);
      assert.equal((await emitAck(activeSocket, 'game:take-control', { code })).ok, true, 'reclaim is idempotent');
      const drawn = await emitAck(activeSocket, 'game:intent', { code, actionId: 'afk-manual-draw', type: 'draw', payload: {} });
      assert.equal(drawn.ok, true);
      await new Promise(resolve => setTimeout(resolve, 5500));
      const stable = await emitAck(activeSocket, 'room:join', { code });
      assert.equal(stable.game.viewerAutoplay.active, false);
      assert.equal(stable.game.viewerAutoplay.automatedWindows, activeAuto.viewerAutoplay.automatedWindows);
      assert.equal(stable.game.viewerHeldCard.id, drawn.drawn.id, 'cancelled AI must not overwrite the manual draw');
      assert.equal(stable.game.currentPlayerIndex, reclaimed.game.currentPlayerIndex);
      const target = stable.game.players[stable.game.currentPlayerIndex].grid.flatMap((row, r) => row.map((card, c) => ({ card, r, c }))).find(cell => cell.card?.faceUp);
      assert.equal((await emitAck(activeSocket, 'game:intent', { code, actionId: 'afk-manual-replace', type: 'replace', payload: { r: target.r, c: target.c } })).ok, true);
      assert.equal((await emitAck(waitingSocket, 'game:intent', { code, actionId: 'afk-second-draw', type: 'draw', payload: {} })).ok, true);
    } finally {
      host.disconnect();
      guest.disconnect();
      other.disconnect();
    }
  });
});

test('loads durable profile stats and completed results', async () => {
  const token = 'seed-token';
  const userId = 'seed-user';
  await withSeededServer({
    users: [{
      userId,
      displayName: 'Seed',
      passwordHash: 'unused',
      salt: 'unused',
      stats: { gamesPlayed: 3, wins: 2 },
    }],
    sessions: [{ token, userId, expiresAt: Date.now() + 60_000 }],
    results: [{
      resultId: 'result-one',
      completedAt: Date.now(),
      roomCode: 'ABCD',
      round: 5,
      totalRounds: 5,
      players: [{ userId, displayName: 'Seed', total: 12, won: true }],
    }],
  }, async (baseUrl) => {
    const profile = await json(await fetch(`${baseUrl}/auth/me`, { headers: authHeaders(token) }));
    assert.deepEqual(profile.user.stats, { gamesPlayed: 3, wins: 2 });
    assert.equal(profile.user.statistics.gamesPlayed, 3);
    assert.equal(profile.user.progression.level, 1);
    assert.equal(Object.hasOwn(profile.user.competitive, 'mmr'), false);
    assert.equal(Object.hasOwn(profile.user.competitive, 'calibrationMatchesPlayed'), false);
    assert.equal(profile.user.competitive.placementComplete, false);
    assert.equal(profile.user.competitive.league.name, 'Unranked');
    assert.ok(profile.user.achievements.some(item => item.id === 'first_match'));

    const completed = await json(await fetch(`${baseUrl}/results/me`, { headers: authHeaders(token) }));
    assert.equal(completed.results.length, 1);
    assert.equal(completed.results[0].resultId, 'result-one');
  });
});

test('Club Standings expose per-member Ranked victories and retire LP leaderboards', async () => {
  const completedAt = Date.now() - 1000;
  const clubId = 'leader-club';
  const users = [
    { userId: 'leader-one', displayName: 'Leader One', passwordHash: 'unused', salt: 'unused', clubId, stats: { gamesPlayed: 1, wins: 1 } },
    { userId: 'leader-two', displayName: 'Leader Two', passwordHash: 'unused', salt: 'unused', clubId, stats: { gamesPlayed: 1, wins: 0 } },
  ];
  await withSeededServer({
    users,
    sessions: [{ token: 'leader-token', userId: 'leader-two', expiresAt: Date.now() + 60_000 }],
    clubs: [{
      clubId,
      name: 'Leaderboard Club',
      tag: 'LEAD',
      createdAt: completedAt - 1000,
      progression: { totalXp: 0 },
      members: [
        { userId: 'leader-one', role: 'owner', joinedAt: completedAt - 1000 },
        { userId: 'leader-two', role: 'member', joinedAt: completedAt - 1000 },
      ],
    }],
    results: [{
      resultId: 'leader-result',
      completedAt,
      roomCode: 'LEAD',
      matchType: 'ranked',
      mode: 'online',
      round: 9,
      totalRounds: 9,
      players: [
        { userId: 'leader-one', displayName: 'Leader One', total: 10, won: true, clubIdAtMatchStart: clubId },
        { userId: 'leader-two', displayName: 'Leader Two', total: 50, won: false, clubIdAtMatchStart: clubId },
      ],
    }],
  }, async (baseUrl) => {
    const standings = await json(await fetch(`${baseUrl}/clubs/standings?period=weekly`, { headers: authHeaders('leader-token') }));
    assert.equal(standings.entries[0].clubId, clubId);
    assert.equal(standings.entries[0].victories, 1);
    assert.equal(standings.entries[0].rankedResults, 2);
    assert.equal(standings.entries[0].losses, 1);
    assert.equal(standings.viewer.clubId, clubId);
    assert.equal(standings.criteria.key, 'ranked_victories');
    assert.equal(Object.hasOwn(standings.entries[0], 'score'), false);

    const invalid = await fetch(`${baseUrl}/clubs/standings?period=unknown`, { headers: authHeaders('leader-token') });
    assert.equal(invalid.status, 400);

    const legacy = await fetch(`${baseUrl}/leaderboards?scope=clubs&period=weekly`, { headers: authHeaders('leader-token') });
    assert.equal(legacy.status, 410);
  });
});

test('records local match history without trusting client-authored progression', async () => {
  await withServer(async (baseUrl) => {
    const account = await signup(baseUrl, `Local${Date.now()}`);
    const recorded = await json(await fetch(`${baseUrl}/results/local`, {
      method: 'POST',
      headers: authHeaders(account.token),
      body: JSON.stringify({
        clientResultId: `local-history-${Date.now()}`,
        mode: 'solo',
        totalRounds: 5,
        roundScores: [8, 12, 6, 10, 4],
        columnClears: 1,
        players: [
          { displayName: 'Player 1', total: 40 },
          { displayName: 'Player 2', total: 55 },
        ],
      }),
    }));

    assert.equal(recorded.result.mode, 'solo');
    assert.equal(recorded.result.players[0].won, true);
    assert.equal(recorded.progression.xpGained, 0);
    assert.equal(recorded.progression.coinsGained, 0);
    assert.equal(recorded.progression.unverifiedLocal, true);
    assert.equal(recorded.user.statistics.gamesPlayed, 0);
    assert.equal(recorded.user.statistics.soloGames, 0);
    assert.equal(recorded.user.statistics.columnClears, 0);

    const completed = await json(await fetch(`${baseUrl}/results/me`, { headers: authHeaders(account.token) }));
    assert.equal(completed.results.length, 1);
    assert.equal(completed.results[0].players[0].progression.xpGained, recorded.progression.xpGained);
  });
});

test('pass and play sync saves scores but not custom guest names', async () => {
  await withServer(async (baseUrl) => {
    const account = await signup(baseUrl, `Table${Date.now()}`);
    const headers = authHeaders(account.token);
    const posted = await json(await fetch(`${baseUrl}/results/local`, {
      method: 'POST', headers,
      body: JSON.stringify({
        clientResultId: `local-privacy-${Date.now()}`, mode: 'passplay',
        players: [{ total: 30 }, { displayName: 'PrivateGuest', total: 20 }],
      }),
    }));
    assert.equal(posted.result.players[1].displayName, 'Player 2');
    const saved = await json(await fetch(`${baseUrl}/results/me`, { headers }));
    assert.equal(saved.results[0].players[1].won, true);
    assert.equal(saved.results[0].players[1].total, 20);
    assert.doesNotMatch(JSON.stringify(saved), /PrivateGuest/);
  });
});

test('retries an offline local result without duplicating rewards or history', async () => {
  await withServer(async (baseUrl) => {
    const account = await signup(baseUrl, `Offline${Date.now()}`);
    const payload = {
      clientResultId: `local-test-${Date.now()}`,
      completedAt: Date.now() - 5000,
      mode: 'solo',
      totalRounds: 5,
      roundScores: [5, 7, 9, 4, 6],
      columnClears: 2,
      players: [
        { displayName: 'Player 1', total: 31 },
        { displayName: 'Player 2', total: 52 },
      ],
    };

    const first = await json(await fetch(`${baseUrl}/results/local`, {
      method: 'POST',
      headers: authHeaders(account.token),
      body: JSON.stringify(payload),
    }));
    const retried = await json(await fetch(`${baseUrl}/results/local`, {
      method: 'POST',
      headers: authHeaders(account.token),
      body: JSON.stringify(payload),
    }));

    assert.equal(retried.duplicate, true);
    assert.equal(retried.result.resultId, first.result.resultId);
    assert.equal(retried.user.statistics.gamesPlayed, 0);
    assert.equal(retried.user.currency.coins, first.user.currency.coins);
    assert.equal(retried.user.progression.totalXp, first.user.progression.totalXp);

    const completed = await json(await fetch(`${baseUrl}/results/me`, { headers: authHeaders(account.token) }));
    assert.equal(completed.results.length, 1);
    assert.equal(completed.results[0].clientResultId, payload.clientResultId);
  });
});

test('daily table bonus endpoint lets broke players rebuild on a rolling 24-hour clock', async () => {
  await withServer(async (baseUrl) => {
    const account = await signup(baseUrl, `Bonus${Date.now()}`);
    const claimed = await json(await fetch(`${baseUrl}/economy/daily-bonus/claim`, {
      method: 'POST',
      headers: authHeaders(account.token),
    }));
    assert.equal(claimed.reward, 150);
    assert.equal(claimed.user.currency.coins, 150);
    assert.equal(claimed.economy.dailyBonus.canClaim, false);
    assert.equal(
      claimed.economy.dailyBonus.nextAvailableAt - claimed.economy.dailyBonus.lastClaimedAt,
      DAY_MS
    );

    const duplicate = await fetch(`${baseUrl}/economy/daily-bonus/claim`, {
      method: 'POST',
      headers: authHeaders(account.token),
    });
    assert.equal(duplicate.status, 400);
  });
});

test('admin progression grants unlock cosmetic purchasing and equipping', async () => {
  await withServer(async (baseUrl) => {
    const account = await signup(baseUrl, `Shop${Date.now()}`);
    const admin = await adminLogin(baseUrl);

    const catalog = await json(await fetch(`${baseUrl}/cosmetics/catalog`, { headers: authHeaders(account.token) }));
    const lockedCardBack = catalog.cosmetics.find(item => item.id === 'gold-trim-card-back');
    assert.equal(lockedCardBack?.owned, false);
    assert.equal(lockedCardBack?.eligible, false);
    assert.equal(lockedCardBack?.lockedReason, 'Reach Level 4.');

    const lockedPurchase = await fetch(`${baseUrl}/cosmetics/purchase`, {
      method: 'POST',
      headers: authHeaders(account.token),
      body: JSON.stringify({ cosmeticId: 'gold-trim-card-back' }),
    });
    assert.equal(lockedPurchase.status, 400);
    assert.deepEqual(await lockedPurchase.json(), { error: 'Reach Level 4.' });

    await adminSetLevel(baseUrl, admin, account.user.userId, 4);
    await adminAdjustCoins(baseUrl, admin, account.user.userId, 5000);

    const unlockedCatalog = await json(await fetch(`${baseUrl}/cosmetics/catalog`, { headers: authHeaders(account.token) }));
    const unlockedCardBack = unlockedCatalog.cosmetics.find(item => item.id === 'gold-trim-card-back');
    assert.equal(unlockedCardBack?.eligible, true);
    assert.equal(unlockedCardBack?.requiredLevel, 4);

    const purchased = await json(await fetch(`${baseUrl}/cosmetics/purchase`, {
      method: 'POST',
      headers: authHeaders(account.token),
      body: JSON.stringify({ cosmeticId: 'gold-trim-card-back' }),
    }));
    assert.equal(purchased.cosmetic.owned, true);

    const equipped = await json(await fetch(`${baseUrl}/cosmetics/equip`, {
      method: 'POST',
      headers: authHeaders(account.token),
      body: JSON.stringify({ cosmeticId: 'gold-trim-card-back' }),
    }));
    assert.equal(equipped.user.inventory.equipped.cardBack, 'gold-trim-card-back');
  }, { SEED_ADMIN_ACCOUNT: '1' });
});

test('room chat supports presets, stickers, and blocks filtered custom messages', async () => {
  await withServer(async (baseUrl) => {
    const one = await signup(baseUrl, `ChatOne${Date.now()}`);
    const two = await signup(baseUrl, `ChatTwo${Date.now()}`);
    await json(await fetch(`${baseUrl}/economy/daily-bonus/claim`, { method: 'POST', headers: authHeaders(one.token) }));

    const created = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    const code = created.room.code;
    await json(await fetch(`${baseUrl}/rooms/${code}/join`, { method: 'POST', headers: authHeaders(two.token) }));

    const socketOne = io(baseUrl, { transports: ['websocket'], auth: { token: one.token }, forceNew: true });
    const socketTwo = io(baseUrl, { transports: ['websocket'], auth: { token: two.token }, forceNew: true });
    await Promise.all([once(socketOne, 'connect'), once(socketTwo, 'connect')]);

    try {
      const join = await emitAck(socketOne, 'room:join', { code });
      assert.deepEqual(join.chat, []);
      assert.equal((await emitAck(socketTwo, 'room:join', { code })).room.code, code);

      const blocked = await emitAck(socketOne, 'chat:send', { code, type: 'text', text: 'f u c k this' });
      assert.equal(blocked.error, 'Message blocked by chat filter.');

      const unknownGift = await emitAck(socketOne, 'chat:send', { code, type: 'gift', text: 'gift-missing', targetUserId: two.user.userId });
      assert.equal(unknownGift.error, 'Unknown gift.');
      const missingGiftTarget = await emitAck(socketOne, 'chat:send', { code, type: 'gift', text: 'gift-good-luck', targetUserId: 'missing-user' });
      assert.equal(missingGiftTarget.error, 'Gift target not found.');

      const received = once(socketTwo, 'chat:message');
      const sent = await emitAck(socketOne, 'chat:send', { code, type: 'preset', text: 'Nice play!' });
      assert.equal(sent.ok, true);
      assert.equal(sent.message.text, 'Nice play!');
      assert.equal(sent.message.type, 'preset');
      assert.equal(sent.message.displayName, one.user.displayName);
      assert.deepEqual((await received)[0], sent.message);

      const stickerReceived = once(socketOne, 'chat:message');
      const sticker = await emitAck(socketTwo, 'chat:send', { code, type: 'sticker', text: '\u{1F3CC}\uFE0F Nice shot' });
      assert.equal(sticker.ok, true);
      assert.equal(sticker.message.text, '\u{1F3CC}\uFE0F Nice shot');
      assert.equal(sticker.message.type, 'sticker');
      assert.deepEqual((await stickerReceived)[0], sticker.message);

      await new Promise(resolve => setTimeout(resolve, 850));
      const beforeGiftProfile = await json(await fetch(`${baseUrl}/profile/me`, { headers: authHeaders(one.token) }));
      const giftReceived = once(socketTwo, 'chat:message');
      const gift = await emitAck(socketOne, 'chat:send', { code, type: 'gift', text: 'gift-good-luck', targetUserId: two.user.userId });
      assert.equal(gift.ok, true);
      assert.equal(gift.message.type, 'gift');
      assert.equal(gift.message.text, 'Good Luck');
      assert.equal(gift.message.giftId, 'gift-good-luck');
      assert.equal(gift.message.giftIcon, '\u{1F340}');
      assert.equal(gift.message.giftPrice, 5);
      assert.equal(gift.message.targetUserId, two.user.userId);
      assert.equal(gift.message.targetDisplayName, two.user.displayName);
      assert.deepEqual((await giftReceived)[0], gift.message);
      const afterGiftProfile = await json(await fetch(`${baseUrl}/profile/me`, { headers: authHeaders(one.token) }));
      assert.equal(afterGiftProfile.user.currency.coins, beforeGiftProfile.user.currency.coins - 5);

      const rejoin = await emitAck(socketTwo, 'room:join', { code });
      assert.equal(rejoin.chat.length, 3);
      assert.equal(rejoin.chat[0].text, 'Nice play!');
      assert.equal(rejoin.chat[1].type, 'sticker');
      assert.equal(rejoin.chat[2].type, 'gift');
    } finally {
      socketOne.disconnect();
      socketTwo.disconnect();
    }
  });
});

test('private responses forbid HTTP caching and both search routes require authentication', async () => {
  await withServer(async baseUrl => {
    const probe = await fetch(baseUrl + '/health', { method: 'HEAD' });
    assert.equal(probe.status, 200);
    assert.match(probe.headers.get('content-type'), /^application\/json\b/i);
    assert.equal(await probe.text(), '');
    const { token } = await signup(baseUrl, 'Privacy');
    for (const route of ['/auth/me', '/app/availability', '/players/search', '/clubs/search']) {
      const response = await fetch(baseUrl + route, { headers: authHeaders(token) });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('cache-control'), /no-store/);
    }
    for (const route of ['/players/search', '/clubs/search']) {
      const invalid = { method: 'POST', headers: authHeaders(token), body: JSON.stringify({ q: ['bad'] }) };
      assert.equal((await fetch(baseUrl + route, { method: 'POST' })).status, 401);
      assert.equal((await fetch(baseUrl + route, invalid)).status, 400);
      const result = await fetch(baseUrl + route + '?q=ignored', { ...invalid, body: JSON.stringify({ q: '' }) });
      assert.equal(result.status, 200);
      assert.match(result.headers.get('cache-control'), /no-store/);
    }
  });
});

test('friends, public profiles, and room invites work end to end', async () => {
  await withServer(async (baseUrl) => {
    const one = await signup(baseUrl, `SocialOne${Date.now()}`);
    const two = await signup(baseUrl, `SocialTwo${Date.now()}`);

    const search = await json(await fetch(`${baseUrl}/players/search?q=${encodeURIComponent(two.user.displayName.slice(0, 8))}`, {
      headers: authHeaders(one.token),
    }));
    assert.equal(search.players.some(player => player.userId === two.user.userId), true);
    const bodySearch = await json(await fetch(`${baseUrl}/players/search?q=ignored`, {
      method: 'POST', headers: authHeaders(one.token),
      body: JSON.stringify({ q: '  ' + two.user.displayName.slice(0, 8).toUpperCase() + '  ' }),
    }));
    assert.deepEqual(bodySearch, search);
    assert.equal(search.players.find(player => player.userId === two.user.userId).cosmetics.tableTheme, undefined);

    const requested = await json(await fetch(`${baseUrl}/friends/requests`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ userId: two.user.userId }),
    }));
    assert.equal(requested.social.outgoingRequests.length, 1);

    const twoSocial = await json(await fetch(`${baseUrl}/social/me`, { headers: authHeaders(two.token) }));
    assert.equal(twoSocial.social.incomingRequests.length, 1);
    assert.equal(twoSocial.social.incomingRequests[0].player.userId, one.user.userId);

    const accepted = await json(await fetch(`${baseUrl}/friends/requests/${twoSocial.social.incomingRequests[0].id}/accept`, {
      method: 'POST',
      headers: authHeaders(two.token),
    }));
    assert.equal(accepted.social.friends.some(player => player.userId === one.user.userId), true);

    const viewed = await json(await fetch(`${baseUrl}/profiles/${two.user.userId}`, { headers: authHeaders(one.token) }));
    assert.equal(viewed.profile.displayName, two.user.displayName);
    assert.equal(viewed.profile.relationship, 'friend');
    assert.equal(typeof viewed.profile.statistics.gamesPlayed, 'number');
    assert.equal(viewed.profile.cosmetics.tableTheme, undefined);

    const ownProfile = await json(await fetch(`${baseUrl}/profiles/${one.user.userId}`, { headers: authHeaders(one.token) }));
    assert.equal(ownProfile.profile.cosmetics.tableTheme, undefined);
    const personalProfile = await json(await fetch(`${baseUrl}/profile/me`, { headers: authHeaders(one.token) }));
    assert.equal(personalProfile.user.inventory.equipped.tableTheme, 'classic-table-theme');

    const created = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5, isPublic: false }),
    }));
    assert.equal(created.room.players[0].cosmetics.tableTheme, undefined);
    const directPrivateJoin = await fetch(`${baseUrl}/rooms/${created.room.code}/join`, {
      method: 'POST',
      headers: authHeaders(two.token),
    });
    assert.equal(directPrivateJoin.status, 403);
    const invited = await json(await fetch(`${baseUrl}/rooms/${created.room.code}/invites`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ userId: two.user.userId }),
    }));
    assert.equal(invited.invite.roomCode, created.room.code);

    const inviteInbox = await json(await fetch(`${baseUrl}/social/me`, { headers: authHeaders(two.token) }));
    assert.equal(inviteInbox.social.roomInvites.length, 1);

    const joined = await json(await fetch(`${baseUrl}/rooms/invites/${inviteInbox.social.roomInvites[0].id}/accept`, {
      method: 'POST',
      headers: authHeaders(two.token),
    }));
    assert.equal(joined.room.players.length, 2);
    assert.equal(joined.room.players.some(player => player.userId === two.user.userId), true);
  });
});

test('social summary derives recently played users from completed matches', async () => {
  const completedAt = Date.now() - 5000;
  await withSeededServer({
    users: [
      { userId: 'recent-one', displayName: 'Recent One', salt: 'unused', passwordHash: 'unused', stats: { gamesPlayed: 1, wins: 1 } },
      { userId: 'recent-two', displayName: 'Recent Two', salt: 'unused', passwordHash: 'unused', stats: { gamesPlayed: 1, wins: 0 } },
    ],
    sessions: [{ token: 'recent-token', userId: 'recent-one', expiresAt: Date.now() + 60_000 }],
    results: [{
      resultId: 'recent-result',
      completedAt,
      roomCode: 'ABCD',
      matchType: 'casual',
      mode: 'online',
      round: 5,
      totalRounds: 5,
      players: [
        { userId: 'recent-one', displayName: 'Recent One', total: 11, won: true },
        { userId: 'recent-two', displayName: 'Recent Two', total: 22, won: false },
      ],
    }],
  }, async (baseUrl) => {
    const social = await json(await fetch(`${baseUrl}/social/me`, { headers: authHeaders('recent-token') }));
    assert.equal(social.social.recentPlayers.length, 1);
    assert.equal(social.social.recentPlayers[0].userId, 'recent-two');
    assert.equal(social.social.recentPlayers[0].recent.yourTotal, 11);
    assert.equal(social.social.recentPlayers[0].recent.opponentTotal, 22);

    const profile = await json(await fetch(`${baseUrl}/profiles/recent-two`, { headers: authHeaders('recent-token') }));
    assert.equal(profile.profile.recentMatches.length, 1);
    assert.equal(profile.profile.recentMatches[0].resultId, 'recent-result');
  });
});

test('quick play joins compatible rooms and starts a full-room countdown', async () => {
  await withServer(async (baseUrl) => {
    const one = await signup(baseUrl, `QuickOne${Date.now()}`);
    const two = await signup(baseUrl, `QuickTwo${Date.now()}`);
    const createdRoom = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    assert.equal(createdRoom.room.isPublic, true);

    const first = await json(await fetch(`${baseUrl}/rooms/quick-play`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    assert.equal(first.room.players.length, 1);
    assert.equal(first.room.countdownEndsAt, null);
    assert.equal(first.room.isPublic, true);

    const openBeforeJoin = await json(await fetch(`${baseUrl}/rooms/open?matchType=casual&maxPlayers=2&rounds=5`, {
      headers: authHeaders(two.token),
    }));
    assert.equal(openBeforeJoin.rooms.some(room => room.code === first.room.code), true);
    assert.equal(openBeforeJoin.rooms.some(room => room.code === createdRoom.room.code), true);

    const second = await json(await fetch(`${baseUrl}/rooms/quick-play`, {
      method: 'POST',
      headers: authHeaders(two.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    assert.equal(second.room.code, first.room.code);
    assert.equal(second.room.players.length, 2);
    assert.equal(typeof second.room.countdownEndsAt, 'number');

    const socketOne = io(baseUrl, { transports: ['websocket'], auth: { token: one.token }, forceNew: true });
    const socketTwo = io(baseUrl, { transports: ['websocket'], auth: { token: two.token }, forceNew: true });
    await Promise.all([once(socketOne, 'connect'), once(socketTwo, 'connect')]);

    try {
      assert.equal((await emitAck(socketOne, 'room:join', { code: first.room.code })).room.code, first.room.code);
      assert.equal((await emitAck(socketTwo, 'room:join', { code: first.room.code })).room.code, first.room.code);

      await new Promise(resolve => setTimeout(resolve, 150));

      const joined = await emitAck(socketOne, 'room:join', { code: first.room.code });
      assert.equal(joined.room.status, 'playing');
      assert.equal(joined.game.phase, 'peek');
      assert.equal(joined.game.totalRounds, 5);
    } finally {
      socketOne.disconnect();
      socketTwo.disconnect();
    }
  }, { ROOM_COUNTDOWN_MS: '50' });
});

test('Live Ops drains waiting lobbies, blocks old clients, and preserves active match rejoin', async () => {
  await withServer(async (baseUrl) => {
    const playingOne = await signup(baseUrl, 'LivePlayOne');
    const playingTwo = await signup(baseUrl, 'LivePlayTwo');
    const waitingHost = await signup(baseUrl, 'LiveWaiter');
    const admin = await adminLogin(baseUrl);

    const playingRoom = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(playingOne.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    await json(await fetch(`${baseUrl}/rooms/${playingRoom.room.code}/join`, {
      method: 'POST',
      headers: authHeaders(playingTwo.token),
      body: '{}',
    }));
    await new Promise(resolve => setTimeout(resolve, 150));

    const activeBeforeMaintenance = await json(await fetch(`${baseUrl}/rooms/active`, {
      headers: authHeaders(playingOne.token),
    }));
    assert.equal(activeBeforeMaintenance.active, true);
    assert.equal(activeBeforeMaintenance.mustRejoin, true);
    assert.equal(activeBeforeMaintenance.room.status, 'playing');

    const waitingRoom = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(waitingHost.token),
      body: JSON.stringify({ maxPlayers: 4, rounds: 9 }),
    }));
    const waitingSocket = io(baseUrl, { transports: ['websocket'], auth: { token: waitingHost.token }, forceNew: true });
    await once(waitingSocket, 'connect');

    try {
      assert.equal((await emitAck(waitingSocket, 'room:join', { code: waitingRoom.room.code })).room.status, 'lobby');
      const cancelledEvent = once(waitingSocket, 'room:cancelled');
      const published = await json(await fetch(`${baseUrl}/admin/api/live-ops/publish`, {
        method: 'POST',
        headers: adminHeaders(admin),
        body: JSON.stringify({
          featureKey: 'casual.create_room',
          entry: {
            state: 'maintenance',
            title: 'Custom tables are under maintenance',
            message: 'Please use Auto-Match while table tools are updated.',
          },
          reason: 'Integration test maintenance window.',
        }),
      }));
      assert.equal(published.liveOps.entries['casual.create_room'].state, 'maintenance');

      const cancellation = (await cancelledEvent)[0];
      assert.equal(cancellation.code, 'FEATURE_UNAVAILABLE');
      assert.equal(cancellation.feature, 'casual.create_room');
      assert.equal(cancellation.state, 'maintenance');

      const blocked = await fetch(`${baseUrl}/rooms`, {
        method: 'POST',
        headers: authHeaders(waitingHost.token),
        body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
      });
      const blockedBody = await blocked.json();
      assert.equal(blocked.status, 503);
      assert.equal(blockedBody.code, 'FEATURE_UNAVAILABLE');
      assert.equal(blockedBody.feature, 'casual.create_room');
      assert.equal(blockedBody.title, 'Custom tables are under maintenance');
      assert.equal(blockedBody.message, 'Please use Auto-Match while table tools are updated.');

      const openRooms = await json(await fetch(`${baseUrl}/rooms/open?matchType=casual`, {
        headers: authHeaders(waitingHost.token),
      }));
      assert.equal(openRooms.rooms.some(room => room.code === waitingRoom.room.code), false);

      const activeAfterMaintenance = await json(await fetch(`${baseUrl}/rooms/active`, {
        headers: authHeaders(playingOne.token),
      }));
      assert.equal(activeAfterMaintenance.active, true);
      assert.equal(activeAfterMaintenance.room.code, playingRoom.room.code);
      assert.equal(activeAfterMaintenance.room.status, 'playing');

      const activeSocket = io(baseUrl, { transports: ['websocket'], auth: { token: playingOne.token }, forceNew: true });
      await once(activeSocket, 'connect');
      try {
        const rejoined = await emitAck(activeSocket, 'room:join', { code: playingRoom.room.code });
        assert.equal(rejoined.room.status, 'playing');
        assert.equal(rejoined.game.phase, 'peek');
      } finally {
        activeSocket.disconnect();
      }

      await json(await fetch(`${baseUrl}/admin/api/live-ops/testers`, {
        method: 'POST',
        headers: adminHeaders(admin),
        body: JSON.stringify({
          testerUserIds: [waitingHost.user.userId],
          reason: 'Allow the internal tester through maintenance.',
        }),
      }));
      const testerPolicy = await json(await fetch(`${baseUrl}/app/availability`, {
        headers: authHeaders(waitingHost.token),
      }));
      assert.equal(testerPolicy.testerPreview, true);
      assert.equal(testerPolicy.features['casual.create_room'].state, 'live');
      assert.equal(testerPolicy.features['casual.create_room'].previewState, 'maintenance');

      const testerRoom = await json(await fetch(`${baseUrl}/rooms`, {
        method: 'POST',
        headers: authHeaders(waitingHost.token),
        body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
      }));
      assert.equal(testerRoom.room.status, 'lobby');

      await json(await fetch(`${baseUrl}/admin/api/live-ops/publish`, {
        method: 'POST',
        headers: adminHeaders(admin),
        body: JSON.stringify({
          featureKey: 'global',
          entry: {
            state: 'maintenance',
            title: 'Nine Below maintenance',
            message: 'Online services will return soon.',
          },
          reason: 'Verify essential global-maintenance routes.',
        }),
      }));

      const profileBlocked = await fetch(`${baseUrl}/profile/me`, {
        headers: authHeaders(playingTwo.token),
      });
      assert.equal(profileBlocked.status, 503);
      assert.equal((await profileBlocked.json()).feature, 'profile');

      const inbox = await fetch(`${baseUrl}/mail`, { headers: authHeaders(playingTwo.token) });
      assert.equal(inbox.status, 200);
      const activeStillAvailable = await json(await fetch(`${baseUrl}/rooms/active`, {
        headers: authHeaders(playingTwo.token),
      }));
      assert.equal(activeStillAvailable.active, true);
      assert.equal(activeStillAvailable.room.code, playingRoom.room.code);
    } finally {
      waitingSocket.disconnect();
    }
  }, { ROOM_COUNTDOWN_MS: '50' });
});

test('release policy blocks obsolete builds while preserving update and recovery routes', async () => {
  await withServer(async (baseUrl) => {
    const player = await signup(baseUrl, 'ReleaseGate');
    const admin = await adminLogin(baseUrl);
    const oldBuildHeaders = {
      ...authHeaders(player.token),
      'X-Golf9-Platform': 'android',
      'X-Golf9-Channel': 'playtest',
      'X-Golf9-Build': '42',
      'X-Golf9-Version': '0.1.0',
    };

    const published = await json(await fetch(`${baseUrl}/admin/api/live-ops/releases/publish`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        platform: 'android',
        channel: 'playtest',
        entry: {
          latestBuild: 43,
          latestVersion: '0.1.0',
          minimumBuild: 43,
          storeUrl: 'https://play.google.com/store/apps/details?id=com.potterwell.ninebelow',
          storeReady: true,
          enforcement: 'after_match',
          requiredTitle: 'Testing update required',
          requiredMessage: 'Install Build 43 to continue online testing.',
        },
        reason: 'Verify mandatory update enforcement in integration tests.',
      }),
    }));
    assert.equal(published.releasePolicy.entries['playtest.android'].minimumBuild, 43);

    const policy = await json(await fetch(`${baseUrl}/app/release-policy`, {
      headers: oldBuildHeaders,
    }));
    assert.equal(policy.status, 'required');
    assert.equal(policy.minimumBuild, 43);

    const blockedProfile = await fetch(`${baseUrl}/profile/me`, {
      headers: oldBuildHeaders,
    });
    const blockedBody = await blockedProfile.json();
    assert.equal(blockedProfile.status, 426);
    assert.equal(blockedBody.code, 'APP_UPDATE_REQUIRED');
    assert.equal(blockedBody.release.minimumBuild, 43);
    assert.equal(blockedBody.release.title, 'Testing update required');

    const inbox = await fetch(`${baseUrl}/mail`, { headers: oldBuildHeaders });
    assert.equal(inbox.status, 200);
    const activeRoom = await fetch(`${baseUrl}/rooms/active`, { headers: oldBuildHeaders });
    assert.equal(activeRoom.status, 200);

    const currentBuildProfile = await fetch(`${baseUrl}/profile/me`, {
      headers: { ...oldBuildHeaders, 'X-Golf9-Build': '43' },
    });
    assert.equal(currentBuildProfile.status, 200);
  });
});

test('opening, draw, mid-turn reveal, and completed turns broadcast immediately to every player', async t => {
  for (const platforms of [['ios', 'android'], ['android', 'android'], ['ios', 'ios'], ['ios', 'android', 'web'], ['ios', 'android', 'web', 'android']]) {
    await t.test(platforms.join(' vs '), async () => withServer(async baseUrl => {
      const players = await Promise.all(platforms.map((_, index) => signup(baseUrl, `SyncPlayer${index}`)));
      const { room } = await json(await fetch(`${baseUrl}/rooms`, {
        method: 'POST', headers: authHeaders(players[0].token),
        body: JSON.stringify({ maxPlayers: players.length, rounds: 5 }),
      }));
      const code = room.code;
      for (const player of players.slice(1)) await json(await fetch(`${baseUrl}/rooms/${code}/join`, { method: 'POST', headers: authHeaders(player.token) }));
      const sockets = players.map((player, index) => io(baseUrl, {
        transports: ['websocket'], forceNew: true, autoConnect: false,
        auth: { token: player.token, platform: platforms[index], build: platforms[index] === 'ios' ? 4 : 60, channel: 'playtest', version: '0.1.0' },
      }));
      let reconnect;
      try {
        await Promise.all(sockets.map(async socket => {
          const connected = once(socket, 'connect');
          socket.connect();
          await connected;
          assert.equal((await emitAck(socket, 'room:join', { code })).room.code, code);
        }));
        const started = Promise.all(sockets.map(socket => waitForSocketEvent(socket, 'game:state', game => game.phase === 'peek')));
        const [startResult, initial] = await Promise.all([emitAck(sockets[0], 'room:start', { code }), started]);
        assert.equal(startResult.ok, true);
        let views = initial;
        let actionNumber = 0;
        async function act(index, type, payload = {}) {
          const revision = views[0].revision;
          // Listen before sending; assert unsolicited broadcasts, not room:join polling.
          const received = Promise.all(sockets.map(socket => waitForSocketEvent(socket, 'game:state', game => game.id === initial[0].id && game.revision > revision)));
          const [ack, snapshots] = await Promise.all([
            emitAck(sockets[index], 'game:intent', { code, actionId: `visibility-${++actionNumber}`, type, payload }), received,
          ]);
          assert.equal(ack.ok, true, ack.error);
          assert.ok(snapshots.every(view => view.revision === snapshots[0].revision));
          assert.ok(snapshots.every(view => JSON.stringify(view.players) === JSON.stringify(snapshots[0].players)), 'every face-up grid is shared');
          assert.ok(snapshots.every(view => JSON.stringify(view.tableHeld) === JSON.stringify(snapshots[0].tableHeld)), 'every viewer receives the same public held card');
          views = snapshots;
          return ack;
        }
        for (const index of players.keys()) {
          for (const c of [0, 1]) {
            await act(index, 'peek', { r: 0, c });
            const ownerCard = views[index].players[index].grid[0][c];
            assert.equal(ownerCard.faceUp, true);
            for (const view of views) {
              assert.deepEqual(view.players[index].grid[0][c], ownerCard, 'every opponent sees the flip immediately');
              assert.equal(view.players[index].grid[0][2].faceUp, false);
            }
          }
        }
        assert.equal(views[0].phase, 'turn');
        assert.deepEqual(views[0].players, views[1].players);
        const actor = views[0].currentPlayerIndex;
        const observer = (actor + 1) % players.length;
        const draw = await act(actor, 'draw');
        assert.deepEqual(views[actor].viewerHeldCard, draw.drawn);
        assert.equal(views[observer].viewerHeldCard, null);
        assert.deepEqual(views[observer].tableHeld, { playerIndex: actor, card: draw.drawn, source: 'draw' });
        assert.equal(views[observer].currentPlayerIndex, actor);
        const denied = await emitAck(sockets[observer], 'game:intent', { code, actionId: 'observer-cannot-play-public-card', type: 'replace', payload: { r: 0, c: 0 } });
        assert.ok(denied.error, 'public visibility never permits an opponent to play the held card');
        assert.equal(views[actor].drawPile.length, views[observer].drawPile.length);
        await act(actor, 'reveal', { r: 1, c: 1 });
        const revealedCard = views[actor].players[actor].grid[1][1];
        assert.equal(revealedCard.faceUp, true);
        assert.deepEqual(views[observer].players[actor].grid[1][1], revealedCard);
        assert.equal(views[observer].pendingDecision.cardId, revealedCard.id);
        assert.equal(views[observer].currentPlayerIndex, actor, 'reveal arrives before decision/turn completion');
        assert.equal(views[observer].players[actor].grid[2][2].faceUp, false);
        // Reconnect the observer mid-decision, not only after the turn finishes.
        sockets[observer].disconnect();
        reconnect = io(baseUrl, { transports: ['websocket'], forceNew: true, autoConnect: false, auth: { token: players[observer].token, platform: platforms[observer] } });
        const midTurnConnected = once(reconnect, 'connect');
        reconnect.connect();
        await midTurnConnected;
        const midTurn = await emitAck(reconnect, 'room:join', { code });
        assert.deepEqual(midTurn.game.tableHeld, views[observer].tableHeld);
        assert.deepEqual(midTurn.game.players, views[observer].players);
        sockets[observer] = reconnect;
        // Keep the already-public grid card; the draw becomes the discard.
        await act(actor, 'discard');
        assert.equal(views[observer].players[actor].grid[1][1].id, revealedCard.id);
        assert.equal(views[observer].topDiscard.id, draw.drawn.id);
        assert.equal(views[observer].pendingDecision, null);
        assert.equal(views[observer].tableHeld, null);
        assert.deepEqual(views[0].players, views[1].players);
        assert.equal(views[0].currentPlayerIndex, observer);
        // Also cover replacing an already face-up opening card from the discard pile.
        await act(observer, 'takeDiscard');
        assert.deepEqual(views[actor].tableHeld, { playerIndex: observer, card: draw.drawn, source: 'discard' });
        await act(observer, 'replace', { r: 0, c: 0 });
        assert.equal(views[actor].players[observer].grid[0][0].id, draw.drawn.id);
        assert.equal(views[actor].tableHeld, null);
        assert.deepEqual(views[0].players, views[1].players);
        // Exercise the other keep/replace outcome before ending its turn.
        const nextActor = views[0].currentPlayerIndex;
        const secondDraw = await act(nextActor, 'draw');
        await act(nextActor, 'reveal', { r: 2, c: 2 });
        const secondRevealed = views[0].players[nextActor].grid[2][2];
        assert.equal(secondRevealed.faceUp, true);
        await act(nextActor, 'replace', { r: 2, c: 2 });
        for (const view of views) {
          assert.equal(view.tableHeld, null);
          assert.equal(view.players[nextActor].grid[2][2].id, secondDraw.drawn.id);
          assert.equal(view.topDiscard.id, secondRevealed.id);
        }
        const expected = views[actor];
        sockets[actor].disconnect();
        reconnect = io(baseUrl, { transports: ['websocket'], forceNew: true, autoConnect: false, auth: { token: players[actor].token, platform: platforms[actor], build: platforms[actor] === 'ios' ? 4 : 60 } });
        const connected = once(reconnect, 'connect');
        reconnect.connect();
        await connected;
        const restored = await emitAck(reconnect, 'room:join', { code });
        assert.deepEqual(restored.game.players, expected.players);
        assert.deepEqual(restored.game.topDiscard, expected.topDiscard);
      } finally {
        sockets.forEach(socket => socket.disconnect());
        reconnect?.disconnect();
      }
    }));
  }
});

test('iOS, Android, and browser players share accounts and an authoritative table with independent release gates', async () => {
  await withServer(async (baseUrl) => {
    const admin = await adminLogin(baseUrl);
    const platforms = [
      { platform: 'ios', build: 3, storeUrl: 'https://testflight.apple.com/j/test' },
      { platform: 'android', build: 59, storeUrl: 'https://play.google.com/store/apps/details?id=com.potterwell.ninebelow' },
      { platform: 'web', build: 7, storeUrl: 'https://ninebelow.potterwell.com/play/' },
    ];
    const platformHeaders = (client, token) => ({
      ...authHeaders(token),
      'X-Golf9-Platform': client.platform,
      'X-Golf9-Channel': 'playtest',
      'X-Golf9-Build': String(client.build),
      'X-Golf9-Version': '0.1.0',
    });
    const players = [];
    for (const client of platforms) {
      await json(await fetch(`${baseUrl}/admin/api/live-ops/releases/publish`, {
        method: 'POST', headers: adminHeaders(admin),
        body: JSON.stringify({
          platform: client.platform, channel: 'playtest',
          entry: { latestBuild: client.build, minimumBuild: client.build, storeUrl: client.storeUrl, storeReady: true },
          reason: `Verify independent ${client.platform} testing release.`,
        }),
      }));
      const displayName = testDisplayName(`Cross${client.platform}`);
      const player = await json(await fetch(`${baseUrl}/auth/signup`, {
        method: 'POST', headers: platformHeaders(client, ''),
        body: JSON.stringify({ displayName, password: 'StrongPass9!' }),
      }));
      players.push({ ...client, ...player });
      const policy = await json(await fetch(`${baseUrl}/app/release-policy`, { headers: platformHeaders(client, player.token) }));
      assert.equal(policy.platform, client.platform);
      assert.equal(policy.status, 'current');
      assert.equal(policy.minimumBuild, client.build);
      const obsolete = await fetch(`${baseUrl}/profile/me`, {
        headers: { ...platformHeaders(client, player.token), 'X-Golf9-Build': String(client.build - 1) },
      });
      assert.equal(obsolete.status, 426);
      assert.equal((await obsolete.json()).release.platform, client.platform);
    }

    // Signing in on another platform resolves the existing Nine Below identity and progress.
    await adminAdjustCoins(baseUrl, admin, players[0].user.userId, 500);
    for (const client of platforms) {
      const login = await json(await fetch(`${baseUrl}/auth/login`, {
        method: 'POST', headers: platformHeaders(client, ''),
        body: JSON.stringify({ displayName: players[0].user.displayName, password: 'StrongPass9!' }),
      }));
      assert.equal(login.user.userId, players[0].user.userId);
      assert.equal(login.user.currency.coins, 500);
      assert.deepEqual(login.user.progression, players[0].user.progression);
      const me = await json(await fetch(`${baseUrl}/auth/me`, { headers: platformHeaders(client, login.token) }));
      assert.equal(me.user.userId, players[0].user.userId);
    }

    const created = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST', headers: platformHeaders(players[0], players[0].token),
      body: JSON.stringify({ maxPlayers: 3, rounds: 5 }),
    }));
    const code = created.room.code;
    for (const player of players.slice(1)) {
      await json(await fetch(`${baseUrl}/rooms/${code}/join`, {
        method: 'POST', headers: platformHeaders(player, player.token),
      }));
    }

    const sockets = players.map(player => io(baseUrl, {
      transports: ['websocket'], forceNew: true, autoConnect: false,
      auth: { token: player.token, platform: player.platform, build: player.build, channel: 'playtest', version: '0.1.0' },
    }));
    try {
      await Promise.all(sockets.map(async (socket, index) => {
        const release = waitForSocketEvent(socket, 'release-policy:update', value => value?.platform === players[index].platform);
        const connected = once(socket, 'connect');
        socket.connect();
        await connected;
        assert.equal((await release).status, 'current');
      }));
      for (const socket of sockets) {
        const joined = await emitAck(socket, 'room:join', { code });
        assert.equal(joined.room.code, code);
        assert.equal(joined.room.players.length, 3);
      }
      assert.deepEqual(await emitAck(sockets[0], 'room:start', { code }), { ok: true });
      for (let index = 0; index < sockets.length; index += 1) {
        for (const c of [0, 1]) {
          const peek = await emitAck(sockets[index], 'game:intent', {
            code, actionId: `cross-${players[index].platform}-peek-${c}`, type: 'peek', payload: { r: 0, c },
          });
          assert.equal(peek.ok, true);
        }
      }
      const { game } = await emitAck(sockets[0], 'room:join', { code });
      const activeUserId = game.players[game.currentPlayerIndex].userId;
      const activeIndex = players.findIndex(player => player.user.userId === activeUserId);
      const draw = await emitAck(sockets[activeIndex], 'game:intent', {
        code, actionId: 'cross-platform-draw', type: 'draw', payload: {},
      });
      assert.equal(draw.ok, true);
      assert.equal(typeof draw.drawn.rank, 'string');
      for (let index = 0; index < sockets.length; index += 1) {
        const state = await emitAck(sockets[index], 'room:join', { code });
        assert.equal(state.game.currentPlayerIndex, game.currentPlayerIndex);
        assert.deepEqual(state.game.players.map(player => player.userId), game.players.map(player => player.userId));
        if (index === activeIndex) assert.equal(state.game.viewerHeldCard.rank, draw.drawn.rank);
        else assert.equal(state.game.viewerHeldCard, null);
      }
      const otherIndex = (activeIndex + 1) % sockets.length;
      const outOfTurn = await emitAck(sockets[otherIndex], 'game:intent', {
        code, actionId: 'cross-platform-wrong-turn', type: 'draw', payload: {},
      });
      assert.equal(outOfTurn.error, 'Not your turn.');
    } finally {
      sockets.forEach(socket => socket.disconnect());
    }
  }, { SEED_ADMIN_ACCOUNT: '1' });
});

test('full lobby countdown stops when a player leaves and restarts when filled again', async () => {
  await withServer(async (baseUrl) => {
    const one = await signup(baseUrl, `CountdownOne${Date.now()}`);
    const two = await signup(baseUrl, `CountdownTwo${Date.now()}`);
    const three = await signup(baseUrl, `CountdownThree${Date.now()}`);

    const created = await json(await fetch(`${baseUrl}/rooms`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    const code = created.room.code;

    const joined = await json(await fetch(`${baseUrl}/rooms/${code}/join`, {
      method: 'POST',
      headers: authHeaders(two.token),
    }));
    assert.equal(joined.room.players.length, 2);
    assert.equal(typeof joined.room.countdownEndsAt, 'number');

    const socketOne = io(baseUrl, { transports: ['websocket'], auth: { token: one.token }, forceNew: true });
    const socketTwo = io(baseUrl, { transports: ['websocket'], auth: { token: two.token }, forceNew: true });
    await Promise.all([once(socketOne, 'connect'), once(socketTwo, 'connect')]);

    try {
      assert.equal((await emitAck(socketOne, 'room:join', { code })).room.countdownEndsAt != null, true);
      assert.equal((await emitAck(socketTwo, 'room:join', { code })).room.countdownEndsAt != null, true);
      assert.deepEqual(await emitAck(socketTwo, 'room:leave', { code }), { ok: true });

      const afterLeave = await emitAck(socketOne, 'room:join', { code });
      assert.equal(afterLeave.room.players.length, 1);
      assert.equal(afterLeave.room.countdownEndsAt, null);

      const refilled = await json(await fetch(`${baseUrl}/rooms/${code}/join`, {
        method: 'POST',
        headers: authHeaders(three.token),
      }));
      assert.equal(refilled.room.players.length, 2);
      assert.equal(typeof refilled.room.countdownEndsAt, 'number');
    } finally {
      socketOne.disconnect();
      socketTwo.disconnect();
    }
  }, { ROOM_COUNTDOWN_MS: '5000' });
});

test('ranked queue creates a human-only ranked room and starts automatically', async () => {
  await withServer(async (baseUrl) => {
    const one = await signup(baseUrl, `RankOne${Date.now()}`);
    const two = await signup(baseUrl, `RankTwo${Date.now()}`);
    await earnFreeCoins(baseUrl, one.token);
    await earnFreeCoins(baseUrl, two.token);

    const catalog = await json(await fetch(`${baseUrl}/ranked/catalog`, { headers: authHeaders(one.token) }));
    assert.equal(Object.hasOwn(catalog.catalog, 'baseMmr'), false);
    assert.equal(Object.hasOwn(catalog.catalog, 'leagueBands'), false);
    assert.equal(catalog.catalog.rankPath[0].name, 'Iron III');
    assert.equal(catalog.catalog.rankPath.at(-1).name, 'Legend');

    const first = await json(await fetch(`${baseUrl}/ranked/queue`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    assert.equal(first.queue.queued, true);
    assert.equal(first.queue.matchedRoomCode, null);
    assert.equal(first.queue.rounds, 9);
    assert.equal(Object.hasOwn(first.competitive, 'mmr'), false);
    assert.equal(Object.hasOwn(first.competitive, 'confidenceStage'), false);
    assert.equal(first.competitive.league.name, 'Unranked');
    assert.equal(first.competitive.playerCount, 2);

    const second = await json(await fetch(`${baseUrl}/ranked/queue`, {
      method: 'POST',
      headers: authHeaders(two.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    assert.equal(second.queue.queued, false);
    assert.equal(typeof second.queue.matchedRoomCode, 'string');
    assert.equal(second.queue.room.matchType, 'ranked');
    assert.equal(second.queue.room.rounds, 9);

    const firstStatus = await json(await fetch(`${baseUrl}/ranked/queue`, { headers: authHeaders(one.token) }));
    assert.equal(firstStatus.queue.matchedRoomCode, second.queue.matchedRoomCode);

    const socketOne = io(baseUrl, { transports: ['websocket'], auth: { token: one.token }, forceNew: true });
    const socketTwo = io(baseUrl, { transports: ['websocket'], auth: { token: two.token }, forceNew: true });
    await Promise.all([once(socketOne, 'connect'), once(socketTwo, 'connect')]);

    try {
      const code = second.queue.matchedRoomCode;
      assert.equal((await emitAck(socketOne, 'room:join', { code })).room.matchType, 'ranked');
      assert.equal((await emitAck(socketTwo, 'room:join', { code })).room.matchType, 'ranked');

      await new Promise(resolve => setTimeout(resolve, 150));

      const joined = await emitAck(socketOne, 'room:join', { code });
      assert.equal(joined.room.status, 'playing');
      assert.equal(joined.room.matchType, 'ranked');
      assert.equal(joined.game.totalRounds, 9);
      assert.equal(joined.game.phase, 'peek');
    } finally {
      socketOne.disconnect();
      socketTwo.disconnect();
    }
  }, { ROOM_COUNTDOWN_MS: '50' });
});

test('ranked queue matches clubmates immediately as a normal ranked table', async () => {
  const expiresAt = Date.now() + 60_000;
  const users = [
    { userId: 'club-seed', displayName: 'ClubSeed', passwordHash: 'unused', salt: 'unused', clubId: 'club-a' },
    { userId: 'club-mate', displayName: 'ClubMate', passwordHash: 'unused', salt: 'unused', clubId: 'club-a' },
    { userId: 'club-rival', displayName: 'ClubRival', passwordHash: 'unused', salt: 'unused', clubId: 'club-b' },
  ];
  await withSeededServer({
    users,
    sessions: [
      { token: 'club-seed-token', userId: 'club-seed', expiresAt },
      { token: 'club-mate-token', userId: 'club-mate', expiresAt },
      { token: 'club-rival-token', userId: 'club-rival', expiresAt },
    ],
    clubs: [
      {
        clubId: 'club-a', name: 'Club A', tag: 'A', createdAt: Date.now() - 1000, progression: { totalXp: 0 },
        members: [{ userId: 'club-seed', role: 'owner' }, { userId: 'club-mate', role: 'member' }],
      },
      {
        clubId: 'club-b', name: 'Club B', tag: 'B', createdAt: Date.now() - 1000, progression: { totalXp: 0 },
        members: [{ userId: 'club-rival', role: 'owner' }],
      },
    ],
  }, async (baseUrl) => {
    const enqueue = async token => json(await fetch(`${baseUrl}/ranked/queue`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ maxPlayers: 2 }),
    }));

    const first = await enqueue('club-seed-token');
    assert.equal(first.queue.queued, true);
    assert.equal(first.queue.eligiblePlayers, 1);
    assert.equal(first.queue.clubSeparated, false);
    assert.equal(first.queue.queuedPlayers, 1);
    assert.equal(first.queue.waitingReason, 'more_players');

    const clubmate = await enqueue('club-mate-token');
    assert.equal(clubmate.queue.queued, false);
    assert.equal(typeof clubmate.queue.matchedRoomCode, 'string');
    assert.equal(clubmate.queue.room.matchType, 'ranked');
    assert.equal(clubmate.queue.room.rounds, 9);
    assert.deepEqual(clubmate.queue.room.players.map(player => player.userId).sort(), ['club-mate', 'club-seed']);

    const rival = await enqueue('club-rival-token');
    assert.equal(rival.queue.queued, true);
    assert.equal(rival.queue.matchedRoomCode, null);
    assert.equal(rival.queue.clubSeparated, false);
    assert.equal(rival.queue.queuedPlayers, 1);

    const seedStatus = await json(await fetch(`${baseUrl}/ranked/queue`, { headers: authHeaders('club-seed-token') }));
    const clubmateStatus = await json(await fetch(`${baseUrl}/ranked/queue`, { headers: authHeaders('club-mate-token') }));
    assert.equal(seedStatus.queue.matchedRoomCode, clubmate.queue.matchedRoomCode);
    assert.equal(clubmateStatus.queue.matchedRoomCode, clubmate.queue.matchedRoomCode);
  });
});

test('eligible ranked opponents match immediately across every mobile platform pairing', async t => {
  await withServer(async baseUrl => {
    for (const [index, platforms] of [['ios', 'android'], ['android', 'android'], ['ios', 'ios']].entries()) {
      await t.test(platforms.join(' vs '), async () => {
        const players = [await signup(baseUrl, `RankPair${index}One`), await signup(baseUrl, `RankPair${index}Two`)];
        const headers = players.map((player, i) => ({
          ...authHeaders(player.token), 'X-Golf9-Platform': platforms[i],
          'X-Golf9-Build': platforms[i] === 'ios' ? '4' : '60', 'X-Golf9-Channel': 'playtest',
        }));
        const enter = async i => json(await fetch(`${baseUrl}/ranked/queue`, {
          method: 'POST', headers: headers[i], body: JSON.stringify({ maxPlayers: 2 }),
        }));
        assert.equal((await enter(0)).queue.waitingReason, 'more_players');
        const match = (await enter(1)).queue;
        assert.equal(match.queued, false);
        assert.equal(typeof match.matchedRoomCode, 'string');
        const other = (await json(await fetch(`${baseUrl}/ranked/queue`, { headers: headers[0] }))).queue;
        assert.equal(other.matchedRoomCode, match.matchedRoomCode);
        assert.equal(match.room.matchType, 'ranked');
        assert.equal(match.room.players.length, 2);
      });
    }
  });
});

test('ranked endpoints do not retain the obsolete ranked-only build lock', async () => {
  await withServer(async (baseUrl) => {
    const account = await signup(baseUrl, `OldRank${Date.now()}`);
    const response = await fetch(`${baseUrl}/ranked/me`, {
      headers: {
        Authorization: `Bearer ${account.token}`,
        'X-Golf9-Build': '38',
        'X-Golf9-Platform': 'android',
        'X-Golf9-Channel': 'playtest',
      },
    });
    await response.json();
    assert.equal(response.status, 200);
  });
});

test('ranked is free while wager tables charge buy-ins on start', async () => {
  await withServer(async (baseUrl) => {
    const broke = await signup(baseUrl, `Broke${Date.now()}`);
    const ranked = await json(await fetch(`${baseUrl}/ranked/queue`, {
      method: 'POST',
      headers: authHeaders(broke.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5 }),
    }));
    assert.equal(ranked.queue.queued, true);
    assert.equal(ranked.queue.buyIn, 0);
    assert.equal(ranked.queue.pot, 0);
    await json(await fetch(`${baseUrl}/ranked/queue`, { method: 'DELETE', headers: authHeaders(broke.token) }));

    const one = await signup(baseUrl, `StakeOne${Date.now()}`);
    const two = await signup(baseUrl, `StakeTwo${Date.now()}`);
    await earnFreeCoins(baseUrl, one.token);
    await earnFreeCoins(baseUrl, two.token);
    const oneBefore = await json(await fetch(`${baseUrl}/auth/me`, { headers: authHeaders(one.token) }));
    const twoBefore = await json(await fetch(`${baseUrl}/auth/me`, { headers: authHeaders(two.token) }));
    assert.ok(oneBefore.user.currency.coins >= 50);
    assert.ok(twoBefore.user.currency.coins >= 50);

    const first = await json(await fetch(`${baseUrl}/rooms/wager-play`, {
      method: 'POST',
      headers: authHeaders(one.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5, buyIn: 50 }),
    }));
    assert.equal(first.room.matchType, 'wager');
    assert.equal(first.room.economy.buyIn, 50);

    const second = await json(await fetch(`${baseUrl}/rooms/wager-play`, {
      method: 'POST',
      headers: authHeaders(two.token),
      body: JSON.stringify({ maxPlayers: 2, rounds: 5, buyIn: 50 }),
    }));
    assert.equal(second.room.code, first.room.code);
    assert.equal(second.room.economy.pot, 100);

    await new Promise(resolve => setTimeout(resolve, 150));

    const oneAfter = await json(await fetch(`${baseUrl}/auth/me`, { headers: authHeaders(one.token) }));
    const twoAfter = await json(await fetch(`${baseUrl}/auth/me`, { headers: authHeaders(two.token) }));
    assert.equal(oneAfter.user.currency.coins, oneBefore.user.currency.coins - 50);
    assert.equal(twoAfter.user.currency.coins, twoBefore.user.currency.coins - 50);
  }, { ROOM_COUNTDOWN_MS: '50' });
});

test('clubs create, search, request, approve, chat, and ignore local matches', async () => {
  await withServer(async (baseUrl) => {
    const owner = await signup(baseUrl, `ClubOwner${Date.now()}`);
    const member = await signup(baseUrl, `ClubMember${Date.now()}`);
    const outsider = await signup(baseUrl, `ClubNope${Date.now()}`);
    const lowLevelInvitee = await signup(baseUrl, `ClubLow${Date.now()}`);
    const admin = await adminLogin(baseUrl);

    const legacyDefault = await json(await fetch(`${baseUrl}/auth/me`, { headers: authHeaders(owner.token) }));
    assert.equal(legacyDefault.user.club, null);

    const lockedCreate = await fetch(`${baseUrl}/clubs`, {
      method: 'POST',
      headers: authHeaders(owner.token),
      body: JSON.stringify({ name: 'Too Soon Crew', tag: 'SOON' }),
    });
    assert.equal(lockedCreate.status, 403);

    await adminSetLevel(baseUrl, admin, owner.user.userId, 10);
    await adminAdjustCoins(baseUrl, admin, owner.user.userId, 5000);

    const created = await json(await fetch(`${baseUrl}/clubs`, {
      method: 'POST',
      headers: authHeaders(owner.token),
      body: JSON.stringify({
        name: 'Fairway Crew',
        tag: 'FWC',
        motto: 'Low totals together',
        branding: { colorPair: 'gold', badgeShape: 'crest', bannerStyle: 'champion' },
      }),
    }));
    assert.equal(created.club.name, 'Fairway Crew');
    assert.equal(created.club.role, 'owner');
    assert.equal(created.club.memberCount, 1);
    assert.equal(created.club.prestige.tier, 1);
    assert.equal(created.club.progression.memberCap, 15);
    assert.equal(created.user.currency.coins >= 0, true);

    const openInvite = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/invites`, {
      method: 'POST',
      headers: authHeaders(owner.token),
      body: JSON.stringify({ userId: lowLevelInvitee.user.userId }),
    }));
    assert.equal(openInvite.invite.userId, lowLevelInvitee.user.userId);
    const lowLevelInbox = await json(await fetch(`${baseUrl}/clubs/me`, { headers: authHeaders(lowLevelInvitee.token) }));
    assert.equal(lowLevelInbox.invitations.length, 1);
    await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/invites/${openInvite.invite.id}`, {
      method: 'DELETE',
      headers: authHeaders(lowLevelInvitee.token),
    }));

    const bulkClubFreeze = await json(await fetch(`${baseUrl}/admin/api/clubs/bulk`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        action: 'freeze',
        clubIds: [created.club.clubId],
        reason: 'Automated bulk freeze test',
      }),
    }));
    assert.equal(bulkClubFreeze.results[0].ok, true);
    const adminClubFrozen = await json(await fetch(`${baseUrl}/admin/api/clubs/${created.club.clubId}`, { headers: adminHeaders(admin) }));
    assert.ok(adminClubFrozen.club.adminStatus.frozenAt);

    const bulkClubAnnounce = await json(await fetch(`${baseUrl}/admin/api/clubs/bulk`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        action: 'announce',
        clubIds: [created.club.clubId],
        text: 'Bulk announcement test.',
        reason: 'Automated bulk announcement test',
      }),
    }));
    assert.equal(bulkClubAnnounce.results[0].ok, true);

    await json(await fetch(`${baseUrl}/admin/api/clubs/bulk`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        action: 'unfreeze',
        clubIds: [created.club.clubId],
        reason: 'Automated bulk unfreeze test',
      }),
    }));

    const searched = await json(await fetch(`${baseUrl}/clubs/search?q=Fairway`, { headers: authHeaders(member.token) }));
    assert.equal(searched.clubs.some(club => club.clubId === created.club.clubId), true);
    const clubSearch = await json(await fetch(`${baseUrl}/clubs/search`, {
      method: 'POST', headers: authHeaders(member.token), body: JSON.stringify({ q: '  FAIRWAY ' }),
    }));
    assert.deepEqual(clubSearch, searched);

    const requested = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/requests`, {
      method: 'POST',
      headers: authHeaders(member.token),
      body: JSON.stringify({ message: 'I play daily.' }),
    }));
    assert.equal(requested.club.clubId, created.club.clubId);

    const rejectedRequest = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/requests`, {
      method: 'POST',
      headers: authHeaders(outsider.token),
      body: JSON.stringify({ message: 'Let me in.' }),
    }));
    const inbox = await json(await fetch(`${baseUrl}/clubs/me`, { headers: authHeaders(owner.token) }));
    assert.equal(inbox.club.joinRequests.length, 2);

    const reject = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/requests/${rejectedRequest.request.id}/reject`, {
      method: 'POST',
      headers: authHeaders(owner.token),
    }));
    assert.equal(reject.club.joinRequests.length, 1);

    const accept = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/requests/${requested.request.id}/accept`, {
      method: 'POST',
      headers: authHeaders(owner.token),
    }));
    assert.equal(accept.club.memberCount, 2);
    assert.equal(accept.club.members.some(item => item.userId === member.user.userId && item.role === 'rookie'), true);

    const memberGoal = await fetch(`${baseUrl}/clubs/${created.club.clubId}/treasury-goal`, {
      method: 'PUT',
      headers: authHeaders(member.token),
      body: JSON.stringify({ title: 'Not allowed', targetAmount: 1000 }),
    });
    assert.equal(memberGoal.status, 403);
    const goal = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/treasury-goal`, {
      method: 'PUT',
      headers: authHeaders(owner.token),
      body: JSON.stringify({ title: 'Club tournament', description: 'Fund the next event.', targetAmount: 12500 }),
    }));
    assert.equal(goal.club.treasuryGoal.title, 'Club tournament');
    const clearedGoal = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/treasury-goal`, {
      method: 'DELETE',
      headers: authHeaders(owner.token),
    }));
    assert.equal(clearedGoal.club.treasuryGoal, null);

    const invitation = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/invites`, {
      method: 'POST',
      headers: authHeaders(owner.token),
      body: JSON.stringify({ userId: outsider.user.userId }),
    }));
    const outsiderInbox = await json(await fetch(`${baseUrl}/clubs/me`, { headers: authHeaders(outsider.token) }));
    assert.equal(outsiderInbox.club, null);
    assert.equal(outsiderInbox.invitations.some(item => item.id === invitation.invite.id), true);
    const declined = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/invites/${invitation.invite.id}`, {
      method: 'DELETE',
      headers: authHeaders(outsider.token),
    }));
    assert.equal(declined.invitations.length, 0);

    const secondInvitation = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/invites`, {
      method: 'POST',
      headers: authHeaders(owner.token),
      body: JSON.stringify({ userId: outsider.user.userId }),
    }));
    const duplicateInvitation = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/invites`, {
      method: 'POST',
      headers: authHeaders(owner.token),
      body: JSON.stringify({ userId: outsider.user.userId }),
    }));
    assert.equal(duplicateInvitation.invite.id, secondInvitation.invite.id);
    const duplicateInbox = await json(await fetch(`${baseUrl}/clubs/me`, { headers: authHeaders(outsider.token) }));
    assert.equal(duplicateInbox.invitations.length, 1);
    const invitationAccepted = await json(await fetch(`${baseUrl}/clubs/${created.club.clubId}/invites/${secondInvitation.invite.id}/accept`, {
      method: 'POST',
      headers: authHeaders(outsider.token),
    }));
    assert.equal(invitationAccepted.club.memberCount, 3);
    assert.equal(invitationAccepted.invitations.length, 0);

    const forbiddenEdit = await fetch(`${baseUrl}/clubs/${created.club.clubId}`, {
      method: 'PATCH',
      headers: authHeaders(member.token),
      body: JSON.stringify({ motto: 'Taking over.' }),
    });
    assert.equal(forbiddenEdit.status, 403);

    await json(await fetch(`${baseUrl}/results/local`, {
      method: 'POST',
      headers: authHeaders(owner.token),
      body: JSON.stringify({
        clientResultId: `club-local-${Date.now()}`,
        mode: 'solo',
        totalRounds: 5,
        roundScores: [2, 3, 4, 5, 6],
        columnClears: 3,
        players: [
          { displayName: 'Player 1', total: 10 },
          { displayName: 'Player 2', total: 44 },
        ],
      }),
    }));
    const afterLocal = await json(await fetch(`${baseUrl}/clubs/me`, { headers: authHeaders(owner.token) }));
    assert.equal(afterLocal.club.progression.totalXp, 0);
    assert.equal(afterLocal.club.goals.weekly.every(goal => goal.progress === 0), true);

    const bulkClubXp = await json(await fetch(`${baseUrl}/admin/api/clubs/bulk`, {
      method: 'POST',
      headers: adminHeaders(admin),
      body: JSON.stringify({
        action: 'adjustXp',
        clubIds: [created.club.clubId],
        amount: 250,
        reason: 'Automated bulk club XP test',
      }),
    }));
    assert.equal(bulkClubXp.results[0].ok, true);
    assert.equal(bulkClubXp.results[0].after, bulkClubXp.results[0].before + 250);

    const socketOwner = io(baseUrl, { transports: ['websocket'], auth: { token: owner.token }, forceNew: true });
    const socketMember = io(baseUrl, { transports: ['websocket'], auth: { token: member.token }, forceNew: true });
    await Promise.all([once(socketOwner, 'connect'), once(socketMember, 'connect')]);
    try {
      const ownerJoin = await emitAck(socketOwner, 'club:join', { clubId: created.club.clubId });
      const memberJoin = await emitAck(socketMember, 'club:join', { clubId: created.club.clubId });
      assert.equal(ownerJoin.club.clubId, created.club.clubId);
      assert.equal(memberJoin.chat.length, 0);
      assert.equal(ownerJoin.club.onlineMemberCount >= 2, true);
      assert.equal(ownerJoin.club.members.find(item => item.userId === owner.user.userId).isOnline, true);

      const presenceUpdate = waitForSocketEvent(
        socketOwner,
        'club:presence',
        payload => !payload.onlineUserIds.includes(member.user.userId),
      );
      const backgrounded = await emitAck(socketMember, 'club:presence:state', { foreground: false });
      assert.equal(backgrounded.ok, true);
      const presence = await presenceUpdate;
      assert.equal(presence.onlineUserIds.includes(member.user.userId), false);
      await emitAck(socketMember, 'club:presence:state', { foreground: true });

      const blocked = await emitAck(socketMember, 'club:chat:send', { clubId: created.club.clubId, type: 'text', text: 'f u c k this' });
      assert.equal(blocked.error, 'Message blocked by chat filter.');

      const received = once(socketOwner, 'club:chat:message');
      const sent = await emitAck(socketMember, 'club:chat:send', { clubId: created.club.clubId, type: 'preset', text: 'Nice play!' });
      assert.equal(sent.ok, true);
      assert.equal(sent.message.text, 'Nice play!');
      assert.deepEqual((await received)[0], sent.message);

      const socketLate = io(baseUrl, { transports: ['websocket'], auth: { token: owner.token }, forceNew: true });
      await once(socketLate, 'connect');
      try {
        const lateJoin = await emitAck(socketLate, 'club:join', { clubId: created.club.clubId });
        assert.equal(lateJoin.club.clubId, created.club.clubId);
        assert.equal(lateJoin.chat.length, 0);
        assert.equal(lateJoin.club.chat.length, 0);
      } finally {
        socketLate.disconnect();
      }
    } finally {
      socketOwner.disconnect();
      socketMember.disconnect();
    }
  });
});
