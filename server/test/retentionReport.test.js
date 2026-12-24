import test from 'node:test';
import assert from 'node:assert/strict';
import { retentionReport } from '../retentionReport.js';

test('report cannot mutate records or disclose identifiers, even with an enforcement flag', () => {
  const at = Date.UTC(2026, 11, 1);
  const old = Date.UTC(2025, 2, 1);
  const id = 'sensitive-id';
  const state = {
    admin: {
      adminAudit: [{ createdAt: old, auditId: id, entryHash: 'hash', previousHash: '' }],
      supportTickets: [{ ticketId: id, deviceHash: id, createdAt: old }],
    },
    users: new Map([[id, { knownDevices: [{ lastSeenAt: old }], pushNotifications: { lastKeys: { turn: id } } }]]),
    clubs: new Map(),
    results: [{ resultId: id, matchType: 'casual', completedAt: old }],
    early: { signups: [{ createdAt: old, attribution: { source: id }, consentHistory: [{ ipHash: id, at: old }] }] },
    mail: [{ mailId: id, createdAt: old, attachments: [{}] }],
  };
  const original = structuredClone(state);
  for (const mode of ['report', 'enforce', 'invalid']) {
    const report = retentionReport(state, at, { PRIVACY_RETENTION_MODE: mode });
    assert.equal(report.mode, mode === 'report' ? 'report' : 'blocked');
    assert.equal(report.eligible, 7);
    assert.deepEqual(report.review, { openCases: 1, unclaimed: 1 });
    assert.ok(!JSON.stringify(report).includes(id));
    assert.deepEqual(state, original);
  }
  const hold = { type: 'result', id, purpose: 'fixture', custodian: 'test', expiresAt: at + 2, reviewAt: at + 1 };
  const held = retentionReport(state, at, { PRIVACY_RETENTION_HOLDS: JSON.stringify([hold]) });
  assert.equal(held.eligible, 6);
  assert.equal(held.holds, 1);
  assert.equal(retentionReport(state, at, { PRIVACY_RETENTION_HOLDS: '{' }).mode, 'blocked');
  assert.deepEqual(state, original);
});
