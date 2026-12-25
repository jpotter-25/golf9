import { rollUpRankedResults } from './clubStandings.js';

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

export function expireRoomChat(room, at) {
  if (room.chat?.length) room.chat = room.chat.filter(m => valid(m.createdAt) && m.createdAt > at - DAY);
}

// Called on the single writer only. Report mode runs the same selectors
// without editing source objects or exposing identifiers to the dashboard.
export function sweepPrivacy(state, at, env = process.env) {
  if (!valid(at)) throw new Error('Invalid retention clock');
  let mode = env.PRIVACY_RETENTION_MODE ?? 'report';
  let holds;
  try {
    holds = readHolds(env.PRIVACY_RETENTION_HOLDS, at);
    if (!['report', 'enforce'].includes(mode)) mode = 'blocked';
  } catch {
    mode = 'blocked';
    holds = new Set();
  }
  const enforce = mode === 'enforce';
  const counts = {};
  const count = name => { counts[name] = (counts[name] || 0) + 1; };
  const changes = {};
  const { admin, early, users, clubs, results, season, seasons = [] } = state;
  const aged = (t, days) => valid(t) && t <= at - days * DAY;
  const annual = t => valid(t) && anniversary(t, 1) <= at;
  const held = (kind, id) => holds.has(kind + ':' + id);
  function due(kind) {
    changes[kind] = (changes[kind] || 0) + 1;
    return enforce;
  }
  function prune(rows, kind, select) {
    if (!rows?.length) return [];
    const removed = [];
    let write = 0;
    for (const row of rows) {
      if (select(row) && due(kind)) removed.push(row);
      else if (enforce) rows[write++] = row;
    }
    if (enforce) rows.length = write;
    return removed;
  }

  const ended = row => aged(row.usedAt, 0) || aged(row.expiresAt, 0);
  prune(admin.adminSessions, 'adminSessions', ended);
  prune(admin.adminRecoveryRequests, 'recovery', ended);
  prune(state.deletionRequests, 'deletionRequests', ended);
  prune(state.transactions, 'transactions', row => ended(row) || ['consumed', 'failed'].includes(row.status));
  prune(state.events, 'events', row => aged(row.at, 30));
  for (const signup of early.signups || []) {
    if (signup.attribution && Object.values(signup.attribution).some(Boolean) && aged(signup.createdAt, 30)
      && due('attribution')) signup.attribution = {};
    for (const event of signup.consentHistory || []) {
      if (event?.ipHash && aged(event.at, 30) && due('networkHints')) delete event.ipHash;
    }
    // Preserve updatedAt: a hygiene pass must not outrank a concurrent opt-out.
  }
  prune(admin.supportTickets, 'cases', row => {
    if (held('case', row.ticketId)) return false;
    if (row.accountErased) return annual(row.updatedAt);
    const closed = ['closed', 'resolved'].includes(row.status);
    // Do not count a redaction on a document already due for removal.
    if (closed && aged(row.closedAt ?? row.updatedAt, 90)) return true;
    if (!closed && aged(row.createdAt, 30)) count('openCases');
    if (row.deviceHash && aged(row.createdAt, 30) && due('supportDevices')) row.deviceHash = null;
    return false;
  });
  prune(admin.bans, 'bans', row => {
    const end = [row.revokedAt, row.expiresAt].filter(valid).sort((a, b) => a - b)[0];
    if (!aged(end, 0) && aged(row.createdAt, 90)) count('activeBans');
    return !held('ban', row.banId) && aged(end, 30);
  });
  const deliveries = prune(early.deliveries, 'deliveries', row =>
    ['sent', 'skipped', 'failed'].includes(row.status) && aged(row.updatedAt, 30)
    && !held('delivery', row.deliveryId));
  const inFlight = new Set((early.deliveries || []).filter(d => ['queued', 'sending'].includes(d.status)).map(d => d.inviteId));
  prune(admin.inviteCodes, 'invites', row => {
    if (held('invite', row.inviteId) || inFlight.has(row.inviteId)) return false;
    const uses = row.uses || [];
    if (aged(row.disabledAt, 30) || aged(row.expiresAt, 30)
      || (row.maxUses > 0 && uses.length >= row.maxUses && uses.every(u => aged(u.usedAt, 30)))) return true;
    for (const use of uses) {
      if (use.userId !== 'expired' && aged(use.usedAt, 30) && due('inviteUses')) {
        use.userId = 'expired'; // keep spent slots spent on normalization
        use.displayName = '';
      }
    }
    return false;
  });
  prune(state.mail, 'mail', row => {
    if (held('mail', row.mailId) || !aged(row.createdAt, 90)) return false;
    if (row.attachments?.length && !row.claimedAt && !aged(row.expiresAt, 0)) {
      count('unclaimed');
      return false;
    }
    return true;
  });

  for (const user of users.values()) {
    if (valid(user.lastAuthenticatedAt) && anniversary(user.lastAuthenticatedAt, 2) <= at) count('inactive');
    prune(user.forfeitDiscipline?.events, 'forfeits', e =>
      annual(e.settledAt) && (!e.restrictionEndsAt || aged(e.restrictionEndsAt, 30))
      && !(e.seasonId && e.seasonId === season?.id && season.endsAt > at));
    const mod = user.moderation;
    if (mod && !mod.accountBannedAt && annual(mod.updatedAt)
      && (!mod.chatMutedUntil || annual(mod.chatMutedUntil))
      && (!mod.suspendedUntil || annual(mod.suspendedUntil)) && due('moderation')) user.moderation = {};
    if (annual(user.adminArchive?.restoredAt) && !user.adminArchive.archivedAt && due('archive')) user.adminArchive = {};
    prune(user.knownDevices, 'devices', d => aged(d.lastSeenAt, 30));
    const push = user.pushNotifications;
    prune(push?.tokens, 'tokens', t => aged(t.updatedAt, 90));
    if (push && !push.tokens?.some(t => !aged(t.updatedAt, 90)) && Object.keys(push.lastKeys || {}).length && due('pushKeys')) push.lastKeys = {};
  }
  for (const club of clubs.values()) {
    prune(club.announcements, 'announcements', row => !held('announcement', row.id) && aged(row.createdAt, 90));
    if (!held('clubLedger', club.clubId)) {
      prune(club.treasury?.donations, 'donations', row => annual(row.createdAt));
      prune(club.prestige?.history, 'prestige', row => annual(row.purchasedAt));
    }
  }
  const byId = new Map(seasons.map(s => [s.id, s]));
  if (season) byId.set(season.id, season);
  const expired = prune(results, 'matches', row => {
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
  if (expired.length) rollUpRankedResults(clubs, expired);

  // Remove a contiguous prefix only. Keep the last expired hash as the
  // anchor, including when every row expires. Never rewrite history.
  const audit = admin.adminAudit || [];
  let prefix = 0;
  let previous = admin.auditAnchor || '';
  const seen = new Set([previous]);
  for (const [index, row] of audit.entries()) {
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
  const auditThrough = prefix ? audit[prefix - 1].createdAt : null;
  const removed = [];
  if (prefix) {
    changes.audit = prefix;
    if (enforce) {
      admin.auditAnchor = audit[prefix - 1].entryHash;
      for (const row of audit.splice(0, prefix)) removed.push(row.auditId);
    }
  }
  const eligible = Object.values(changes).reduce((n, v) => n + v, 0);
  return {
    summary: { mode, eligible, changes, review: counts, holds: holds.size },
    changed: enforce && eligible > 0,
    disposal: {
      deliveryIds: deliveries.map(row => row.deliveryId), deliveryCutoff: at - 30 * DAY,
      auditIds: removed, auditThrough,
    },
  };
}
