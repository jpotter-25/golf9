const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const test = require('node:test');

test('the client lock has one runtime and one Metro toolchain', () => {
  const { packages } = require('../package-lock.json');
  for (const name of ['expo', 'react', 'react-native', '@expo/metro', 'metro']) {
    const copies = Object.keys(packages).filter(key => key.endsWith(`node_modules/${name}`));
    assert.equal(copies.length, 1, `Unexpected ${name} copies: ${copies.join(', ')}`);
  }
});

test('Expo and SVG consumers can still use the overridden APIs', () => {
  // Resolve from the consumer: legacy glob/minimatch versions coexist with Expo's.
  const expo = createRequire(require.resolve('expo/package.json'));
  const cli = createRequire(expo.resolve('@expo/cli'));
  const config = createRequire(expo.resolve('@expo/metro-config'));
  const svg = createRequire(require.resolve('react-native-svg/package.json'));

  assert.equal(typeof expo('@expo/metro/metro').runBuild, 'function');
  assert.equal(typeof cli('tar').extract, 'function');
  assert.equal(cli('minimatch').minimatch('images/card.png', 'images/*.png'), true);
  assert.deepEqual(cli('glob').globSync('package.json', { cwd: __dirname + '/..' }), ['package.json']);
  assert.equal(config('postcss').parse('.card {color: red}').first.selector, '.card');
  const select = svg('css-select').default;
  const path = { type: 'tag', name: 'path', attribs: {}, children: [] };
  assert.deepEqual(select('path', [path]), [path]);
});

test('Metro isolates inlined public values across QA and production exports', () => {
  const { readFileSync } = require('node:fs');
  const vm = require('node:vm');
  const source = readFileSync(require.resolve('../metro.config.js'), 'utf8');
  function version(env) {
    const module = {};
    vm.runInNewContext(source, {
      __dirname, module, process: { env },
      require: name => name === 'expo/metro-config'
        ? { getDefaultConfig: () => ({ cacheVersion: 'v1', watchFolders: [], resolver: {} }) }
        : require(name),
    });
    return module.exports.cacheVersion;
  }
  const prod = { EXPO_PUBLIC_APP_ENV: 'production', EXPO_PUBLIC_APP_TARGET: 'ios' };
  assert.notEqual(version(prod), version({ ...prod, EXPO_PUBLIC_APP_ENV: 'privacy-rehearsal' }));
  assert.notEqual(version(prod), version({ ...prod, EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: 'fixture' }));
  assert.equal(version(prod), version({ EXPO_PUBLIC_APP_TARGET: 'ios', ...prod, UNRELATED: 'ignored' }));
});
