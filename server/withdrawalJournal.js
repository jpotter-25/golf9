import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { persistentCredentialVerifier } from './securityTokens.js';

const DAY = 86400000;
const filename = /^withdrawals-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const kinds = new Set(['player', 'withdrawal', 'signup']);
const dayOf = at => new Date(at).toISOString().slice(0, 10);
export function recoveryReference(kind, id, env) {
  if (!kinds.has(kind) || !id) throw new Error('Invalid recovery subject');
  return persistentCredentialVerifier(id, 'restore-' + kind, env);
}

// Separate from the writer's database. Never silently create a missing
// mount or follow a symlink. The operator provisions a private directory
// and an empty .ninebelow-journal-v1 marker outside the snapshot set.
export function createWithdrawalJournal(env = process.env, prepare = null) {
  const dir = env.PRIVACY_JOURNAL_DIR;
  const days = Number(env.PRIVACY_OLDEST_BACKUP_DAYS);
  const enabled = !!dir;
  // A duration alone cannot cover manual snapshots without an expiry. A
  // fixed lower bound may be advanced only after another backup inventory.
  const floor = env.PRIVACY_BACKUP_FLOOR_UTC;
  let failed = false;
  let verified = false;
  let lastVerifiedAt = null;
  let bounded = false;
  let continuity = 'unverified';
  let canInitialize = !prepare;
  let auditObserved = false;
  let prepared = false;
  const pending = new Map();
  function check() {
    if (prepare && !prepared) {
      canInitialize = prepare();
      prepared = true;
    }
    if (!path.isAbsolute(dir) || !fs.lstatSync(dir).isDirectory()) throw new Error('Independent journal unavailable');
    const marker = fs.lstatSync(path.join(dir, '.ninebelow-journal-v1'));
    if (!marker.isFile() || marker.size !== 0 || marker.nlink !== 1) {
      throw new Error('Independent journal unavailable');
    }
  }
  function witness(initialize = false) {
    check();
    const file = path.join(dir, '.ninebelow-witness-v1');
    const keyCheck = persistentCredentialVerifier('journal-key-check', 'restore-witness', env);
    if (initialize && canInitialize && !fs.existsSync(file) && !fs.readdirSync(dir).some(name => filename.test(name))) {
      fs.writeFileSync(file, keyCheck, { flag: 'wx', mode: 0o600, flush: true });
      continuity = 'initialized';
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== keyCheck.length || fs.readFileSync(file, 'utf8') !== keyCheck) {
      throw new Error('Journal verification failed');
    }
    canInitialize = false;
    if (continuity === 'unverified') continuity = 'reopened';
  }
  function files() {
    check();
    return fs.readdirSync(dir).filter(name => filename.test(name)).map(name => {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw new Error('Invalid journal entry');
      return { file, day: filename.exec(name)[1] };
    });
  }
  function flush() {
    if (!enabled) return;
    try {
      witness(true);
      for (const [key, event] of pending) {
        const file = path.join(dir, 'withdrawals-' + dayOf(event.at) + '.jsonl');
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid journal entry');
        fs.appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600, flush: true });
        pending.delete(key);
      }
    } catch {
      failed = true; // Never block a user's deletion or opt-out on secondary storage.
    }
  }
  function record(kind, id, at) {
    if (!enabled) return;
    let ref;
    try { ref = recoveryReference(kind, id, env); }
    catch { failed = true; return; }
    pending.set(ref, { kind, ref, at });
    flush();
  }
  function maintain(at) {
    if (!enabled) return;
    failed = false;
    verified = false;
    flush();
    if (failed) return;
    try {
      read(); // Reject malformed evidence before considering any file for expiry.
      // Being able to read yesterday's witness does not prove that today's
      // mount accepts new files (read-only remount, permissions, quota).
      const nonce = randomUUID();
      const probe = path.join(dir, '.ninebelow-probe-' + nonce);
      fs.writeFileSync(probe, nonce, { flag: 'wx', mode: 0o600, flush: true });
      try {
        if (fs.readFileSync(probe, 'utf8') !== nonce) throw new Error('Journal write check failed');
      } finally {
        fs.unlinkSync(probe);
      }
      const first = Date.parse(floor);
      bounded = Number.isSafeInteger(days) && days >= 35 && Number.isSafeInteger(first)
        && first > 0 && first <= at && dayOf(first) === floor;
      verified = true;
      lastVerifiedAt = at;
      if (!bounded || env.PRIVACY_RETENTION_MODE !== 'enforce' || env.PRIVACY_JOURNAL_PRUNE !== '1') return;
      const cutoff = dayOf(Math.min(first, at - days * DAY) - 7 * DAY);
      for (const { file, day } of files()) {
        if (day < cutoff && dayOf(Date.parse(day)) === day) fs.unlinkSync(file);
      }
    } catch { failed = true; }
  }
  function status() {
    if (!enabled) return 'Not configured';
    if (failed) return 'Review required';
    if (!verified) return 'Pending';
    return bounded ? 'Configured' : 'Backup hold';
  }
  function read(comparisonEnv = env) {
    if (!enabled || failed) throw new Error('Journal unavailable');
    witness();
    if (persistentCredentialVerifier('journal-key-check', 'restore-witness', comparisonEnv)
        !== persistentCredentialVerifier('journal-key-check', 'restore-witness', env)) {
      throw new Error('Restore key mismatch');
    }
    const rows = [];
    for (const { file, day } of files()) {
      const contents = fs.readFileSync(file, 'utf8');
      if (!contents.endsWith('\n')) throw new Error('Truncated journal entry');
      for (const line of contents.slice(0, -1).split('\n')) {
        const row = JSON.parse(line);
        if (!kinds.has(row.kind) || !/^v1:[\w-]{43}$/.test(row.ref)
            || !Number.isSafeInteger(row.at) || dayOf(row.at) !== day) throw new Error('Invalid journal entry');
        rows.push({ kind: row.kind, ref: row.ref, at: row.at });
      }
    }
    return rows;
  }
  function verifyLegacyAudit(snapshot) {
    if (!verified || failed || continuity !== 'reopened') throw new Error('Journal not verified');
    witness();
    const file = path.join(dir, '.ninebelow-audit-20261224-v1');
    const digest = persistentCredentialVerifier(snapshot, 'legacy-audit-20261224', env);
    // One-time rollout window. A later missing marker requires investigation.
    const initialize = !fs.existsSync(file);
    if (initialize && !auditObserved && Date.now() < Date.parse('2026-12-25T06:00:00Z')) {
      fs.writeFileSync(file, digest, { flag: 'wx', mode: 0o600, flush: true });
    }
    auditObserved = true;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== digest.length
        || fs.readFileSync(file, 'utf8') !== digest) throw new Error('Legacy audit mismatch');
    return initialize ? 'Baseline recorded' : 'Baseline matched';
  }
  return { record, maintain, status, read, verifyLegacyAudit, continuity: () => continuity, lastVerifiedAt: () => lastVerifiedAt };
}

// Only bootstrap on a real Railway volume, never in an image layer. A prior
// records directory must have both its marker and keyed witness intact.
export const journalMount = '/ninebelow-journal';
export function mountedJournal(env = process.env) {
  const dir = path.join(journalMount, 'records');
  return createWithdrawalJournal({ ...env, PRIVACY_JOURNAL_DIR: dir, PRIVACY_JOURNAL_PRUNE: '0' }, () => {
    if (env.RAILWAY_VOLUME_MOUNT_PATH !== journalMount || !env.RAILWAY_VOLUME_NAME
      || !fs.lstatSync(journalMount).isDirectory()
      || !fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some(line => line.split(' ')[4] === journalMount)) {
      throw new Error('Expected journal volume not mounted');
    }
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) return false;
    if (fs.readdirSync(journalMount).some(name => name !== 'lost+found')) {
      throw new Error('Unrecognized journal volume');
    }
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, '.ninebelow-journal-v1'), '', { flag: 'wx', mode: 0o600, flush: true });
    return true;
  });
}
