import assert from 'node:assert/strict';
import test from 'node:test';
import { buildClubStandings } from '../clubStandings.js';
import { expireRoomChat, sweepPrivacy } from '../privacyRetention.js';
import { retentionReport } from '../retentionReport.js';
import { normalizeAdminStore, updateSupportTicket, writeAudit } from '../admin.js';

const at = Date.UTC(2028, 2, 1);
const day = 86400000;
const ago = n => at - n * day;
const enforce = { PRIVACY_RETENTION_MODE: 'enforce' };
function fixture() {
  return {
    admin: {}, early: {}, users: new Map(), clubs: new Map(),
    season: { id: 'current', startsAt: ago(75), endsAt: at + day },
    results: [], mail: [],
  };
}

test('extended retention defaults to counts only and fails closed on invalid or overdue holds', () => {
  const s = fixture();
  s.mail = [{ mailId: 'm', createdAt: ago(90), body: 'private-text' }];
  const before = structuredClone(s);
  const hold = { type: 'mail', id: 'm', custodian: 'ops', purpose: 'appeal', reviewAt: at + day, expiresAt: at + 40 * day };
  const report = sweepPrivacy(s, at, {});
  assert.equal(report.summary.mode, 'report');
  assert.equal(report.summary.eligible, 1);
  assert.ok(!JSON.stringify(report).includes('private-text'));
  for (const bad of ['broken', '{}', '[{}]', JSON.stringify([{ ...hold, reviewAt: at }])]) {
    assert.equal(sweepPrivacy(s, at, { ...enforce, PRIVACY_RETENTION_HOLDS: bad }).summary.mode, 'blocked');
  }
  const env = { ...enforce, PRIVACY_RETENTION_HOLDS: JSON.stringify([hold]) };
  assert.equal(sweepPrivacy(s, at, env).changed, false);
  assert.deepEqual(s, before);
  sweepPrivacy(s, hold.expiresAt, env);
  assert.deepEqual(s.mail, []);
});

test('malformed, ambiguous or overdue holds suppress misleading counts and never allow disposal', () => {
  const s = fixture();
  s.mail = [{ mailId: 'private-id', createdAt: ago(100) }];
  const hold = { type: 'mail', id: 'private-id', custodian: 'private-owner', purpose: 'private-review',
    reviewAt: at + day, expiresAt: at + 2 * day };
  const before = structuredClone(s);
  for (const raw of ['{', JSON.stringify([{ ...hold, id: ' private-id' }]),
    JSON.stringify([hold, { ...hold, reviewAt: at }])]) {
    const env = { ...enforce, PRIVACY_RETENTION_HOLDS: raw };
    const blocked = sweepPrivacy(s, at, env);
    assert.equal(blocked.changed, false);
    assert.deepEqual(blocked.summary, { mode: 'blocked', holds: null, eligible: null,
      changes: {}, review: { holdConfiguration: 1 } });
    assert.deepEqual(retentionReport(s, at, env), blocked.summary);
    assert.deepEqual(s, before);
    assert.doesNotMatch(JSON.stringify(blocked), /private-/);
  }
});

test('expire on exact boundaries without resetting slots, losing rewards or exposing contact data', () => {
  const s = fixture();
  s.admin.supportTickets = [
    { ticketId: '1', status: 'resolved', closedAt: ago(90), updatedAt: at, notes: ['private'] },
    { ticketId: '2', status: 'closed', closedAt: ago(90) + 1 },
    { ticketId: '3', status: 'open', createdAt: ago(30), deviceHash: 'legacy' },
    { ticketId: '4', accountErased: true, updatedAt: Date.UTC(2027, 2, 1) },
  ];
  s.admin.inviteCodes = [
    { inviteId: 'spent', maxUses: 1, uses: [{ userId: 'p', usedAt: ago(30) }] },
    { inviteId: 'open', maxUses: 2, uses: [{ userId: 'p', usedAt: ago(30), displayName: 'name' }] },
    { inviteId: 'expired', expiresAt: ago(30) },
    { inviteId: 'disabled', disabledAt: ago(30) },
  ];
  s.admin.bans = [{ expiresAt: ago(30) }, { revokedAt: ago(31) }, { createdAt: ago(91) }];
  s.mail = [{ createdAt: ago(90) }, { createdAt: ago(91), attachments: [1] },
    { createdAt: ago(91), attachments: [1], claimedAt: ago(4) }, { createdAt: ago(91), attachments: [1], expiresAt: at }];
  s.early.signups = [{ consentHistory: [{ type: 'submitted', at: ago(30), ipHash: 'old' }] }];
  const check = sweepPrivacy(s, at, enforce);
  assert.deepEqual(check.summary.review, { openCases: 1, activeBans: 1, unclaimed: 1 });
  assert.deepEqual(s.admin.supportTickets.map(t => t.ticketId), ['2', '3']);
  assert.equal(s.admin.supportTickets[1].deviceHash, null);
  assert.equal(s.admin.bans.length, 1);
  assert.equal(s.mail.length, 1);
  assert.equal(s.admin.inviteCodes.length, 1);
  assert.deepEqual(s.admin.inviteCodes[0].uses, [{ userId: 'expired', usedAt: ago(30), displayName: '' }]);
  assert.deepEqual(s.early.signups[0].consentHistory, [{ type: 'submitted', at: ago(30) }]);
  assert.equal(sweepPrivacy(s, at, enforce).changed, false);
});

test('no double-counted redaction and no automatic expiry for unclassified game history', () => {
  const s = fixture();
  s.admin.supportTickets = [{ ticketId: 'past', status: 'closed', updatedAt: ago(90), createdAt: ago(120), deviceHash: 'legacy' }];
  s.results = [
    { mode: 'solo' }, { mode: 'passplay' }, { mode: 'online', matchType: 'wager' },
    { mode: 'online' }, { matchType: 'future' }, { mode: 'solo', players: [{ ranked: { seasonId: 'prior' } }] },
  ].map((row, i) => ({ ...row, resultId: String(i), completedAt: ago(99) }));
  const report = sweepPrivacy(s, at, {}).summary;
  assert.deepEqual(report.changes, { cases: 1, matches: 3 });
  assert.equal(report.review.unknownMatchType, 3);
  assert.equal(report.eligible, 4);
  assert.equal(sweepPrivacy(s, at, enforce).summary.eligible, report.eligible);
  assert.deepEqual(s.results.map(r => r.resultId), ['3', '4', '5']);
});

test('only a new closure restarts the support clock', () => {
  const store = { supportTickets: [{ ticketId: 't', status: 'resolved', updatedAt: ago(2) }] };
  normalizeAdminStore(store);
  updateSupportTicket(store, 't', { status: 'closed' });
  assert.equal(store.supportTickets[0].closedAt, ago(2));
  updateSupportTicket(store, 't', { status: 'open' });
  assert.equal(store.supportTickets[0].closedAt, null);
  updateSupportTicket(store, 't', { status: 'resolved' });
  assert.ok(Math.abs(Date.now() - store.supportTickets[0].closedAt) < 10000);
});

test('ranked season close governs expiry, lifetime scores roll forward exactly once', () => {
  const s = fixture();
  const players = [
    { userId: 'a', won: true, clubIdAtMatchStart: 'club' },
    { userId: 'b', won: true, clubIdAtMatchStart: 'club', forfeited: true },
  ];
  s.clubs.set('club', {
    clubId: 'club', name: 'Synthetic', treasury: { donations: [{ createdAt: ago(366) }], balance: 88 },
    announcements: [{ id: 'a', createdAt: ago(90) }], prestige: { tier: 2, history: [{ purchasedAt: ago(366) }] },
  });
  const ranked = { mode: 'online', matchType: 'ranked', seasonId: 'historical', completedAt: ago(140), players };
  s.results = [
    { ...ranked, resultId: 'a', seasonEndsAt: ago(90) },
    { ...ranked, resultId: 'b', seasonEndsAt: ago(90) + 1 },
    { ...ranked, resultId: 'c' },
    { ...ranked, resultId: 'd', seasonId: 'extended', seasonEndsAt: ago(90) },
    { resultId: 'e', matchType: 'casual', completedAt: ago(90) },
    { resultId: 'f', mode: 'solo', completedAt: ago(90) + 1 },
  ];
  s.seasons = [{ id: 'extended', startsAt: ago(200), endsAt: ago(80) }];
  s.results[2].seasonId = 'unknown';
  const standings = () => ['all_time', 'seasonal', 'weekly'].map(period => buildClubStandings({ ...s, now: at, period }));
  const before = standings();
  const run = sweepPrivacy(s, at, enforce);
  assert.deepEqual(s.results.map(r => r.resultId), ['b', 'c', 'd', 'f']);
  assert.equal(run.summary.review.unknownSeason, 1);
  assert.deepEqual(standings(), before);
  assert.equal(sweepPrivacy(s, at, enforce).changed, false);
  assert.deepEqual(standings(), before);
  const club = s.clubs.get('club');
  assert.deepEqual(club.archivedStandings, { victories: 1, rankedResults: 2 });
  assert.equal(club.treasury.balance, 88);
  assert.equal(club.prestige.tier, 2);
  assert.deepEqual([club.treasury.donations, club.prestige.history, club.announcements], [[], [], []]);
});

test('reports predict notification key cleanup when the last token expires, without changing the outbox', () => {
  const s = fixture();
  for (const [id, dates] of [['expired', [ago(90)]], ['mixed', [ago(91), ago(90) + 1]], ['undated', [null]]]) {
    s.users.set(id, { pushNotifications: { tokens: dates.map(updatedAt => ({ updatedAt })), lastKeys: { turn: 'test' } } });
  }
  const before = structuredClone(s);
  const report = retentionReport(s, at, {});
  assert.deepEqual(report.changes, { tokens: 2, pushKeys: 1 });
  assert.deepEqual(sweepPrivacy(s, at, {}).summary, report);
  assert.deepEqual(s, before);
  assert.deepEqual(sweepPrivacy(s, at, enforce).summary.changes, report.changes);
  assert.deepEqual(s.users.get('expired').pushNotifications.lastKeys, {});
  for (const id of ['mixed', 'undated']) assert.equal(s.users.get(id).pushNotifications.lastKeys.turn, 'test');
});

test('device expiry, used challenges and transient chat do not delete inactive accounts', () => {
  const s = fixture();
  const player = {
    lastAuthenticatedAt: Date.UTC(2026, 2, 1), knownDevices: [{ lastSeenAt: ago(30) }],
    pushNotifications: { tokens: [{ updatedAt: ago(90) }], lastKeys: { turn: 't' } },
  };
  s.users.set('p', player);
  s.transactions = [{ status: 'consumed' }, { status: 'pending', expiresAt: at + 1 }];
  s.deletionRequests = [{ expiresAt: at }, { usedAt: ago(1) }];
  s.admin.adminRecoveryRequests = [{ usedAt: at }];
  const run = sweepPrivacy(s, at, enforce);
  assert.equal(run.summary.review.inactive, 1);
  assert.equal(s.users.size, 1);
  assert.deepEqual(player.pushNotifications, { tokens: [], lastKeys: {} });
  assert.deepEqual(player.knownDevices, []);
  assert.deepEqual(s.deletionRequests, []);
  assert.deepEqual(s.admin.adminRecoveryRequests, []);
  assert.equal(s.transactions.length, 1);
  const room = { chat: [{ createdAt: ago(1) }, { createdAt: ago(1) + 1 }] };
  expireRoomChat(room, at);
  assert.deepEqual(room.chat, [{ createdAt: ago(1) + 1 }]);
});

test('audit disposal stops at a hold, refuses a broken chain and preserves an empty-chain anchor', () => {
  const s = fixture();
  const audit = [
    { auditId: 'one', createdAt: ago(400), previousHash: '', entryHash: 'h1' },
    { auditId: 'two', createdAt: ago(390), previousHash: 'h1', entryHash: 'h2' },
  ];
  s.admin.adminAudit = structuredClone(audit);
  s.admin.adminAudit[1].previousHash = 'unrelated';
  assert.equal(sweepPrivacy(s, at, enforce).summary.review.auditChain, 1);
  assert.equal(s.admin.adminAudit.length, 2);
  s.admin.adminAudit = audit;
  const hold = { type: 'audit', id: 'two', custodian: 'ops', purpose: 'appeal', reviewAt: at + day, expiresAt: at + day };
  const run = sweepPrivacy(s, at, { ...enforce, PRIVACY_RETENTION_HOLDS: JSON.stringify([hold]) });
  assert.deepEqual(run.disposal.auditIds, ['one']);
  assert.equal(s.admin.auditAnchor, 'h1');
  sweepPrivacy(s, at, enforce);
  writeAudit(s.admin, { ip: 'synthetic', headers: { 'user-agent': 'synthetic' } }, null, 'after');
  assert.equal(s.admin.adminAudit[0].previousHash, 'h2');
  assert.ok(!JSON.stringify(s.admin.adminAudit).includes('synthetic'));
});
