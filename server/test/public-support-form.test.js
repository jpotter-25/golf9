import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

for (const [product, script] of [['ninebelow', '../product-public/support.js'], ['potterwell', '../../company-site/assets/support.js']]) {
  async function fixture() {
    const sent = [];
    let opened = false;
    let submit;
    const handlers = {};
    const button = { textContent: 'Submit request' };
    const link = { href: '/support/ticket' };
    const reference = {};
    const status = {};
    const success = { hidden: true, focus() {} };
    const fields = { category: { value: 'general' }, subject: { value: '' }, message: { value: '' } };
    const form = {
      elements: fields, reportValidity: () => true, querySelector: () => button,
      reset() { fields.category.value = 'general'; fields.subject.value = ''; fields.message.value = ''; },
      addEventListener(name, fn) { if (name === 'submit') submit = fn; },
    };
    const dialog = {
      showModal() { opened = true; }, close() { opened = false; },
      hasAttribute(name) { return name === 'open' && opened; },
      addEventListener(name, fn) { handlers[name] = fn; },
    };
    const document = {
      body: { dataset: { supportSource: product, supportEndpoint: '/support/public' } },
      querySelector: key => ({
        '#support-form': form, '#support-dialog': dialog, '#support-tracking-link': link,
        '#support-status': status, '#support-success': success, '#support-reference': reference,
      })[key],
      querySelectorAll: key => [{ addEventListener(name, fn) { handlers[key] = fn; } }],
    };
    const pending = [];
    runInNewContext(await readFile(new URL(script, import.meta.url), 'utf8'), {
      document, URLSearchParams,
      window: {
        location: new URL('https://example.org/?support=1&topic=deletion&code=private#private'), setTimeout() {},
        addEventListener(name, fn) { handlers[name] = fn; },
      },
      FormData: class { entries() { return Object.entries(fields).map(([key, input]) => [key, input.value]); } },
      async fetch(endpoint, options) {
        sent.push(options);
        return new Promise((resolve, reject) => pending.push({
          respond: id => resolve({ ok: true, json: async () => ({ reference: id, trackingUrl: '/ticket#' + id }) }),
          reject,
        }));
      },
    });
    assert.equal(opened, true);
    assert.equal(sent.length, 0);
    return { submit: () => submit({ preventDefault() {} }), sent, pending, handlers, dialog, form, button, link, status, success, reference };
  }

  test(product + ' support omits private URLs and never auto-submits', async () => {
    const page = product === 'ninebelow' ? '../product-public/index.html' : '../../company-site/index.html';
    const html = await readFile(new URL(page, import.meta.url), 'utf8');
    assert.match(html, /<a\b[^>]*\bid="support-tracking-link"[^>]*\breferrerpolicy="no-referrer"/);
    assert.match(html, /Save the private link before you close/);
    const { submit, sent, pending } = await fixture();
    const submitted = submit();
    pending[0].respond('test');
    await submitted;
    assert.equal(sent.length, 1);
    assert.equal(sent[0].referrerPolicy, 'no-referrer');
    assert.doesNotMatch(sent[0].body, /private|website/);
    const ticket = JSON.parse(sent[0].body);
    assert.equal(ticket.category, product === 'ninebelow' ? 'privacy' : 'general');
    assert.equal(ticket.subject, product === 'ninebelow' ? 'Nine Below account deletion request' : '');
  });

  test(product + ' clears the completed case and draft across all exit paths', async () => {
    for (const exit of ['[data-support-close]', '[data-support-new]', 'cancel', 'close', 'pagehide', 'click']) {
      const { form, submit, pending, dialog, handlers, link, reference, success } = await fixture();
      form.elements.message.value = 'private details';
      const submitted = submit();
      pending[0].respond('first');
      await submitted;
      assert.equal(form.elements.message.value, '');
      assert.equal(link.href, '/ticket#first');
      assert.equal(success.hidden, false);
      if (exit === 'close') dialog.close();
      handlers[exit]({ target: dialog });
      if (exit === 'cancel') dialog.close();
      if (exit !== '[data-support-new]') handlers['[data-support-open]']();
      assert.equal(link.href, '/support/ticket');
      assert.equal(reference.textContent, '');
      assert.equal(success.hidden, true);
      assert.equal(form.hidden, false);
    }
  });

  test(product + ' keeps a failed draft only while the form remains open', async () => {
    const { submit, pending, form, button, handlers, status } = await fixture();
    form.elements.message.value = 'try again';
    const first = submit();
    pending[0].reject(new Error('offline'));
    await first;
    assert.equal(form.elements.message.value, 'try again');
    assert.equal(button.disabled, false);
    assert.ok(status.textContent);
    handlers['[data-support-close]']();
    assert.equal(status.textContent, '');
    assert.equal(form.elements.message.value, '');
  });

  test(product + ' closed requests cannot update a new form or re-enable its submit button', async () => {
    for (const fail of [false, true]) {
      const { submit, pending, form, button, handlers, link, status } = await fixture();
      form.elements.message.value = 'old';
      const first = submit();
      await submit();
      assert.equal(pending.length, 1);
      handlers['[data-support-close]']();
      handlers['[data-support-open]']();
      assert.equal(form.elements.message.value, '');
      form.elements.message.value = 'new';
      const second = submit();
      handlers.close(); // Queued native close from the previous dialog.
      if (fail) pending[0].reject(new Error('old failure'));
      else pending[0].respond('old');
      await first;
      assert.equal(button.disabled, true);
      assert.equal(link.href, '/support/ticket');
      assert.equal(form.elements.message.value, 'new');
      assert.match(status.textContent, /Keep this window open/);
      pending[1].respond('new');
      await second;
      assert.equal(link.href, '/ticket#new');
      assert.equal(button.disabled, false);
    }
  });
}
