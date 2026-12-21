const assert = require('node:assert/strict');
const test = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { compile } = require('./helpers/topBarFixture.cjs');
const { validateFirebase } = require('../scripts/check-firebase.cjs');

test('builds use only an Android Firebase file for the registered app', () => {
  const source = readFileSync(join(__dirname, '../app.config.js'), 'utf8');
  const config = platform => {
    const module = {};
    const env = { EAS_BUILD_PLATFORM: platform, GOOGLE_SERVICES_JSON: '/builder/config.json',
      EXPO_PUBLIC_FACEBOOK_APP_ID: 'fake', EXPO_PUBLIC_FACEBOOK_CLIENT_TOKEN: 'fake' };
    vm.runInNewContext(source, { module, process: { env } });
    return module.exports.expo;
  };
  const android = config('android');
  assert.equal(android.android.googleServicesFile, '/builder/config.json');
  assert.equal(config('ios').android.googleServicesFile, undefined);
  assert.ok(android.plugins.includes('expo-notifications'));
  const client = { client_info: { mobilesdk_app_id: '1:480561997054:android:test',
    android_client_info: { package_name: android.android.package } }, api_key: [{ current_key: 'fixture' }] };
  const firebase = { project_info: { project_id: 'nine-below', project_number: '480561997054' }, client: [client] };
  validateFirebase(firebase);
  assert.throws(() => validateFirebase({ ...firebase, type: 'service_account' }), /service account/);
  assert.throws(() => validateFirebase({ ...firebase, project_info: {} }), /project/);
  assert.throws(() => validateFirebase({ ...firebase, client: [] }), /Android client/);
  client.client_info.android_client_info.package_name = 'com.golf9.app';
  assert.throws(() => validateFirebase(firebase), /Android client/);
});

function fixture(platform, permission = 'granted', options = {}) {
  const calls = [];
  const api = compile('src/services/pushNotifications.ts', {
    'expo-constants': { easConfig: { projectId: 'project' } },
    'react-native': { Platform: { OS: platform } },
    'expo-notifications': {
      AndroidImportance: { HIGH: 4 },
      setNotificationHandler() {},
      async setNotificationChannelAsync(id) { calls.push(id); },
      async getPermissionsAsync() { calls.push('check'); return { status: permission, canAskAgain: true }; },
      async requestPermissionsAsync() { calls.push('ask'); return { status: 'granted' }; },
      async getExpoPushTokenAsync({ projectId }) {
        calls.push(projectId);
        return { data: await (options.token || 'test-token') };
      },
    },
    './api': {
      async registerPushToken(auth, body) {
        calls.push(['register', auth, body.platform, body.expoPushToken, body.deviceId]);
        await options.write;
      },
      async unregisterPushToken(auth, body) { calls.push(['remove', auth, body.deviceId]); },
    },
    '../utils/logger': { logError: message => calls.push(message) },
    '../utils/deviceIdentity': { getInstallId: async () => 'install' },
  });
  return { api, calls };
}

test('Android creates its server-targeted channel before asking permission', async () => {
  const { api, calls } = fixture('android', 'undetermined');
  assert.equal((await api.registerPushNotifications('player')).status, 'registered');
  assert.deepEqual(calls, ['game-alerts', 'check', 'ask', 'project', ['register', 'player', 'android', 'test-token', 'install']]);
});

test('denial removes the old registration without repeated prompts; iOS skips Android channels', async () => {
  const denied = fixture('android', 'denied');
  assert.equal((await denied.api.registerPushNotifications('player')).status, 'denied');
  assert.deepEqual(denied.calls, ['game-alerts', 'check', ['remove', 'player', 'install']]);
  const ios = fixture('ios');
  await ios.api.registerPushNotifications('player');
  assert.deepEqual(ios.calls, ['check', 'project', ['register', 'player', 'ios', 'test-token', 'install']]);
});

test('late Expo responses cannot re-register a signed-out account', async () => {
  const token = Promise.withResolvers();
  const { api, calls } = fixture('android', 'granted', { token: token.promise });
  const register = api.registerPushNotifications('old');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.includes('project'));
  await api.unregisterPushNotifications('old');
  token.resolve('late');
  assert.equal((await register).status, 'cancelled');
  assert.deepEqual(calls.at(-1), ['remove', 'old', 'install']);
});

test('foreground sync skips identical writes; a different account registers even on the same phone', async () => {
  for (const permission of ['granted', 'denied']) {
    const { api, calls } = fixture('android', permission);
    for (const user of ['first', 'first', 'second']) await api.registerPushNotifications(user);
    assert.deepEqual(calls.filter(Array.isArray).map(call => call[1]), ['first', 'second']);
  }
});

test('logout waits for a registration already in flight before removing the device', async () => {
  const write = Promise.withResolvers();
  const { api, calls } = fixture('android', 'granted', { write: write.promise });
  const register = api.registerPushNotifications('old');
  await new Promise(resolve => setImmediate(resolve));
  const logout = api.unregisterPushNotifications('old');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.at(-1)[0], 'register');
  write.resolve();
  await Promise.all([register, logout]);
  assert.equal(calls.at(-1)[0], 'remove');
});

test('native install ID and alert opt-out survive a cold start', () => {
  const storage = new Map();
  const deps = {
    'react-native': { Platform: { OS: 'android' } },
    'expo-crypto': { randomUUID: () => 'unique' },
    'expo-secure-store': { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  };
  const identity = () => compile('src/utils/deviceIdentity.ts', deps).getInstallIdSync();
  const prefs = () => compile('src/services/preferences.ts', deps);
  const original = identity();
  assert.equal(original, 'install-unique');
  deps['expo-crypto'].randomUUID = () => 'different';
  prefs().setGameplayPreferences({ turnAlerts: false });
  assert.equal(identity(), original);
  assert.equal(prefs().getGameplayPreferences().turnAlerts, false);
});
