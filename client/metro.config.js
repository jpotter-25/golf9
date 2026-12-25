const path = require('path');
const { createHash } = require('node:crypto');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '..');

const config = getDefaultConfig(projectRoot);

// Babel inlines these values. Never reuse a transform from another build profile.
const publicEnv = Object.keys(process.env)
  .filter(key => key.startsWith('EXPO_PUBLIC_'))
  .sort()
  .map(key => [key, process.env[key]]);
const envKey = createHash('sha256').update(JSON.stringify(publicEnv)).digest('hex');
config.cacheVersion = `${config.cacheVersion}:${envKey}`;

config.watchFolders = [
  ...config.watchFolders,
  path.resolve(workspaceRoot, 'shared'),
];

config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
];

module.exports = config;
