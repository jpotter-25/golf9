// Expo SDK 54 passes a writable destination to pipeline. tar 8 instead consumes
// an input stream. Keep the patched tar dependency; retire this with SDK 54.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');

const fromExpo = createRequire(require.resolve('expo/package.json'));
const cli = fromExpo.resolve('@expo/cli');
const source = path.resolve(path.dirname(cli), '../src/utils/npm.js');
const code = fs.readFileSync(source, 'utf8');
const marker = '// Nine Below: tar 8 template input';
if (!code.includes(marker)) {
  const digest = createHash('sha256').update(code).digest('hex');
  if (digest !== '2d2e70e60b45b7a6f5e5ca8b950a7daa40ca2004632bedf77f1f78323d84ebc7') {
    throw new Error('Expo CLI changed: review and retire the SDK 54 template adapter before building.');
  }
  const start = code.indexOf('    const transformStream = new (_stream()).PassThrough();');
  const end = code.indexOf('        cwd,', start);
  if (start < 0 || end < 0) throw new Error('Unknown Expo template extractor');
  const adapter = `    ${marker}
    async function* input() {
        for await (const chunk of stream) {
            hash.update(chunk);
            yield chunk;
        }
    }
    await (0, _tar().extract)({
        input: input(),
`;
  fs.writeFileSync(source, code.slice(0, start) + adapter + code.slice(end)
    .replace('onentry:', 'onEntry:')
    .replace('}, fileList));', '}, fileList);'));
}
