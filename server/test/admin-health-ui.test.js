import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));

test('admin signup filters and moderation reasons stay in request bodies', async () => {
  const js = (await readFile(path.resolve(testDir, '../admin-public/app.js'), 'utf8')).replaceAll('\r', '');
  const sent = [];
  const term = 'sample & ?/#%';
  const filters = { q: term, status: 'pending', platform: 'android', stage: 'selected' };
  const values = { '#earlyAccessSearch': term, '#earlyAccessConsentFilter': filters.status,
    '#earlyAccessPlatformFilter': filters.platform, '#earlyAccessStageFilter': filters.stage };
  const context = {
    FormData, URL, document: {
      querySelector: id => ({ value: values[id] }),
      createElement: () => ({ click() {} }),
    },
    prompt: () => term, confirm: () => true, selectedClub: { clubId: 'fixture' },
    fetch: async (path, { method, body }) => {
      sent.push([path, method, JSON.parse(body)]);
      return { ok: true, json: async () => ({ signups: [] }), blob: async () => new Blob() };
    },
    loadClub() {}, loadRankedQueues() {}, renderEarlyAccessSignups() {},
    status(message, type) { if (type === 'error') assert.fail(message); },
  };
  for (const name of ['api','earlyAccessQuery','loadEarlyAccessSignups','exportEarlyAccess','cancelRankedQueue','removeClubMember']) {
    const start = js.indexOf((name === 'earlyAccessQuery' ? '' : 'async ') + 'function ' + name + '(');
    const end = js.indexOf('\n}', start);
    assert.ok(start > 0 && end > start);
    runInNewContext(js.slice(start, end + 2), context);
  }
  await context.loadEarlyAccessSignups();
  await context.exportEarlyAccess('google-play');
  await context.cancelRankedQueue('user');
  await context.removeClubMember('user');
  assert.deepEqual(sent, [
    ['/admin/api/early-access/signups/search', 'POST', filters],
    ['/admin/api/early-access/export.csv', 'POST', { ...filters, format: 'google-play' }],
    ['/admin/api/competitive/queues/user', 'DELETE', { reason: term }],
    ['/admin/api/clubs/fixture/members/user', 'DELETE', { reason: term }],
  ]);
});

test('admin lookups send text in POST bodies only, never to tester mutations', async () => {
  const js = (await readFile(path.resolve(testDir, '../admin-public/app.js'), 'utf8')).replaceAll('\r', '');
  const requests = [];
  const q = 'sample & ?/#%';
  const context = {
    FormData, document: { querySelector: id => id === '#showArchivedPlayers' ? { checked: true } : { value: q } },
    fetch: async (url, {method, body}) => {
      requests.push({url, method, data: JSON.parse(body)});
      return { ok: true, json: async () => ({users: [], clubs: []}) };
    },
    renderPlayerResults() {}, renderClubResults() {}, renderLiveOpsTesterResults() {},
    status(message) { assert.fail(message); },
  };
  const functions = ['api', 'searchPlayers', 'searchLiveOpsTesters', 'loadClubs'].map(name => {
    const start = js.indexOf('async function ' + name + '(');
    const end = js.indexOf('\n}', start);
    assert.ok(start > 0 && end > start);
    return js.slice(start, end + 2);
  });
  runInNewContext(functions.join('\n'), context);
  await context.searchPlayers();
  await context.searchLiveOpsTesters();
  await context.loadClubs();
  assert.deepEqual(requests, [
    {url: '/admin/api/users/search', method: 'POST', data: { q, archived: true }},
    {url: '/admin/api/live-ops/testers/search', method: 'POST', data: { q }},
    {url: '/admin/api/clubs/search', method: 'POST', data: { q }},
  ]);
});

test('erased signup rows are read-only and unsubscribe never submits unrelated form edits', async () => {
  const source = await readFile(path.resolve(testDir, '../admin-public/app.js'), 'utf8');
  const start = source.indexOf('function renderEarlyAccessSignups()');
  const end = source.indexOf('async function loadEarlyAccessSummaryOnly()', start);
  assert.ok(start > 0 && end > start);
  const output = { querySelectorAll: () => [] };
  const sent = [];
  const context = {
    document: { querySelector: () => output }, escapeHtml: String,
    earlyAccessSignupsCache: [{ signupId: 'gone', erasedAt: 1, email: 'stale@example.com' }],
    api: async (url, request) => sent.push([url, request.method, JSON.parse(request.body)]),
    status: (_, kind) => assert.equal(kind, 'ok'), loadEarlyAccessSignups() {}, loadEarlyAccessSummaryOnly() {},
  };
  runInNewContext(source.slice(start, end), context);
  context.renderEarlyAccessSignups();
  assert.match(output.innerHTML, /Read-only/);
  assert.doesNotMatch(output.innerHTML, /stale@|<button|<input|<select/);
  await context.runEarlyAccessSignupAction({
    dataset: { signupId: 'active' },
    querySelector: key => ({ value: key === '.early-access-reason' ? '  opt-out  ' : 'not part of request' }),
  }, 'unsubscribe');
  assert.deepEqual(sent, [['/early-access/signups/active', 'PATCH', { reason: 'opt-out', unsubscribe: true }]]);
});

test('health UI distinguishes expired access, permission errors and transport failures from service alerts', async () => {
  const source = await readFile(path.resolve(testDir, '../admin-public/app.js'), 'utf8');
  const nodes = {};
  let stopped = 0;
  const context = {
    document: {
      querySelector(id) {
        return nodes[id] ||= {
          innerHTML: 'stale',
          querySelectorAll() { return []; },
          replaceChildren() { this.innerHTML = ''; },
          setAttribute(name, value) { this[name] = value; },
          classList: {
            toggle(name, value) { this[name] = value; },
            add(name) { this[name] = true; },
            remove(name) { this[name] = false; },
          },
        };
      },
    },
    stopHealthPolling() { stopped++; },
    clearReplacement() {},
    escapeHtml: String,
  };
  runInNewContext(source.slice(source.indexOf('function healthStatusLabel('), source.indexOf('async function loadHealth(')), context);
  for (const error of [{ status: 401 }, { status: 403, code: 'ADMIN_MFA_REQUIRED' }, { status: 403, code: 'ADMIN_MFA_ENROLLMENT_REQUIRED' }]) {
    context.renderHealthFailure(error);
    assert.equal(nodes['#healthSignIn'].classList.hidden, false);
    assert.match(nodes['#healthTabIndicator'].className, /health-unknown/);
    assert.match(nodes['#healthMessage'].textContent, /Sign in again/);
    assert.equal(nodes['#healthEvents'].innerHTML, '');
    assert.equal(nodes['#healthGrid'].innerHTML, '');
    assert.equal(nodes['#healthSummary'].innerHTML, '');
  }
  context.renderHealthFailure({ status: 403 });
  assert.equal(nodes['#healthSignIn'].classList.hidden, true);
  assert.match(nodes['#healthOverall'].textContent, /denied/);
  context.renderHealthFailure({ status: 503 });
  assert.equal(stopped, 4);
  assert.equal(nodes['#refreshHealth'].classList.hidden, false);
  assert.match(nodes['#healthOverall'].textContent, /unavailable/);
  context.renderHealthReport({ status: 'critical', checkedAt: 1 });
  assert.match(nodes['#healthTabIndicator']['aria-label'], /Critical/);
  assert.match(nodes['#healthOverall'].className, /health-critical/);
});

test('refresh keeps only the open health details and summary focus by ID, never stale content', async () => {
  const source = await readFile(path.resolve(testDir, '../admin-public/app.js'), 'utf8');
  const activeElement = { matches: () => true, closest: () => ({ dataset: { healthId: 'database' } }) };
  const focus = [];
  const cards = ['privacy-retention', 'database'].map(healthId => {
    const details = { open: false };
    return {
      details, dataset: { healthId },
      querySelector: s => s === '.health-details' ? details : { focus: opts => focus.push([healthId, opts.preventScroll]) },
    };
  });
  const grid = {
    innerHTML: 'previous report', contains: item => item === activeElement,
    querySelectorAll: selector => selector === '.health-details[open]' ? [activeElement] : cards,
  };
  const other = { classList: { add() {}, remove() {} }, setAttribute() {} };
  const context = { escapeHtml: String, document: {
    activeElement, querySelector: key => key === '#healthGrid' ? grid : other,
  } };
  runInNewContext(source.slice(source.indexOf('function healthStatusLabel('), source.indexOf('async function loadHealth(')), context);
  context.renderHealthReport({ status: 'warning', checkedAt: 1,
    checks: cards.map(c => ({ id: c.dataset.healthId, title: 'Current', checkedAt: 1, status: 'healthy' })) });
  assert.match(grid.innerHTML, /data-health-id="database"/);
  assert.doesNotMatch(grid.innerHTML, /previous report/);
  assert.equal(cards[0].details.open, false);
  assert.equal(cards[1].details.open, true);
  assert.deepEqual(focus, [['database', true]]);
});

test('admin console provides an accessible live health workspace with drill-down context', async () => {
  const [html, app, styles] = await Promise.all([
    readFile(path.resolve(testDir, '../admin-public/index.html'), 'utf8'),
    readFile(path.resolve(testDir, '../admin-public/app.js'), 'utf8'),
    readFile(path.resolve(testDir, '../admin-public/styles.css'), 'utf8'),
  ]);

  assert.match(html, /data-tab="health" class="active"/);
  assert.match(html, /id="health" class="tab active"/);
  assert.match(html, /id="healthMessage"[^>]+aria-live="polite"/);
  assert.match(html, /id="refreshHealth"/);
  assert.match(html, /Recent health changes/);
  assert.match(app, /api\(`\/health\$\{force \? '\?refresh=1' : ''\}`\)/);
  assert.match(app, /healthActive \? 10_000 : 30_000/);
  assert.match(app, /document\.visibilityState !== 'hidden'/);
  assert.match(app, /<details class="health-details">/);
  assert.match(app, /Health status:/);
  assert.match(styles, /\.health-card\.health-critical/);
  assert.match(styles, /\.health-tab-indicator\.health-warning/);
  assert.match(styles, /@media \(max-width: 720px\)[\s\S]+\.health-grid/);
});
