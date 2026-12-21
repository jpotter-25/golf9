import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));

test('health UI distinguishes expired access, permission errors and transport failures from service alerts', async () => {
  const source = await readFile(path.resolve(testDir, '../admin-public/app.js'), 'utf8');
  const nodes = {};
  let stopped = 0;
  const context = {
    document: {
      querySelector(id) {
        return nodes[id] ||= {
          innerHTML: 'stale',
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
