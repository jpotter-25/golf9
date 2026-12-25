const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('Expo extracts its bundled native template for both platforms', async t => {
  const fromExpo = createRequire(require.resolve('expo/package.json'));
  const bin = fromExpo.resolve('@expo/cli');
  const { extractLocalNpmTarballAsync } = require(path.resolve(path.dirname(bin), '../src/utils/npm'));
  const file = require.resolve('expo/template.tgz');
  const cwd = mkdtempSync(path.join(tmpdir(), 'ninebelow-template-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const digest = await extractLocalNpmTarballAsync(file, { cwd, name: 'Nine Below', checksumAlgorithm: 'sha256' });
  assert.equal(digest, createHash('sha256').update(readFileSync(file)).digest('hex'));
  for (const entry of ['ios/NineBelow.xcodeproj/project.pbxproj', 'android/app/build.gradle',
    'android/gradlew', 'ios/Podfile', '.gitignore']) {
    assert.ok(existsSync(path.join(cwd, entry)), entry);
  }
});
