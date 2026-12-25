import { recoveryReference } from '../../server/withdrawalJournal.js';

// Offline only. Call with two consistent, isolated DB handles. Never open a
// production connection here. Do not load snapshots through app migrations.
async function index(db, table, projection) {
  const { rows } = await db.query('SELECT ' + projection + ' FROM golf9_' + table);
  const map = new Map();
  for (const row of rows) {
    if (!row.id || map.has(row.id)) throw new Error('Incomplete inventory');
    map.set(row.id, row);
  }
  return map;
}

async function inventory(db) {
  // Use only IDs and token digests inside isolated PostgreSQL. Do not
  // export message contents, raw device IDs, push credentials or audit text.
  const records = await db.query(`
    SELECT 'mail' AS kind, mail_id AS id FROM golf9_mail_entries
    UNION ALL SELECT 'results', result_id FROM golf9_results
    UNION ALL SELECT 'deliveries', delivery_id FROM golf9_early_access_deliveries
    UNION ALL SELECT 'invites', invite_id FROM golf9_invite_codes
    UNION ALL SELECT 'audit', audit_id FROM golf9_admin_audit
    UNION ALL SELECT 'bans', ban_id FROM golf9_bans
    UNION ALL SELECT 'announcements', item->>'id' FROM golf9_clubs,
      jsonb_array_elements(COALESCE(data->'announcements','[]'::jsonb)) AS item
    UNION ALL SELECT 'registrations', user_id || ':' || encode(sha256(convert_to(item->>'token','UTF8')), 'hex') FROM golf9_users,
      jsonb_array_elements(COALESCE(data->'pushNotifications'->'tokens','[]'::jsonb)) AS item
    UNION ALL SELECT 'devices', user_id || ':' || (item->>'deviceHash') FROM golf9_users,
      jsonb_array_elements(COALESCE(data->'knownDevices','[]'::jsonb)) AS item
  `);
  const history = new Set();
  for (const { kind, id } of records.rows) {
    const key = kind + ':' + id;
    if (!id || history.has(key)) throw new Error('Incomplete inventory');
    history.add(key);
  }
  return {
    history,
    players: await index(db, 'users', 'user_id AS id'),
    sessions: await index(db, 'sessions', "token AS id, data->>'userId' AS player"),
    cases: await index(db, 'support_tickets', `ticket_id AS id,
      data->>'userId' LIKE 'deleted:%' AS legacy,
      COALESCE(data->>'accountErased', 'false') = 'true' AS erased`),
    signups: await index(db, 'early_access_signups', `data->>'signupId' AS id,
      data->>'activatedUserId' AS player, data->>'consentStatus' AS consent,
      COALESCE(data->>'erasedAt', '') <> '' AS erased`),
  };
}

export async function reviewRestore(candidate, trustedLaterCopy, { journal, env } = {}) {
  if (!candidate || !trustedLaterCopy || candidate === trustedLaterCopy) {
    return { status: 'HOLD', reason: 'Independent comparison required' };
  }
  try {
    const old = await inventory(candidate);
    const latest = await inventory(trustedLaterCopy);
    const counts = { missingPlayers: 0, staleSessions: 0, legacyCases: 0, staleCases: 0,
      staleSignups: 0, activationLinks: 0, staleHistory: 0 };
    if (journal) {
      if (!env) return { status: 'HOLD', reason: 'Restore key context required' };
      const refs = new Set(journal.read(env).map(entry => entry.ref));
      counts.journalConflicts = 0;
      for (const id of old.players.keys()) {
        if (refs.has(recoveryReference('player', id, env))) counts.journalConflicts++;
      }
      for (const [id, signup] of old.signups) {
        if ((!signup.erased && refs.has(recoveryReference('signup', id, env)))
            || (signup.consent !== 'unsubscribed' && refs.has(recoveryReference('withdrawal', id, env)))) {
          counts.journalConflicts++;
        }
      }
    }
    for (const key of old.history) if (!latest.history.has(key)) counts.staleHistory++;
    for (const id of old.players.keys()) if (!latest.players.has(id)) counts.missingPlayers++;
    for (const { id, player } of old.sessions.values()) {
      if (!latest.players.has(player) || latest.sessions.get(id)?.player !== player) counts.staleSessions++;
    }
    for (const { id, legacy, erased } of old.cases.values()) {
      if (legacy) counts.legacyCases++;
      const live = latest.cases.get(id);
      if (!erased && (!live || live.erased || live.legacy)) counts.staleCases++;
    }
    for (const { id, consent, erased, player } of old.signups.values()) {
      const live = latest.signups.get(id);
      if (!live || (!erased && live.erased) || !consent || consent !== live.consent) counts.staleSignups++;
      if (player && (!latest.players.has(player) || player !== live?.player)) counts.activationLinks++;
    }
    // Counts cannot attest to freshness, completeness, or backup provenance.
    return { status: Object.values(counts).some(Boolean) ? 'HOLD' : 'MANUAL_REVIEW', counts };
  } catch {
    return { status: 'HOLD', reason: 'Incomplete inventory' };
  }
}
