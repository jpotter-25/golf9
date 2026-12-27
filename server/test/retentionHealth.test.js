import assert from 'node:assert/strict';
import test from 'node:test';
import { retentionHealth } from '../retentionHealth.js';

const at = Date.UTC(2026, 11, 27);
const job = { lastCompletedAt: at, nextAt: at + 86400000,
  privacy: { mode: 'report', eligible: 4, holds: 0, changes: { devices: 4 }, review: {} } };
const storage = (status, time = at) => ({ status: () => status, lastVerifiedAt: () => time });
const metrics = card => Object.fromEntries(card.metrics.map(m => [m.label, m.value]));

test('unresolved match classification is visible separately from due actions and protected rewards', () => {
  const privacy = { ...job.privacy, review: { unknownMatchType: 1, unknownSeason: 2, unclaimed: 3 } };
  const card = retentionHealth({ ...job, privacy }, storage('Configured'), 0, at, true);
  assert.equal(card.status, 'warning');
  assert.match(card.summary, /Match history needs review/);
  assert.equal(metrics(card)['Eligible at last scan'], '4');
  assert.equal(metrics(card)['Review: missing season'], '2');
  assert.equal(metrics(card)['Review: unknown match type'], '1');
  assert.equal(metrics(card)['Review: unclaimed rewards'], '3');
  assert.match(card.guidance.join(' '), /Preserve/);
  const protectedOnly = { ...job.privacy, review: { unclaimed: 3 } };
  assert.equal(retentionHealth({ ...job, privacy: protectedOnly }, storage('Configured'), 0, at, true).status, 'healthy');
});

test('backup hold distinguishes a successful journal probe from cutoff and record holds', () => {
  const card = retentionHealth(job, storage('Backup hold'), 0, at, true);
  assert.equal(card.status, 'warning');
  assert.match(card.summary, /Backup hold/);
  assert.match(card.guidance.join(' '), /Preserve the journal/);
  const m = metrics(card);
  assert.equal(m['Journal storage check'], 'Passed');
  assert.equal(m['Active retention holds'], '0');
  assert.equal(m['Due: devices'], '4');
  assert.equal(m['Next scan due (UTC)'], '2026-12-28T00:00:00.000Z');
  assert.equal(retentionHealth(job, storage('Configured'), 0, at, true).status, 'healthy');
});

test('last successful probe never hides later journal failures or overdue scans', () => {
  const card = retentionHealth(job, storage('Review required'), 0, at + 1, true);
  assert.equal(metrics(card)['Journal storage check'], 'Review required');
  assert.equal(metrics(card)['Last successful probe (UTC)'], new Date(at).toISOString());
  assert.equal(retentionHealth(job, storage('Not configured', null), 0, at, true).status, 'warning');
  const stale = retentionHealth(job, storage('Configured'), 0, job.nextAt + 60001, true);
  assert.match(stale.summary, /Journal check overdue.*Retention check overdue/);
  assert.equal(metrics(stale).Retention, 'Overdue');
});

test('simultaneous retry, audit and hold errors keep all reasons and never imply zero holds', () => {
  const card = retentionHealth({ retry: true, nextAt: at, privacy: { mode: 'blocked', eligible: null,
    holds: null, review: { holdConfiguration: 1, auditChain: 1 } } }, storage('Backup hold'), 0, at, true);
  assert.equal(metrics(card)['Active retention holds'], 'Unavailable');
  assert.equal(metrics(card)['Eligible at last scan'], 'Unavailable');
  assert.equal(metrics(card)['Retry due (UTC)'], new Date(at).toISOString());
  assert.match(card.summary, /Audit history.*retry pending.*Counts unavailable.*Backup hold/);
});
