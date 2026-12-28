import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const page = new URL('../product-public/account-delete.html', import.meta.url);
const script = await readFile(new URL('account-delete.js', page), 'utf8');

test('public forms never default to query-string submission and code validity cannot block a resend', async () => {
  for (const dir of ['../product-public/', '../../company-site/']) {
    const root = new URL(dir, import.meta.url);
    for (const file of await readdir(root)) {
      if (!file.endsWith('.html')) continue;
      const text = await readFile(new URL(file, root), 'utf8');
      for (const tag of text.matchAll(/<form\b[^>]*>/gi)) assert.match(tag[0], /\bmethod="post"/i, file);
    }
  }
  const html = await readFile(page, 'utf8');
  assert.match(html, /class="deletion-grid" hidden/);
  const forms = [...html.matchAll(/<form\b[\s\S]*?<\/form>/g)].map(m => m[0]);
  assert.equal(forms.length, 3);
  assert.doesNotMatch(forms[1], /name="(?:code|confirmation)"/);
  assert.match(forms[2], /name="code"[^>]*required/);
  assert.match(forms[2], /name="confirmation"[^>]*required/);
  assert.match(forms[2], /id="confirm-code-button" type="submit"/);
});

function fixture() {
  const requests = [];
  function form(names) {
    const elements = names.map(name => ({ name, value: '', disabled: false }));
    elements.forEach(field => { elements[field.name] = field; });
    return {
      elements, reportValidity: () => elements.every(f => f.value),
      reset() { elements.forEach(f => { f.value = ''; }); },
      addEventListener(name, fn) { this[name] = fn; },
      send() { return this.submit({ preventDefault() {}, currentTarget: this }); },
    };
  }
  const password = form(['displayName', 'password', 'confirmation']);
  const email = form(['displayName', 'email']);
  const code = form(['code', 'confirmation']);
  code.hidden = true;
  const success = { hidden: true, scrollIntoView() {} };
  const emailStatus = {}, passwordStatus = {}, grid = { hidden: true };
  const nodes = {
    '#password-delete-form': password, '#email-delete-form': email, '#verification-fields': code,
    '#deletion-success': success, '#email-delete-status': emailStatus, '#password-delete-status': passwordStatus,
    '.deletion-grid': grid, '#request-code-button': {}, '#deletion-loading': {}, '.deletion-options': {},
    '.deletion-warning': {},
  };
  const window = { addEventListener(name, fn) { this[name] = fn; } };
  runInNewContext(script, {
    AbortController, window, document: { querySelector: key => nodes[key] },
    FormData: class extends Map {
      constructor(f) { super(f.elements.filter(e => !e.disabled).map(e => [e.name, e.value])); }
    },
    fetch: (path, options) => new Promise(resolve => requests.push({
      path, options, data: JSON.parse(options.body),
      reply: (obj, ok = true) => resolve({ ok, json: async () => obj }),
    })),
  });
  assert.equal(grid.hidden, false);
  assert.equal(requests.length, 0);
  function fill(form, ...values) { form.elements.forEach((f, i) => { f.value = values[i]; }); }
  fill(email, 'Player', 'player@example.test');
  fill(password, 'Example', 'fixture-only', 'DELETE');
  return { password, email, code, fill, success, requests, window, emailStatus, passwordStatus };
}

test('only an explicit success marks deletion complete and clears both paths', async () => {
  const { password, email, success, requests, passwordStatus } = fixture();
  const first = password.send();
  await email.send();
  assert.equal(requests.length, 1);
  const { path, options } = requests[0];
  assert.equal(path, '/account/delete/password');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  requests[0].reply({});
  await first;
  assert.ok(passwordStatus.textContent);
  assert.equal(success.hidden, true);
  assert.equal(password.elements.password.value, '');
  password.elements.password.value = 'new-fixture';
  const second = password.send();
  requests[1].reply({ ok: true });
  await second;
  assert.equal(success.hidden, false);
  assert.equal(email.elements.email.value, '');
  assert.equal(password.elements.password.value, '');
});

test('resend invalidates old code, binds identity and submits only the matching confirmation', async () => {
  const { email, code, fill, requests, success } = fixture();
  const request = async id => {
    const start = email.send();
    assert.equal(code.hidden, true);
    const entry = requests.at(-1);
    assert.deepEqual(Object.keys(entry.data).sort(), ['displayName', 'email']);
    entry.reply({ ok: true, requestId: id, message: 'Fixture' });
    await start;
  };
  await request('');
  assert.equal(code.hidden, true);
  await request('first');
  assert.equal(code.hidden, false);
  await request('second');
  fill(code, '000000', 'DELETE');
  email.elements.displayName.value = 'Another';
  await code.send();
  assert.equal(code.hidden, true);
  assert.equal(requests.length, 3);
  await request('third');
  email.input();
  assert.equal(code.hidden, true);
  await request('fourth');
  fill(code, '000000', 'DELETE');
  const confirmed = code.send();
  assert.equal(requests.at(-1).path, '/account/delete/confirm');
  assert.deepEqual(requests.at(-1).data, { requestId: 'fourth', code: '000000', confirmation: 'DELETE' });
  requests.at(-1).reply({ ok: true });
  await confirmed;
  assert.equal(success.hidden, false);
});

test('leaving clears sensitive fields and ignores late responses', async () => {
  const { email, code, password, requests, window } = fixture();
  const first = email.send();
  window.pagehide();
  assert.equal(requests[0].options.signal.aborted, true);
  assert.equal(password.elements.password.value, '');
  assert.equal(email.elements.email.value, '');
  requests[0].reply({ ok: true, requestId: 'stale' });
  await first;
  assert.equal(code.hidden, true);
  assert.equal(email.elements.email.disabled, false);
});
