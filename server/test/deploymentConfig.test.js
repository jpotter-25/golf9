import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import defineProject, { partial } from '../../.railway/railway.ts';

const project = await defineProject();
const [config] = project.resources;

test('Railway manages only the game and its journal, without owning variables or Postgres', () => {
  assert.equal(partial, 'NineBelow');
  assert.equal(project.variables.managed, false);
  assert.deepEqual(project.resources.map(resource => resource.address), ['service.NineBelow', 'volume.ninebelow-privacy-journal']);
  assert.deepEqual(config.volumeAttachments, {
    'ninebelow-privacy-journal': {
      volume: project.resources[1].address,
      mountPath: '/ninebelow-journal',
      volumeConfig: { region: 'sfo', sizeMB: 1024 },
    },
  });
  assert.equal(config.source.branch, 'main');
  assert.equal(config.source.repo, 'jpotter-25/golf9');
  assert.equal(config.source.checkSuites, true);
  assert.deepEqual(config.deploy.multiRegionConfig, { sfo: { numReplicas: 1 } });
  assert.equal(config.networking.privateNetworkEndpoint, 'golf9');
  assert.deepEqual(Object.keys(config.networking.customDomains), ['ninebelow.potterwell.com']);
});

test('Railway preserves the writer handoff probe, drain time and restart policy', () => {
  assert.equal(config.deploy.startCommand, 'npm --prefix server start');
  assert.equal(config.deploy.healthcheckPath, '/health');
  assert.equal(config.deploy.healthcheckTimeout, 300);
  assert.equal(config.deploy.overlapSeconds, 0);
  assert.equal(config.deploy.drainingSeconds, 2);
  assert.equal(config.deploy.restartPolicyType, 'ON_FAILURE');
  assert.equal(config.deploy.restartPolicyMaxRetries, 10);
});

test('Railway builds the browser game using locked server and client dependencies', async () => {
  assert.equal(config.build.builder, 'RAILPACK');
  const rootPackage = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(config.build.buildCommand, 'npm run build');
  assert.equal(rootPackage.engines.node, '22.x');
  assert.match(rootPackage.scripts.build, /npm --prefix server ci --omit=dev/);
  assert.match(rootPackage.scripts.build, /npm --prefix client ci --include=dev/);
  assert.match(rootPackage.scripts.build, /npm run build:web/);
  const script = await readFile(new URL('../../scripts/build-web.mjs', import.meta.url), 'utf8');
  assert.match(script, /EXPO_NO_DOTENV: '1'/);
  assert.doesNotMatch(script, /--source-maps/);
});
