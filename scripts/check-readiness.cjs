'use strict';
// Node 22. Confirm failures before notifying. No access to app secrets or player data.
// /health is for deployments and can start a writer handoff. Never use it here.
const endpoint = 'https://ninebelow.potterwell.com/health/ready';

async function observe(request = fetch) {
  try {
    const response = await request(endpoint, {
      redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000),
    });
    if (response.status !== 200) return 'http-' + response.status;
    const data = await response.json();
    return data?.ok === true && data?.ready === true ? 'ready' : 'not-ready';
  } catch (error) {
    if (error?.name === 'TimeoutError') return 'timeout';
    if (error instanceof SyntaxError) return 'invalid-json';
    return 'request-failed';
  }
}

async function selfTest() {
  const assert = require('node:assert/strict');
  const good = { ok: true, ready: true };
  const cases = [
    [() => Response.json(good), 'ready'],
    [() => Response.json(good, { status: 503 }), 'http-503'],
    [() => Response.json({ ok: true }), 'not-ready'],
    [() => Response.json({ ok: false, ready: true }), 'not-ready'],
    [() => Response.json({ ok: true, ready: false }), 'not-ready'],
    [() => Response.json({ ok: true, ready: 'true' }), 'not-ready'],
    [() => new Response('<html>'), 'invalid-json'],
    [() => { throw new DOMException('test', 'TimeoutError'); }, 'timeout'],
    [() => { throw new Error('private detail'); }, 'request-failed'],
  ];
  for (const [reply, expected] of cases) {
    let attempts = 0;
    const result = await observe((url, options) => {
      attempts++;
      assert.equal(url, 'https://ninebelow.potterwell.com/health/ready');
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      assert.ok(options.signal instanceof AbortSignal);
      return reply();
    });
    assert.equal(attempts, 1);
    assert.equal(result, expected);
  }
  for (const [inputs, expected, waits] of [
    [['ready'], 'ready', 0],
    [['http-503', 'ready'], 'ready', 1],
    [['timeout', 'not-ready'], 'not-ready', 1],
  ]) {
    let delays = 0;
    assert.equal(await confirm(() => inputs.shift(), () => delays++), expected);
    assert.equal(delays, waits);
    assert.equal(inputs.length, 0);
  }
  console.log('Offline readiness checks passed: ' + (cases.length + 3));
}

async function confirm(read = observe, delay = () => new Promise(resolve => setTimeout(resolve, 30000))) {
  const first = await read();
  if (first === 'ready') return first;
  await delay();
  return read();
}

async function main(args) {
  if (args.length === 1 && args[0] === '--self-test') return selfTest();
  if (args.length) throw new Error('Unexpected arguments');
  const status = await confirm();
  console.log(new Date().toISOString(), 'Nine Below', status);
  if (status !== 'ready') process.exitCode = 1;
}
main(process.argv.slice(2)).catch(() => {
  console.error('Check setup or self-test failed.');
  process.exitCode = 2;
});
