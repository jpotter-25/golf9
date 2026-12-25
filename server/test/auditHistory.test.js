import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createWithdrawalJournal } from '../withdrawalJournal.js';
import { retentionReport } from '../retentionReport.js';

const at = Date.parse('2026-12-25T04:40:00Z');
const key = i => i.toString(16).padStart(64, '0');
const row = (i, parent) => ({
  auditId: 'fixture-' + i, createdAt: at - 86400000 + i,
  previousHash: parent ? key(parent) : '', entryHash: key(i), details: { sample: 'private', i },
});
function fixture() {
  // 14 extra leaves off three ancestors, with 300 as the latest tip.
  return Array.from({ length: 300 }, (_, n) => {
    const i = n + 1;
    return row(i, i >= 286 && i < 300 ? (i % 3) + 1 : i === 300 ? 285 : i - 1);
  });
}
const report = (rows, auditJournal) => retentionReport({
  admin: { adminAudit: rows }, auditJournal, users: new Map(), clubs: new Map(),
  results: [], early: {}, mail: [],
}, at + 800 * 86400000, {});

test('preserve the fork, pin only the reviewed inventory and reject later changes', t => {
  t.mock.method(Date, 'now', () => at);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-review-'));
  const env = { PRIVACY_JOURNAL_DIR: dir, SERVER_TOKEN_SECRET: 'fixture' };
  fs.writeFileSync(path.join(dir, '.ninebelow-journal-v1'), '');
  const open = () => {
    const j = createWithdrawalJournal(env);
    j.maintain(at);
    return j;
  };
  const rows = fixture();
  const before = structuredClone(rows);
  assert.equal(report(rows, open()).review.auditChain, 1);
  const initial = report(rows, open());
  assert.deepEqual(initial.legacyAudit, { status: 'Baseline recorded', entries: 300, branches: 3, leaves: 15 });
  assert.deepEqual(rows, before);
  assert.doesNotMatch(JSON.stringify(initial), /fixture|private/);
  const journal = open();
  const tail = { ...row(301, 300), createdAt: at };
  rows.reverse();
  rows[0].details = { i: 300, sample: 'private' };
  const ok = report([...rows, tail], journal);
  assert.equal(ok.legacyAudit.status, 'Baseline matched');
  assert.equal(ok.review.auditChain, undefined);
  assert.equal(ok.changes.audit, undefined);
  for (const invalid of [
    rows.slice(1), [...rows, { ...tail, previousHash: key(299) }],
    [...rows, tail, { ...tail, auditId: 'another', entryHash: key(302) }],
    ...[{ previousHash: key(300) }, { previousHash: key(800) }, { details: {} },
      { entryHash: key(299) }, { auditId: 'fixture-299' }].map(change => [{ ...rows[0], ...change }, ...rows.slice(1)]),
  ]) assert.equal(report(invalid, journal).review.auditChain, 1);
  const file = path.join(dir, '.ninebelow-audit-20261224-v1');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /fixture|private/);
  fs.unlinkSync(file);
  assert.equal(report(rows, journal).review.auditChain, 1);
  t.mock.method(Date, 'now', () => at + 86400000);
  assert.equal(report(rows, open()).review.auditChain, 1);
  for (const name of ['.ninebelow-journal-v1', '.ninebelow-witness-v1']) fs.unlinkSync(path.join(dir, name));
  fs.rmdirSync(dir);
});
