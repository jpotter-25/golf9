import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const host = '127.0.0.1';
async function unusedPort() {
  const listener = createServer().listen(0, host);
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

export async function until(condition, description) {
  for (let n = 0; n < 120; n++) {
    if (await condition()) return;
    await delay(100);
  }
  throw new Error('Timed out: ' + description);
}

export async function isolatedServer(t, { mockSocial = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ninebelow-synthetic-'));
  const journal = await mkdtemp(join(tmpdir(), 'ninebelow-journal-test-'));
  await writeFile(join(journal, '.ninebelow-journal-v1'), '', { flag: 'wx' });
  async function cleanFixture() {
    assert.ok(!(await readdir(dir)).includes('auth-store.json'), 'Unexpected JSON persistence');
    if (!(await readdir(dir)).length) await rmdir(dir);
    const files = await readdir(journal);
    for (const file of files) {
      assert.match(file, /^(?:\.ninebelow-(?:journal|witness)-v1|withdrawals-\d{4}-\d{2}-\d{2}\.jsonl)$/);
    }
    for (const file of files) await unlink(join(journal, file));
    await rmdir(journal);
  }
  const database = await PGlite.create();
  const port = await unusedPort();
  const pg = new PGLiteSocketServer({ db: database, host, port, maxConnections: 6 });
  await pg.start();
  const appPort = await unusedPort();
  const url = 'http://' + host + ':' + appPort;
  const env = {
    SystemRoot: process.env.SystemRoot || '', TEMP: dir, TMP: dir,
    NODE_ENV: 'test', APP_ENV: 'development', PORT: String(appPort),
    PRIVACY_RETENTION_MODE: 'enforce',
    PRIVACY_JOURNAL_DIR: journal, PRIVACY_OLDEST_BACKUP_DAYS: '35',
    PRIVACY_BACKUP_FLOOR_UTC: '2026-08-06',
    CLIENT_ORIGINS: url, DATA_DIR: dir, SEED_ADMIN_ACCOUNT: '0',
    PUBLIC_API_URL: url, ADMIN_PUBLIC_URL: url, PUSH_TEST_MODE: '1',
    SOCIAL_AUTH_TEST_MODE: mockSocial ? '1' : '0', ADMIN_EMAIL_TEST_MODE: '1',
    EARLY_ACCESS_CAMPAIGN_EMAIL_ENABLED: '0',
    DATABASE_URL: 'postgresql://postgres@' + host + ':' + port + '/postgres',
    DATABASE_SSL: '0', DATABASE_POOL_SIZE: '2',
  };
  for (const key of ['SERVER_TOKEN_SECRET', 'EARLY_ACCESS_PII_KEY', 'EARLY_ACCESS_TOKEN_SECRET', 'ADMIN_MFA_ENCRYPTION_KEY']) {
    env[key] = randomBytes(32).toString('hex');
  }
  let child;
  let fallback = false;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    // Socket clients and direct fixture reads share one PGlite transaction.
    // A direct read can see DELETE before COMMIT. Killing the writer then
    // rolls it back, so don't treat that observation as a durable save.
    try {
      await until(() => !database.isInTransaction() && pg.getStats().queuedQueries === 0, 'fixture commit');
      if (child.exitCode !== null || child.signalCode) throw new Error('Fixture exited before shutdown');
    } finally {
      if (child.exitCode === null && !child.signalCode) {
        const exit = once(child, 'exit');
        child.kill();
        await exit;
      }
      await until(() => pg.getStats().activeConnections === 0 && !database.isInTransaction(), 'close pool');
    }
  }
  // Never inspect or remove a live writer's files. A failed file check in
  // an earlier after-hook can otherwise leave the listener and child running.
  t.after(async () => {
    try { await stop(); } finally {
      try { await pg.stop(); } finally { await database.close(); }
    }
    assert.ok(!fallback, 'Unexpected database fallback');
    await cleanFixture();
  });
  const request = (route, body, token, method = body ? 'POST' : 'GET') => fetch(url + route, {
    method, redirect: 'error', signal: AbortSignal.timeout(7000),
    headers: { 'Content-Type': 'application/json', 'X-Golf9-Build': '64',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body && JSON.stringify(body),
  });
  async function call(...args) {
    const response = await request(...args);
    assert.ok(response.ok, args[0] + ' HTTP ' + response.status);
    return response.json();
  }
  async function start() {
    child = spawn(process.execPath, ['--require', join(import.meta.dirname, 'loopback.cjs'), 'index.js'], {
      cwd: join(import.meta.dirname, '../../server'), env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', chunk => { if (/persistence failed|falling back/i.test(String(chunk))) fallback = true; });
    await until(async () => {
      assert.ok(!fallback && child.exitCode === null, 'Server startup failed or used JSON');
      return request('/health/ready').then(r => r.ok, () => false);
    }, 'database readiness');
  }
  return { start, stop, request, call, database, env, url };
}
