import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const testDir = path.dirname(fileURLToPath(import.meta.url));

test('custom notification form defaults to one player and prompts before any broadcast', async () => {
  const html = await readFile(path.resolve(testDir, '../admin-public/index.html'), 'utf8');
  const js = await readFile(path.resolve(testDir, '../admin-public/app.js'), 'utf8');
  const formHtml = html.match(/<form id="customNotificationForm"[^>]*>([\s\S]*?)<\/form>/)[1];
  assert.match(formHtml, /name="target"[^>]*required/);
  assert.doesNotMatch(formHtml, /name="broadcast"[^>]*checked/);
  const calls = [];
  const form = {
    elements: {
      target: { value: ' ' }, broadcast: { checked: false }, title: { value: 'hello' },
      body: { value: 'there' }, campaignId: { value: '' }, reason: { value: 'test' },
    },
    querySelector: () => ({}),
    reset() { this.elements.broadcast.checked = false; },
  };
  let confirmed = false;
  const handler = vm.runInNewContext('(' + js.match(/async function sendCustomNotification\(event\) \{[\s\S]*?\n\}/)[0] + ')', {
    alert() {}, status() {}, confirm: () => confirmed,
    api: async (_, options) => { calls.push(JSON.parse(options.body)); return { queued: 1, targetedUsers: 1 }; },
  });
  const submit = () => handler({ preventDefault() {}, currentTarget: form });
  await submit();
  assert.equal(calls.length, 0);
  form.elements.target.value = 'Test Player';
  await submit();
  assert.equal(calls[0].target, 'Test Player');
  assert.equal(calls[0].confirmBroadcast, undefined);
  form.elements.broadcast.checked = true;
  await submit();
  assert.equal(calls.length, 1);
  confirmed = true;
  await submit();
  assert.equal(calls[1].target, '');
  assert.equal(calls[1].confirmBroadcast, true);
  assert.equal(form.elements.broadcast.checked, false);
});

test('Player Mail starts targeted, reviews totals, disarms canceled broadcasts and ignores double clicks', async () => {
  const html = await readFile(path.resolve(testDir, '../admin-public/index.html'), 'utf8');
  const js = await readFile(path.resolve(testDir, '../admin-public/app.js'), 'utf8');
  const composer = html.match(/<form id="mailComposer"[^>]*>([\s\S]*?)<\/form>/)[1];
  assert.match(composer, /<option value="one" selected>/);
  assert.match(composer, /name="targets"[^>]*required/);
  const button = {};
  const form = {
    elements: {
      targetMode: { value: 'one' }, targets: { value: '' }, title: { value: 'Welcome' },
      message: { value: 'Hello' }, coins: { value: '20' }, cosmeticId: { value: '' },
      expiresAt: { value: '' }, reason: { value: 'local test' },
    },
    querySelector: () => button,
    reset() { this.elements.targetMode.value = 'one'; },
  };
  const calls = [], prompts = [], answers = [true, false, true, true];
  const handler = vm.runInNewContext(js.slice(js.indexOf('function updateMailAudience('), js.indexOf('async function loadEconomy()')) + '\nsendSystemMail', {
    alert() {}, status() {}, renderMailComposer() {}, renderMailHistory() {},
    mailAttachmentLabel: () => '20 coins', mailHistory: [],
    confirm(message) { prompts.push(message); return answers.shift(); },
    api: async (url, options) => {
      calls.push([url, JSON.parse(options.body)]);
      return { reviewId: 'review', count: 3, broadcast: true, attachments: [{ type: 'coins', amount: 20 }] };
    },
  });
  const submit = () => handler({ preventDefault() {}, currentTarget: form });
  await submit();
  assert.equal(calls.length, 0);
  form.elements.targetMode.value = 'all';
  await submit();
  assert.match(prompts[0], /Total coins: 60/);
  assert.match(prompts[1], /ALL 3/);
  assert.equal(form.elements.targetMode.value, 'one');
  assert.equal(form.elements.targets.required, true);
  form.elements.targetMode.value = 'all';
  await Promise.all([submit(), submit()]);
  assert.deepEqual(calls.map(([url]) => url), ['/mail/preview', '/mail/preview', '/mail']);
  assert.equal(calls[2][1].reviewId, 'review');
  assert.equal(calls[2][1].confirmBroadcast, true);
  assert.equal(form.elements.targetMode.value, 'one');
  assert.equal(button.disabled, false);
});

test('admin navigation wraps every tab without a horizontal scroll strip', async () => {
  const [html, styles] = await Promise.all([
    readFile(path.resolve(testDir, '../admin-public/index.html'), 'utf8'),
    readFile(path.resolve(testDir, '../admin-public/styles.css'), 'utf8'),
  ]);

  const navigation = html.match(/<nav class="tabs">([\s\S]*?)<\/nav>/)?.[1] || '';
  const tabStyles = styles.match(/\.tabs \{([^}]*)\}/)?.[1] || '';
  assert.equal((navigation.match(/<button data-tab=/g) || []).length, 14);
  assert.match(navigation, /data-tab="health"/);
  assert.match(navigation, /data-tab="audit"/);
  assert.match(tabStyles, /flex-wrap: wrap;/);
  assert.match(tabStyles, /overflow-x: visible;/);
  assert.doesNotMatch(tabStyles, /overflow-x: auto;/);
  assert.match(styles, /@media \(max-width: 720px\)[\s\S]*?\.tabs \{ gap: 0\.4rem; \}/);
});
