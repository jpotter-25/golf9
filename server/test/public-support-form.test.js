import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

for (const [product, script] of [['ninebelow', '../product-public/support.js'], ['potterwell', '../../company-site/assets/support.js']]) {
  test(product + ' support omits private URLs and never auto-submits', async () => {
    const sent = [];
    let opened = false;
    let submit;
    const fields = { category: { value: 'general' }, subject: { value: '' } };
    const form = {
      elements: fields, reportValidity: () => true, querySelector: () => ({}),
      addEventListener(name, fn) { if (name === 'submit') submit = fn; },
    };
    const dialog = { showModal() { opened = true; }, addEventListener() {} };
    const document = {
      body: { dataset: { supportSource: product, supportEndpoint: '/support/public' } },
      querySelector: key => ({ '#support-form': form, '#support-dialog': dialog })[key] || { focus() {} },
      querySelectorAll: () => [],
    };
    runInNewContext(await readFile(new URL(script, import.meta.url), 'utf8'), {
      document, URLSearchParams,
      window: { location: new URL('https://example.org/?support=1&topic=deletion&code=private#private'), setTimeout() {} },
      FormData: class { entries() { return Object.entries(fields).map(([key, input]) => [key, input.value]); } },
      async fetch(endpoint, options) {
        sent.push(options);
        return { ok: true, json: async () => ({ reference: 'test', trackingUrl: '/ticket' }) };
      },
    });
    assert.equal(opened, true);
    assert.equal(sent.length, 0);
    await submit({ preventDefault() {} });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].referrerPolicy, 'no-referrer');
    assert.doesNotMatch(sent[0].body, /private|website/);
    const ticket = JSON.parse(sent[0].body);
    assert.equal(ticket.category, product === 'ninebelow' ? 'privacy' : 'general');
    assert.equal(ticket.subject, product === 'ninebelow' ? 'Nine Below account deletion request' : '');
  });
}
