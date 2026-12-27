import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startBridge } from './native-bridge.mjs';

test('bridge rejects unexpected traffic and verifies a disposable lifecycle', { timeout: 60000 }, async t => {
  const { passed } = await startBridge(t);
  const host = 'http://127.0.0.1:39861';
  assert.equal((await fetch(host + '/__rehearsal/ready')).status, 403);
  assert.equal((await fetch(host + '/health', { method: 'HEAD' })).status, 403);
  for (const [platform, build] of [['ios', 12], ['android', 68]]) {
    const headers = {
      'x-golf9-platform': platform, 'x-golf9-build': String(build), 'x-golf9-channel': 'playtest',
      'content-type': 'application/json', 'x-golf9-device-id': 'install-' + randomUUID(),
    };
    const call = async (path, body, token, method = body ? 'POST' : 'GET', expected) => {
      const response = await fetch(host + path, {
        headers: token ? { ...headers, authorization: 'Bearer ' + token } : headers,
        body: body && JSON.stringify(body), method,
      });
      if (expected) assert.equal(response.status, expected, path);
      else assert.ok(response.ok, path + ' ' + response.status);
      return response;
    };
    assert.equal(await (await call('/__rehearsal/ready')).text(), 'ninebelow:synthetic:v1');
    const health = await call('/health', null, null, 'HEAD', 200);
    assert.equal(health.headers.get('content-type'), 'application/json');
    await call('/health', null, 'synthetic', 'HEAD', 409);
    await call('/__rehearsal/complete', {}, null, 'POST', 409);
    await call('/admin', null, null, 'GET', 409);
    await call('/app/release-policy');
    await call('/app/availability');
    assert.equal((await (await call('/auth/config')).json()).inviteRequired, false);
    const credentials = { displayName: 'QA' + randomUUID().slice(0, 8), password: 'Fixture9!' + randomUUID() };
    const created = await (await call('/auth/signup', credentials)).json();
    await call('/auth/me', undefined, created.token);
    await call('/support/tickets', { subject: 'Fixture', message: 'Synthetic privacy rehearsal' }, created.token);
    await call('/auth/logout', undefined, created.token, 'POST');
    const { token } = await (await call('/auth/login', credentials)).json();
    await call('/auth/account', { confirmation: 'DELETE', method: 'password', password: credentials.password }, token, 'DELETE');
    await call('/auth/me', undefined, token, 'GET', 401);
    await call('/__rehearsal/complete', {}, null, 'POST', 200);
    assert.ok(passed.has(platform));
  }
});
