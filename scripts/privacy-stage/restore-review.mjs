import { statSync } from 'node:fs';
import { createWithdrawalJournal, recoveryReference } from '../../server/withdrawalJournal.js';

const sources = new WeakMap();

// Isolated, read-only review handles: no initialization, append or maintenance.
// Pin an actual directory identity, not a potentially aliased pathname.
export function openReviewJournal(env) {
  const settings = { ...env };
  const { read } = createWithdrawalJournal(settings);
  const source = () => {
    const s = statSync(settings.PRIVACY_JOURNAL_DIR, { bigint: true });
    if (!s.isDirectory() || !s.ino) throw new Error('Unknown journal source');
    return s.dev + ':' + s.ino;
  };
  const original = source();
  const handle = { read: comparison => {
    if (source() !== original) throw new Error('Journal source changed');
    return read(comparison);
  } };
  sources.set(handle, original);
  return Object.freeze(handle);
}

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

// Matching snapshots can contain the same partial redaction. Check the
// suppression shape inside SQL: no raw contact or notes leave the database.
// Unknown fields require review even when the current reader ignores them.
const suppressionCheck = `CASE
  WHEN data->'erasedAt' IS NULL OR data->'erasedAt' = 'null'::jsonb THEN false
  ELSE (
    jsonb_typeof(data->'erasedAt') = 'number' AND (data->>'erasedAt') ~ '^[1-9][0-9]{0,15}$'
    AND data->>'consentStatus' = 'unsubscribed' AND data->>'testerStage' = 'declined'
    AND jsonb_typeof(data->'unsubscribedAt') = 'number'
    AND (data->>'unsubscribedAt') ~ '^[1-9][0-9]{0,15}$'
    AND data->'unsubscribedAt' <= data->'erasedAt'
    AND COALESCE(data->>'confirmationPurpose','signup') IN ('signup','update','resubscribe','reconfirm')
    AND (data->'emailHash' IS NULL OR data->>'emailHash' = email_hash)
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_each(data) AS fields(k,v)
      WHERE (k IN ('consentVersion','policyVersion') AND jsonb_typeof(v) <> 'string')
         OR (k IN ('createdAt','updatedAt','confirmedAt','consentRefreshedAt') AND v <> 'null'::jsonb
             AND (jsonb_typeof(v) <> 'number' OR v::text !~ '^[1-9][0-9]{0,15}$'))
    )
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_each(data - ARRAY[
        'signupId','emailHash','consentStatus','testerStage','erasedAt','consentHistory',
        'unsubscribedAt','createdAt','updatedAt','consentVersion','policyVersion',
        'consentRefreshedAt','confirmedAt','confirmationPurpose'
      ]::text[]) AS rest(k,v)
      WHERE NOT CASE
        WHEN k IN ('contactEncrypted','manageTokenHash','confirmationTokenHash',
          'pendingContactEncrypted','pendingManageTokenHash','source') THEN v = '""'::jsonb
        WHEN k IN ('platforms','pendingPlatforms','confirmationSendHistory','tags','notes') THEN v = '[]'::jsonb
        WHEN k IN ('manageTokenExpiresAt','pendingManageTokenExpiresAt','confirmationExpiresAt',
          'lastConfirmationSentAt','onboarding','reconfirmationRequestedAt','selectedAt',
          'invitedAt','activatedAt','activatedUserId') THEN v = 'null'::jsonb
        WHEN k = 'attribution' THEN v <@ '{"utmSource":"","utmMedium":"","utmCampaign":"","referrerHost":""}'::jsonb
        WHEN k = 'needsReconfirmation' THEN v = 'false'::jsonb
        ELSE false END
    )
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(data->'consentHistory') item
      WHERE (jsonb_typeof(item) = 'object'
         AND item - ARRAY['type','at','consentVersion','policyVersion']::text[] = '{}'::jsonb
         AND item->>'type' IN ('submitted','preferences_confirmed','reconfirmed','confirmed',
            'unsubscribed','reconfirmation_required','reconfirmation_expired','pii_retention_erased','erased')
         AND jsonb_typeof(item->'at') = 'number' AND (item->>'at') ~ '^[1-9][0-9]{0,15}$'
         AND COALESCE(jsonb_typeof(item->'policyVersion'),'string') = 'string'
         AND COALESCE(jsonb_typeof(item->'consentVersion'),'string') = 'string') IS NOT TRUE
    )
  ) IS NOT TRUE END`;

// Independent of migrations: a new table must not automatically pass just
// because both copies use it. Review the inventory queries first. This checks
// relational layout, not JSON field semantics or the origin of a snapshot.
const layouts = {
  meta: ['key:text', 'value:jsonb', 'updated_at:timestamptz'],
  catalog_assets: ['url:text', 'mime_type:text', 'content:bytea', 'created_at:timestamptz'],
};
for (const [table, key] of Object.entries({
  users: 'user_id', sessions: 'token', results: 'result_id', clubs: 'club_id',
  catalog_live: 'item_id', catalog_draft: 'item_id', catalog_versions: 'version_id',
  admins: 'admin_id', admin_sessions: 'token', admin_audit: 'audit_id',
  admin_recovery_requests: 'request_id', account_deletion_requests: 'request_id',
  provider_transactions: 'request_id', support_tickets: 'ticket_id', mail_entries: 'mail_id',
  bans: 'ban_id', invite_codes: 'invite_id', early_access_signups: 'email_hash',
  early_access_campaigns: 'campaign_id', early_access_deliveries: 'delivery_id',
})) layouts[table] = [key + ':text', 'data:jsonb', 'updated_at:timestamptz'];

async function reviewedSchema(db) {
  const { rows } = await db.query(`
    SELECT n.nspname AS namespace, c.relname AS name, c.relkind AS kind,
      pg_catalog.pg_table_is_visible(c.oid) AS visible, c.relrowsecurity AS filtered,
      a.attname AS field, t.typname AS storage, a.attnotnull AS required,
      t.typnamespace = 'pg_catalog'::regnamespace AS builtin
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE left(c.relname, 6) = 'golf9_' AND c.relkind IN ('r','p','f','v','m')
      AND NOT pg_catalog.pg_is_other_temp_schema(n.oid)
  `);
  const expected = new Set(Object.entries(layouts).flatMap(([name, fields]) =>
    fields.map(field => 'golf9_' + name + ':' + field)));
  return rows.every(r => r.namespace === 'public' && r.kind === 'r' && r.visible &&
    !r.filtered && r.required && r.builtin && expected.delete(r.name + ':' + r.field + ':' + r.storage))
    && !expected.size;
}

async function inventory(db) {
  const records = await db.query(`
    WITH history(kind, id, data) AS (
      SELECT 'mail', mail_id, data FROM golf9_mail_entries
      UNION ALL SELECT 'results', result_id, data FROM golf9_results
      UNION ALL SELECT 'campaigns', campaign_id, data FROM golf9_early_access_campaigns
      -- The write counter changes even on a no-op save. Compare the actual
      -- settings, audit anchor and catalog, including the bytes at a reused URL.
      UNION ALL SELECT 'settings', key, value FROM golf9_meta WHERE key <> 'stateRevision'
      UNION ALL SELECT 'catalog-live', item_id, data FROM golf9_catalog_live
      UNION ALL SELECT 'catalog-draft', item_id, data FROM golf9_catalog_draft
      UNION ALL SELECT 'catalog-version', version_id, data FROM golf9_catalog_versions
      UNION ALL SELECT 'art', url, jsonb_build_array(mime_type, encode(sha256(content),'hex'))
        FROM golf9_catalog_assets
      UNION ALL SELECT 'deliveries', delivery_id, data FROM golf9_early_access_deliveries
      UNION ALL SELECT 'invites', invite_id, data FROM golf9_invite_codes
      UNION ALL SELECT 'audit', audit_id, data FROM golf9_admin_audit
      UNION ALL SELECT 'bans', ban_id, data FROM golf9_bans
      UNION ALL SELECT 'admins', admin_id, data FROM golf9_admins
      UNION ALL SELECT 'admin-sessions', token, data FROM golf9_admin_sessions
      UNION ALL SELECT 'deletion-requests', request_id, data FROM golf9_account_deletion_requests
      UNION ALL SELECT 'provider-transactions', request_id, data FROM golf9_provider_transactions
      -- Announcement history has its own stable key below. The rest of the
      -- club record includes membership, spending, rewards and author links.
      UNION ALL SELECT 'clubs', club_id, data - 'announcements' FROM golf9_clubs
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
      -- Compare new player fields by default. Dedicated inventories already
      -- handle provider links, known devices, alert tokens and deduplication.
      encode(sha256(convert_to(jsonb_build_array(
        data - ARRAY['authProviders','knownDevices','pushTokens','pushNotifications']::text[],
        COALESCE((data->'pushNotifications') - 'tokens' - 'lastKeys', '{}'::jsonb)
      )::text, 'UTF8')), 'hex') AS account,
      (SELECT encode(sha256(convert_to(COALESCE(jsonb_object_agg(p.key, jsonb_build_array(
        -- Keep JSON types: false and the nonempty string "false" have
        -- different meanings to the account reader. Include shadow IDs
        -- and unknown fields; ignore only routine clocks and empty defaults.
        p.value - ARRAY['linkedAt','lastLoginAt','email','emailVerified','displayName','contactEncrypted']::text[],
        NULLIF(p.value->'email','""'::jsonb), COALESCE(p.value->'emailVerified','false'::jsonb),
        NULLIF(p.value->'displayName','""'::jsonb), NULLIF(p.value->'contactEncrypted','""'::jsonb)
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
        -- Text extraction would make a boolean and its string representation
        -- indistinguishable. Preserve JSON types in the server-side digest.
        email_hash, data->'signupId', data->'activatedAt', data->'activatedUserId', data->'consentStatus',
        COALESCE(NULLIF(data->'contactEncrypted','null'::jsonb),'""'::jsonb),
        COALESCE(NULLIF(data->'pendingContactEncrypted','null'::jsonb),'""'::jsonb),
        COALESCE(NULLIF(data->'testerStage','null'::jsonb),'"waitlisted"'::jsonb), COALESCE(data->'platforms','[]'::jsonb),
        COALESCE(data->'pendingPlatforms','[]'::jsonb),
        COALESCE(data->'needsReconfirmation','false'::jsonb),
        data->'consentRefreshedAt', data->'unsubscribedAt', data->'reconfirmationRequestedAt',
        COALESCE(NULLIF(data->'consentVersion','null'::jsonb),'""'::jsonb),
        COALESCE(NULLIF(data->'policyVersion','null'::jsonb),'""'::jsonb),
        COALESCE(data->'consentHistory','[]'::jsonb),
        COALESCE(NULLIF(data->'manageTokenHash','null'::jsonb),'""'::jsonb), data->'manageTokenExpiresAt',
        COALESCE(NULLIF(data->'pendingManageTokenHash','null'::jsonb),'""'::jsonb), data->'pendingManageTokenExpiresAt',
        COALESCE(NULLIF(data->'confirmationTokenHash','null'::jsonb),'""'::jsonb), data->'confirmationExpiresAt',
        COALESCE(NULLIF(data->'confirmationPurpose','null'::jsonb),'"signup"'::jsonb), data->'lastConfirmationSentAt',
        COALESCE(data->'confirmationSendHistory','[]'::jsonb), data->'confirmedAt',
        data->'selectedAt', data->'invitedAt', data->'erasedAt',
        COALESCE(data->'tags','[]'::jsonb), COALESCE(data->'notes','[]'::jsonb),
        data->'onboarding', COALESCE(NULLIF(data->'source','null'::jsonb),'""'::jsonb),
        COALESCE(jsonb_strip_nulls(jsonb_build_object(
          'source', NULLIF(data #> '{attribution,utmSource}', '""'::jsonb),
          'medium', NULLIF(data #> '{attribution,utmMedium}', '""'::jsonb),
          'campaign', NULLIF(data #> '{attribution,utmCampaign}', '""'::jsonb),
          'referrer', NULLIF(data #> '{attribution,referrerHost}', '""'::jsonb)
        )), '{}'::jsonb),
        -- Keep legacy default normalization above, but include retention and
        -- write-order timestamps, embedded email hashes and future fields
        -- by default. Do not expose the extra data in the comparison report.
        data - ARRAY[
          'signupId','contactEncrypted','pendingContactEncrypted','testerStage','platforms',
          'pendingPlatforms','needsReconfirmation','consentRefreshedAt','unsubscribedAt',
          'reconfirmationRequestedAt','consentVersion','policyVersion','consentHistory',
          'manageTokenHash','manageTokenExpiresAt','pendingManageTokenHash','pendingManageTokenExpiresAt',
          'confirmationTokenHash','confirmationExpiresAt','confirmationPurpose','lastConfirmationSentAt',
          'confirmationSendHistory','confirmedAt','selectedAt','invitedAt','erasedAt','tags','notes',
          'onboarding','source','attribution','activatedUserId','activatedAt','consentStatus'
        ]::text[],
        COALESCE(NULLIF(data->'attribution','null'::jsonb)
          - ARRAY['utmSource','utmMedium','utmCampaign','referrerHost']::text[], '{}'::jsonb)
      )::text, 'UTF8')), 'hex') AS version,
      data->>'activatedUserId' AS player, data->>'activatedAt' AS activated,
      data->>'consentStatus' AS consent,
      -- Matching copies are not proof of valid consent. Mirror the server's
      -- type checks; missing flags are legitimate on older records.
      (data->>'consentStatus' = 'confirmed' AND (
        (data ? 'needsReconfirmation' AND jsonb_typeof(data->'needsReconfirmation') <> 'boolean')
        OR CASE WHEN jsonb_typeof(data->'consentRefreshedAt') = 'number' THEN
          (data->>'consentRefreshedAt')::numeric NOT BETWEEN 1 AND 9007199254740991
          OR trunc((data->>'consentRefreshedAt')::numeric) <> (data->>'consentRefreshedAt')::numeric
        ELSE true END
      )) AS invalid_consent,
      COALESCE(data->>'erasedAt', '') <> '' AS erased,
      ${suppressionCheck} AS incomplete`),
  };
}

// Use two separately sourced, frozen journal copies. A readable key witness
// does not tell us whether a whole day (or a single withdrawal) was lost.
// Compare event multiplicity, not just the set of subject references.
export function journalDifference(restored, trusted) {
  const events = new Map();
  for (const [rows, delta] of [[restored, -1], [trusted, 1]]) {
    for (const { kind, ref, at } of rows) {
      const key = JSON.stringify([kind, ref, at]);
      events.set(key, (events.get(key) ?? 0) + delta);
    }
  }
  let missing = 0, extra = 0;
  for (const delta of events.values()) {
    if (delta > 0) missing += delta;
    else extra -= delta;
  }
  return { missing, extra };
}

export async function reviewRestore(candidate, trustedLaterCopy, { journal, trustedJournal, env } = {}) {
  if (!candidate || !trustedLaterCopy || candidate === trustedLaterCopy) {
    return { status: 'HOLD', reason: 'Independent comparison required' };
  }
  try {
    if (!await reviewedSchema(candidate) || !await reviewedSchema(trustedLaterCopy)) {
      return { status: 'HOLD', reason: 'Unreviewed storage schema' };
    }
    const old = await inventory(candidate);
    const latest = await inventory(trustedLaterCopy);
    const counts = { missingPlayers: 0, staleSessions: 0, legacyCases: 0, staleCases: 0,
      staleSignups: 0, activationLinks: 0, staleHistory: 0 };
    const incomplete = new Set();
    const invalidConsent = new Set();
    for (const copy of [old, latest]) {
      for (const [id, row] of copy.signups) {
        if (row.incomplete) incomplete.add(id);
        if (row.invalid_consent) invalidConsent.add(id);
      }
    }
    if (incomplete.size) counts.incompleteErasures = incomplete.size;
    if (invalidConsent.size) counts.invalidConsent = invalidConsent.size;
    if (journal) {
      if (!env) return { status: 'HOLD', reason: 'Restore key context required' };
      const entries = journal.read(env);
      const refs = new Set(entries.map(entry => entry.ref));
      if (sources.has(journal) && sources.has(trustedJournal) && sources.get(journal) !== sources.get(trustedJournal)) {
        const diff = journalDifference(entries, trustedJournal.read(env));
        counts.missingJournalEvents = diff.missing;
        counts.extraJournalEvents = diff.extra;
      }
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
      else if (live.links !== player.links || live.account !== player.account) counts.staleHistory++;
    }
    for (const { id, player, version } of old.sessions.values()) {
      if (!latest.players.has(player) || latest.sessions.get(id)?.version !== version) counts.staleSessions++;
    }
    for (const { id, legacy, version } of old.cases.values()) {
      if (legacy) counts.legacyCases++;
      // A removed, previously anonymized marker must not restart its clock either.
      if (latest.cases.get(id)?.version !== version) counts.staleCases++;
    }
    for (const { id, consent, erased, player, activated, version } of old.signups.values()) {
      const live = latest.signups.get(id);
      if (!live || (!erased && live.erased) || !consent || consent !== live.consent || version !== live.version) counts.staleSignups++;
      if ((player && (!live || !latest.players.has(player))) || (live && (player !== live.player || activated !== live.activated))) {
        counts.activationLinks++;
      }
    }
    // The forward comparison above cannot see, for example, a new opt-out
    // absent from this backup. Keep these gaps separate from stale records.
    // Do not copy them back automatically, especially sessions and delivery jobs.
    const laterOnly = {};
    for (const category of ['players', 'sessions', 'cases', 'signups', 'history']) {
      let absent = 0;
      for (const key of latest[category].keys()) if (!old[category].has(key)) absent++;
      if (absent) laterOnly[category] = absent;
    }
    if (Object.keys(laterOnly).length) return { status: 'HOLD', counts, laterOnly };
    if (Object.values(counts).some(Boolean)) return { status: 'HOLD', counts };
    if (counts.missingJournalEvents === undefined) {
      return { status: 'HOLD', reason: 'Independent journal comparison required', counts };
    }
    // Counts cannot attest to freshness, completeness, or backup provenance.
    return { status: 'MANUAL_REVIEW', counts };
  } catch {
    return { status: 'HOLD', reason: 'Incomplete inventory' };
  }
}
