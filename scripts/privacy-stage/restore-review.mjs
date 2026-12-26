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

// Hash JSONB inside PostgreSQL. Even a case with the same ID can have a
// revoked access link or redacted content. No raw text or token leaves SQL.
const fingerprint = "encode(sha256(convert_to(data::text, 'UTF8')), 'hex')";

async function inventory(db) {
  const records = await db.query(`
    WITH history(kind, id, data) AS (
      SELECT 'mail', mail_id, data FROM golf9_mail_entries
      UNION ALL SELECT 'results', result_id, data FROM golf9_results
      UNION ALL SELECT 'deliveries', delivery_id, data FROM golf9_early_access_deliveries
      UNION ALL SELECT 'invites', invite_id, data FROM golf9_invite_codes
      UNION ALL SELECT 'audit', audit_id, data FROM golf9_admin_audit
      UNION ALL SELECT 'bans', ban_id, data FROM golf9_bans
      UNION ALL SELECT 'admin-sessions', token, data FROM golf9_admin_sessions
      UNION ALL SELECT 'deletion-requests', request_id, data FROM golf9_account_deletion_requests
      UNION ALL SELECT 'provider-transactions', request_id, data FROM golf9_provider_transactions
      UNION ALL SELECT 'announcements', item->>'id', jsonb_build_array(club_id, item) FROM golf9_clubs,
        jsonb_array_elements(COALESCE(data->'announcements','[]'::jsonb)) AS item
    )
    SELECT kind, encode(sha256(convert_to(NULLIF(btrim(id), ''), 'UTF8')), 'hex') AS id,
      ${fingerprint} AS version FROM history
  `);
  // Match by stable identity, then compare the full stored record, including
  // owner, installation and retention clocks. Keep duplicate detection separate
  // from the fingerprint. Include legacy items even if currently shadowed.
  const bindings = await db.query(`
    WITH items AS (
      SELECT user_id, 'registrations' AS kind, item FROM golf9_users,
        jsonb_array_elements(data #> '{pushNotifications,tokens}') AS item
      UNION ALL SELECT user_id, 'legacy-registrations', item FROM golf9_users,
        jsonb_array_elements(data->'pushTokens') AS item
      UNION ALL SELECT user_id, 'devices', item FROM golf9_users,
        jsonb_array_elements(COALESCE(data->'knownDevices', '[]'::jsonb)) AS item
      UNION ALL SELECT user_id, 'dedupe', data #> '{pushNotifications,lastKeys}' FROM golf9_users
        WHERE data #> '{pushNotifications,lastKeys}' <> '{}'::jsonb
      UNION ALL SELECT request_id, 'recovery', data FROM golf9_admin_recovery_requests
    ), identified AS (
      SELECT *, CASE
        WHEN kind IN ('dedupe', 'recovery') THEN CASE WHEN jsonb_typeof(item) = 'object' THEN kind END
        WHEN kind = 'devices' THEN CASE WHEN jsonb_typeof(item->'deviceHash') = 'string' THEN item->>'deviceHash' END
        WHEN jsonb_typeof(item) = 'string' THEN item #>> '{}'
        WHEN NULLIF(item->>'expoPushToken','') IS NOT NULL THEN
          CASE WHEN jsonb_typeof(item->'expoPushToken') = 'string' THEN item->>'expoPushToken' END
        WHEN jsonb_typeof(item->'token') = 'string' THEN item->>'token'
      END AS identity FROM items
    )
    SELECT kind, user_id || ':' || encode(sha256(convert_to(NULLIF(btrim(identity), ''), 'UTF8')), 'hex') AS id,
      encode(sha256(convert_to(item::text, 'UTF8')), 'hex') AS version
    FROM identified
  `);
  const history = new Map();
  for (const { rows } of [records, bindings]) {
    for (const { kind, id, version } of rows) {
      const key = kind + ':' + id;
      if (!id || !version || history.has(key)) throw new Error('Incomplete inventory');
      history.set(key, version);
    }
  }
  return {
    history,
    // Compare the whole provider set for each retained player, not just
    // membership in the users table. Ignore login times and legacy defaults.
    players: await index(db, 'users', `user_id AS id,
      (SELECT encode(sha256(convert_to(COALESCE(jsonb_object_agg(p.key, jsonb_build_array(
        COALESCE(NULLIF(p.value->>'providerUserId',''), p.value->>'id'),
        NULLIF(p.value->>'email',''), COALESCE(p.value->>'emailVerified','false'),
        NULLIF(p.value->>'displayName',''), NULLIF(p.value->>'contactEncrypted',''),
        p.value->'appleGrantsEncrypted'
      )), '{}'::jsonb)::text, 'UTF8')), 'hex')
      FROM jsonb_each(data->'authProviders') AS p) AS links`),
    sessions: await index(db, 'sessions', `encode(sha256(convert_to(NULLIF(token,''),'UTF8')), 'hex') AS id,
      data->>'userId' AS player, ${fingerprint} AS version`),
    cases: await index(db, 'support_tickets', `ticket_id AS id,
      ${fingerprint} AS version,
      data->>'userId' LIKE 'deleted:%' AS legacy`),
    // Compare recipient eligibility even when both rows still say "confirmed".
    // Activation is counted separately; normalize absent legacy defaults.
    signups: await index(db, 'early_access_signups', `data->>'signupId' AS id,
      encode(sha256(convert_to(jsonb_build_array(
        email_hash, COALESCE(data->>'contactEncrypted',''), COALESCE(data->>'pendingContactEncrypted',''),
        COALESCE(data->>'testerStage','waitlisted'), COALESCE(data->'platforms','[]'::jsonb),
        COALESCE(data->'pendingPlatforms','[]'::jsonb), COALESCE(data->>'needsReconfirmation','false'),
        data->>'consentRefreshedAt', data->>'unsubscribedAt', data->>'reconfirmationRequestedAt',
        COALESCE(data->>'consentVersion',''), COALESCE(data->>'policyVersion',''),
        COALESCE(data->'consentHistory','[]'::jsonb),
        COALESCE(jsonb_strip_nulls(jsonb_build_object(
          'source', NULLIF(data #>> '{attribution,utmSource}', ''),
          'medium', NULLIF(data #>> '{attribution,utmMedium}', ''),
          'campaign', NULLIF(data #>> '{attribution,utmCampaign}', ''),
          'referrer', NULLIF(data #>> '{attribution,referrerHost}', '')
        )), '{}'::jsonb)
      )::text, 'UTF8')), 'hex') AS version,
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
    for (const [key, version] of old.history) if (latest.history.get(key) !== version) counts.staleHistory++;
    for (const [id, player] of old.players) {
      const live = latest.players.get(id);
      if (!live) counts.missingPlayers++;
      else if (live.links !== player.links) counts.staleHistory++;
    }
    for (const { id, player, version } of old.sessions.values()) {
      if (!latest.players.has(player) || latest.sessions.get(id)?.version !== version) counts.staleSessions++;
    }
    for (const { id, legacy, version } of old.cases.values()) {
      if (legacy) counts.legacyCases++;
      // A removed, previously anonymized marker must not restart its clock either.
      if (latest.cases.get(id)?.version !== version) counts.staleCases++;
    }
    for (const { id, consent, erased, player, version } of old.signups.values()) {
      const live = latest.signups.get(id);
      if (!live || (!erased && live.erased) || !consent || consent !== live.consent || version !== live.version) counts.staleSignups++;
      if (player && (!latest.players.has(player) || player !== live?.player)) counts.activationLinks++;
    }
    // Counts cannot attest to freshness, completeness, or backup provenance.
    return { status: Object.values(counts).some(Boolean) ? 'HOLD' : 'MANUAL_REVIEW', counts };
  } catch {
    return { status: 'HOLD', reason: 'Incomplete inventory' };
  }
}
