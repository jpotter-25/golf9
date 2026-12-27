// Private simulator bridge. No public listener, production keys, browser clients or admin routes.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { isolatedServer, until } from './fixture.mjs';

const steps = [
  'GET /app/release-policy', 'GET /app/availability', 'GET /auth/config',
  'POST /auth/signup', 'GET /auth/me', 'POST /support/tickets', 'POST /auth/logout',
  'POST /auth/login', 'DELETE /auth/account', 'GET /auth/me',
];
const builds = { ios: '12', android: '68' };

export async function startBridge(t) {
  const { database, start, url } = await isolatedServer(t);
  await start();
  const runs = new Map();
  const passed = new Set();
  const rows = async table => (await database.query('SELECT data FROM golf9_' + table)).rows.map(row => row.data);

  async function handle(req, res) {
    const reply = (status, data = '') => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(data);
    };
    const platform = req.headers['x-golf9-platform'];
    if (!Object.hasOwn(builds, platform) || req.headers['x-golf9-build'] !== builds[platform]
        || req.headers['x-golf9-channel'] !== 'playtest' || req.headers.origin) return reply(403);
    const action = req.method + ' ' + req.url;
    // The native fallback can run after the app mounts. It must not advance
    // or reset the lifecycle, or carry player credentials.
    if (action === 'HEAD /health' && !req.headers.authorization) return reply(200);
    if (action === 'GET /__rehearsal/ready') {
      runs.set(platform, { step: 0 });
      console.log(platform, builds[platform], 'connected');
      return reply(200, 'ninebelow:synthetic:v1');
    }
    const run = runs.get(platform);
    if (!run) return reply(409);
    if (action === 'POST /__rehearsal/complete' && run.step === steps.length) {
      await until(async () => !(await rows('users')).some(row => row.userId === run.id)
        && !(await rows('sessions')).some(row => row.userId === run.id)
        && !(await rows('support_tickets')).some(row => row.userId === run.id || row.ticketId === run.ticket)
        && (await rows('support_tickets')).filter(row => row.accountErased && !row.protectedPayloadEncrypted).length
          >= passed.size + 1, 'SQL erasure');
      passed.add(platform);
      console.log(platform, builds[platform], 'PASS: account, ticket, revoked session and storage');
      return reply(200, '{}');
    }
    // After the test the normal app may refresh its public policy on the login screen.
    const refresh = passed.has(platform) && run.step === steps.length && steps.slice(0, 3).includes(action);
    if (!refresh && action !== steps[run.step]) return reply(409);
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 8192) return reply(413);
    }
    const upstream = await fetch(url + req.url, {
      method: req.method, redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', ...Object.fromEntries(
        Object.entries(req.headers).filter(([k]) => k.startsWith('x-golf9-') || k === 'authorization')
      ) },
      body: body || undefined,
    });
    const data = await upstream.text();
    console.log(platform, action, upstream.status);
    if (refresh) return reply(upstream.status, data);
    if (run.step === steps.length - 1 ? upstream.status === 401 : upstream.ok) {
      if (action === 'POST /auth/signup') run.id = JSON.parse(data).user.userId;
      if (action === 'POST /support/tickets') {
        run.ticket = JSON.parse(data).ticket.ticketId;
        await until(async () => (await rows('support_tickets')).some(row =>
          row.userId === run.id && row.ticketId === run.ticket && row.protectedPayloadEncrypted
        ), 'encrypted ticket');
      }
      run.step++;
    }
    reply(upstream.status, data);
  }

  const listener = createServer((req, res) => {
    handle(req, res).catch(() => { res.writeHead(500); res.end(); });
  });
  listener.listen(39861, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => {
    listener.close(resolve);
    listener.closeAllConnections();
  }));
  return { passed, listener };
}
