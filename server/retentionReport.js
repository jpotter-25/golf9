import { reviewLegacyAudit } from './auditHistory.js';

const DAY = 86_400_000;
const valid = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
const classes = new Set(['case', 'ban', 'invite', 'audit', 'delivery', 'mail', 'result', 'announcement', 'clubLedger']);

function anniversary(time, years) {
  const d = new Date(time);
  const month = d.getUTCMonth();
  d.setUTCFullYear(d.getUTCFullYear() + years);
  if (d.getUTCMonth() !== month) d.setUTCDate(0); // Feb 29 → Feb 28
  return d.getTime();
}

function readHolds(raw, at) {
  const rows = JSON.parse(raw ?? '[]');
  if (!Array.isArray(rows)) throw new Error('Invalid retention holds');
  const held = new Set();
  for (const row of rows) {
    if (!classes.has(row?.type) || ![row.id, row.purpose, row.custodian].every(v => typeof v === 'string' && v.trim())
      || row.id !== row.id.trim()
      || !valid(row.expiresAt) || !valid(row.reviewAt) || row.reviewAt > at + 90 * DAY || row.reviewAt > row.expiresAt) {
      throw new Error('Invalid retention hold');
    }
    if (row.expiresAt > at) {
      if (row.reviewAt <= at) throw new Error('Retention hold review overdue');
      held.add(row.type + ':' + row.id);
    }
  }
  return held;
}

// A broken hold list is not an empty list. Do not even estimate counts
// against a partial set; the exclusion rules cannot be evaluated safely.
export function retentionHolds(raw, at) {
  try { return readHolds(raw, at); }
  catch { return null; }
}

export function unavailableHoldsReport() {
  return { mode: 'blocked', eligible: null, changes: {}, review: { holdConfiguration: 1 }, holds: null };
}

// This release has no disposal path, even if an enforcement flag is set.
export function retentionReport(state, at, env = process.env) {
  if (!valid(at)) throw new Error('Invalid retention clock');
  const holds = retentionHolds(env.PRIVACY_RETENTION_HOLDS, at);
  if (!holds) {
    const blocked = unavailableHoldsReport();
    // The independent baseline check is still meaningful without due counts.
    if (state.auditJournal) {
      blocked.legacyAudit = reviewLegacyAudit(state.admin.adminAudit || [], state.admin.auditAnchor, state.auditJournal);
      if (!['Baseline recorded', 'Baseline matched'].includes(blocked.legacyAudit.status)) blocked.review.auditChain = 1;
    }
    return blocked;
  }
  const mode = (env.PRIVACY_RETENTION_MODE ?? 'report') === 'report' ? 'report' : 'blocked';
  const counts = {};
  const count = name => { counts[name] = (counts[name] || 0) + 1; };
  const changes = {};
  const { admin, early, users, clubs, results, season, seasons = [] } = state;
  const aged = (t, days) => valid(t) && t <= at - days * DAY;
  const annual = t => valid(t) && anniversary(t, 1) <= at;
  const held = (kind, id) => holds.has(kind + ':' + id);
  function due(kind) {
    changes[kind] = (changes[kind] || 0) + 1;
  }
  function tally(rows, kind, select) {
    for (const row of rows || []) if (select(row)) due(kind);
  }

  const ended = row => aged(row.usedAt, 0) || aged(row.expiresAt, 0);
  tally(admin.adminSessions, 'adminSessions', ended);
  tally(admin.adminRecoveryRequests, 'recovery', ended);
  tally(state.deletionRequests, 'deletionRequests', ended);
  tally(state.transactions, 'transactions', row => ended(row) || ['consumed', 'failed'].includes(row.status));
  tally(state.events, 'events', row => aged(row.at, 30));
  for (const signup of early.signups || []) {
    if (signup.attribution && Object.values(signup.attribution).some(Boolean) && aged(signup.createdAt, 30)) due('attribution');
    for (const event of signup.consentHistory || []) {
      if (event?.ipHash && aged(event.at, 30)) due('networkHints');
    }
  }
  tally(admin.supportTickets, 'cases', row => {
    if (held('case', row.ticketId)) return false;
    if (row.accountErased) return annual(row.updatedAt);
    const closed = ['closed', 'resolved'].includes(row.status);
    // Do not count a redaction on a document already due for removal.
    if (closed && aged(row.closedAt ?? row.updatedAt, 90)) return true;
    if (!closed && aged(row.createdAt, 30)) count('openCases');
    if (row.deviceHash && aged(row.createdAt, 30)) due('supportDevices');
    return false;
  });
  tally(admin.bans, 'bans', row => {
    const end = [row.revokedAt, row.expiresAt].filter(valid).sort((a, b) => a - b)[0];
    if (!aged(end, 0) && aged(row.createdAt, 90)) count('activeBans');
    return !held('ban', row.banId) && aged(end, 30);
  });
  tally(early.deliveries, 'deliveries', row =>
    ['sent', 'skipped', 'failed'].includes(row.status) && aged(row.updatedAt, 30)
    && !held('delivery', row.deliveryId));
  const inFlight = new Set((early.deliveries || []).filter(d => ['queued', 'sending'].includes(d.status)).map(d => d.inviteId));
  tally(admin.inviteCodes, 'invites', row => {
    if (held('invite', row.inviteId) || inFlight.has(row.inviteId)) return false;
    const uses = row.uses || [];
    if (aged(row.disabledAt, 30) || aged(row.expiresAt, 30)
      || (row.maxUses > 0 && uses.length >= row.maxUses && uses.every(u => aged(u.usedAt, 30)))) return true;
    for (const use of uses) {
      if (use.userId !== 'expired' && aged(use.usedAt, 30)) due('inviteUses');
    }
    return false;
  });
  tally(state.mail, 'mail', row => {
    if (held('mail', row.mailId) || !aged(row.createdAt, 90)) return false;
    if (row.attachments?.length && !row.claimedAt && !aged(row.expiresAt, 0)) {
      count('unclaimed');
      return false;
    }
    return true;
  });

  for (const user of users.values()) {
    if (valid(user.lastAuthenticatedAt) && anniversary(user.lastAuthenticatedAt, 2) <= at) count('inactive');
    tally(user.forfeitDiscipline?.events, 'forfeits', e =>
      annual(e.settledAt) && (!e.restrictionEndsAt || aged(e.restrictionEndsAt, 30))
      && !(e.seasonId && e.seasonId === season?.id && season.endsAt > at));
    const mod = user.moderation;
    if (mod && !mod.accountBannedAt && annual(mod.updatedAt)
      && (!mod.chatMutedUntil || annual(mod.chatMutedUntil))
      && (!mod.suspendedUntil || annual(mod.suspendedUntil))) due('moderation');
    if (annual(user.adminArchive?.restoredAt) && !user.adminArchive.archivedAt) due('archive');
    tally(user.knownDevices, 'devices', d => aged(d.lastSeenAt, 30));
    const push = user.pushNotifications;
    tally(push?.tokens, 'tokens', t => aged(t.updatedAt, 90));
    // Count the key reset if no token would survive this same pass.
    if (push && !push.tokens?.some(t => !aged(t.updatedAt, 90)) && Object.keys(push.lastKeys || {}).length) due('pushKeys');
  }
  for (const club of clubs.values()) {
    tally(club.announcements, 'announcements', row => !held('announcement', row.id) && aged(row.createdAt, 90));
    if (!held('clubLedger', club.clubId)) {
      tally(club.treasury?.donations, 'donations', row => annual(row.createdAt));
      tally(club.prestige?.history, 'prestige', row => annual(row.purchasedAt));
    }
  }
  const byId = new Map(seasons.map(s => [s.id, s]));
  if (season) byId.set(season.id, season);
  tally(results, 'matches', row => {
    if (!row.resultId || held('result', row.resultId) || !aged(row.completedAt, 90)) return false;
    if (row.matchType !== 'ranked') {
      const offline = !row.matchType && ['solo', 'passplay'].includes(row.mode);
      const casual = ['casual', 'wager'].includes(row.matchType);
      if ((!offline && !casual) || row.seasonId || row.seasonEndsAt || row.ranked || row.players?.some(p => p.ranked)) {
        count('unknownMatchType');
        return false;
      }
      return true;
    }
    const id = row.seasonId || row.players?.find(p => p.ranked?.seasonId)?.ranked.seasonId;
    const found = id ? byId.get(id) : seasons.find(s => s.startsAt <= row.completedAt && s.endsAt > row.completedAt);
    const end = found?.endsAt ?? row.seasonEndsAt;
    if (!valid(end) || end < row.completedAt) {
      count('unknownSeason');
      return false;
    }
    return aged(end, 90) && !(season?.startsAt <= row.completedAt && season.endsAt > at);
  });

  // Remove a contiguous prefix only. Keep the last expired hash as the
  // anchor, including when every row expires. Never rewrite history.
  const audit = admin.adminAudit || [];
  const legacyAudit = state.auditJournal
    ? reviewLegacyAudit(audit, admin.auditAnchor, state.auditJournal) : null;
  if (legacyAudit && !['Baseline recorded', 'Baseline matched'].includes(legacyAudit.status)) count('auditChain');
  let prefix = 0;
  let previous = admin.auditAnchor || '';
  const seen = new Set([previous]);
  for (const [index, row] of (legacyAudit ? [] : audit).entries()) {
    if (!row.auditId || !row.entryHash || seen.has(row.entryHash) || row.previousHash !== previous
      || !valid(row.createdAt) || (index && row.createdAt < audit[index - 1].createdAt)) {
      count('auditChain');
      prefix = 0;
      break;
    }
    seen.add(row.entryHash);
    previous = row.entryHash;
    if (index === prefix && annual(row.createdAt) && !held('audit', row.auditId)) prefix++;
  }
  if (prefix) changes.audit = prefix;
  const eligible = Object.values(changes).reduce((n, v) => n + v, 0);
  return { mode, eligible, changes, review: counts, holds: holds.size, ...(legacyAudit && { legacyAudit }) };
}
