import { X509Certificate } from 'node:crypto';
import { checkServerIdentity as checkTlsServerIdentity } from 'node:tls';
import { Pool } from 'pg';
import { isPublicHostedEnvironment } from './securityTokens.js';

// A driver error can contain row data, connection strings and nested causes.
// Retain only known operational categories or five-character SQL states.
const persistenceCodes = new Set([
  'STALE_STATE_WRITE', 'WRITER_SESSION_LOST', 'WRITER_HANDOFF_TIMEOUT', 'HEALTH_CHECK_TIMEOUT',
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'EPIPE',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'EACCES', 'EADDRINUSE', 'ENOENT', 'ENOSPC', 'EROFS',
]);

export function persistenceErrorCode(code, fallback = 'DATABASE_ERROR') {
  return typeof code === 'string' && (persistenceCodes.has(code) || /^[0-9A-Z]{5}$/.test(code))
    ? code : fallback;
}

const COLLECTION_TABLES = [
  ['users', 'user_id'],
  ['sessions', 'token'],
  ['results', 'result_id'],
  ['clubs', 'club_id'],
  ['catalog_live', 'item_id'],
  ['catalog_draft', 'item_id'],
  ['catalog_versions', 'version_id'],
  ['admins', 'admin_id'],
  ['admin_sessions', 'token'],
  ['admin_audit', 'audit_id'],
  ['admin_recovery_requests', 'request_id'],
  ['account_deletion_requests', 'request_id'],
  ['provider_transactions', 'request_id'],
  ['support_tickets', 'ticket_id'],
  ['mail_entries', 'mail_id'],
  ['bans', 'ban_id'],
  ['invite_codes', 'invite_id'],
  ['early_access_signups', 'email_hash'],
  ['early_access_campaigns', 'campaign_id'],
  ['early_access_deliveries', 'delivery_id'],
];
const META_KEYS = ['rankedSeason', 'competitiveConfig', 'economyConfig', 'notificationConfig', 'availabilityConfig', 'afkConfig', 'forfeitConfig', 'releasePolicy', 'earlyAccessConfig'];

// The snapshot writer and direct saves can observe the same millisecond.
// Break ties in favor of withdrawal, erasure and terminal queue decisions.
// A newer rejoin still has to go through the normal confirmation flow.
function earlyAccessWriteGuard(table) {
  const existing = 'golf9_' + table + '.data';
  const version = data => `COALESCE((${data}->>'updatedAt')::numeric, 0)`;
  function priority(data) {
    if (table === 'early_access_signups') return `CASE
      WHEN COALESCE(${data}->>'erasedAt', '') <> '' THEN 4
      WHEN ${data}->>'consentStatus' = 'unsubscribed' THEN 3
      WHEN COALESCE(${data}->>'unsubscribedAt', '') <> '' OR ${data}->>'needsReconfirmation' = 'true' THEN 2
      WHEN ${data}->>'testerStage' = 'declined' THEN 1 ELSE 0 END`;
    if (table === 'early_access_campaigns') return `CASE ${data}->>'status'
      WHEN 'cancelled' THEN 2 WHEN 'completed' THEN 1 ELSE 0 END`;
    if (table === 'early_access_deliveries') return `CASE ${data}->>'status'
      WHEN 'sent' THEN 4 WHEN 'skipped' THEN 3 WHEN 'failed' THEN 2 WHEN 'sending' THEN 1 ELSE 0 END`;
    throw new Error('Invalid early access collection');
  }
  return `WHERE ${version(existing)} <= ${version('EXCLUDED.data')}
    AND (${version(existing)} < ${version('EXCLUDED.data')}
      OR (${priority(existing)}) <= (${priority('EXCLUDED.data')}))`;
}

// SQL heap order is not chain order (and timestamps can tie). Follow unique
// links. Never rewrite history, invent a missing parent or drop a legacy branch.
function orderedAudit(rows, anchor) {
  const next = new Map();
  const parents = new Set(rows.map(row => row.previousHash));
  function preserveHistory() {
    // Keep every row and the review warning. Append only to a terminal
    // entry, not a random last SQL row that might already have a child.
    // Timestamp ties resolve identically after a restart.
    const ordered = [...rows].sort((a, b) =>
      (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
      || String(a.auditId).localeCompare(String(b.auditId), 'en'));
    const tail = ordered.findLastIndex(row => row.entryHash && !parents.has(row.entryHash));
    if (tail >= 0) ordered.push(...ordered.splice(tail, 1));
    return ordered;
  }
  const seen = new Set([anchor || '']);
  for (const row of rows) {
    if (!row.entryHash || seen.has(row.entryHash) || next.has(row.previousHash)) return preserveHistory();
    seen.add(row.entryHash);
    next.set(row.previousHash, row);
  }
  const ordered = [];
  let key = anchor || '';
  while (next.has(key)) {
    const row = next.get(key);
    ordered.push(row);
    next.delete(key);
    key = row.entryHash;
  }
  return next.size ? preserveHistory() : ordered;
}
const DATABASE_URL_TLS_PARAMETERS = ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert'];
const RAILWAY_PRIVATE_HOST_SUFFIX = '.railway.internal';

function json(value) {
  return JSON.stringify(value ?? null);
}

function itemId(item, key) {
  if (key === 'user_id') return item.userId;
  if (key === 'result_id') return item.resultId;
  if (key === 'club_id') return item.clubId;
  if (key === 'item_id') return item.id;
  if (key === 'version_id') return item.versionId;
  if (key === 'admin_id') return item.adminId;
  if (key === 'audit_id') return item.auditId;
  if (key === 'request_id') return item.requestId;
  if (key === 'ticket_id') return item.ticketId;
  if (key === 'mail_id') return item.mailId;
  if (key === 'ban_id') return item.banId;
  if (key === 'invite_id') return item.inviteId;
  if (key === 'email_hash') return item.emailHash;
  if (key === 'campaign_id') return item.campaignId;
  if (key === 'delivery_id') return item.deliveryId;
  return item[key];
}

function normalizeSha256Fingerprint(value) {
  const normalized = String(value || '').replace(/[:\s]/g, '').toUpperCase();
  if (normalized && !/^[A-F0-9]{64}$/.test(normalized)) {
    throw new Error('DATABASE_SSL_CA_SHA256 must be a SHA-256 certificate fingerprint.');
  }
  return normalized;
}

function parseDatabaseUrl(databaseUrl) {
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error('DATABASE_URL must use the postgres or postgresql protocol.');
  }
  const tlsOverrides = DATABASE_URL_TLS_PARAMETERS.filter(name => parsed.searchParams.has(name));
  if (tlsOverrides.length) {
    throw new Error(`DATABASE_URL cannot contain TLS parameters (${tlsOverrides.join(', ')}); use DATABASE_SSL_* variables.`);
  }
  return parsed;
}

export function createDatabaseSslConfig(databaseUrl, env = process.env) {
  const parsedDatabaseUrl = parseDatabaseUrl(databaseUrl);
  const sslDisabled = env.DATABASE_SSL === '0';
  if (sslDisabled && isPublicHostedEnvironment(env)) {
    throw new Error('DATABASE_SSL cannot be disabled in hosted environments.');
  }
  if (sslDisabled) return false;

  const sslCa = String(env.DATABASE_SSL_CA || '').replace(/\\n/g, '\n').trim();
  const expectedCaFingerprint = normalizeSha256Fingerprint(env.DATABASE_SSL_CA_SHA256);
  const rejectUnauthorized = env.DATABASE_SSL_REJECT_UNAUTHORIZED !== '0';
  const railwayHostnameCompatibility = env.DATABASE_SSL_RAILWAY_PRIVATE_HOSTNAME_COMPAT === '1';

  if (!rejectUnauthorized && isPublicHostedEnvironment(env)) {
    throw new Error('DATABASE_SSL_REJECT_UNAUTHORIZED cannot be disabled in hosted environments.');
  }

  if (expectedCaFingerprint && !rejectUnauthorized) {
    throw new Error('DATABASE_SSL_CA_SHA256 requires DATABASE_SSL_REJECT_UNAUTHORIZED=1.');
  }
  if (expectedCaFingerprint && !sslCa) {
    throw new Error('DATABASE_SSL_CA_SHA256 requires DATABASE_SSL_CA.');
  }
  if (sslCa) {
    let caCertificate;
    try {
      caCertificate = new X509Certificate(sslCa);
    } catch {
      throw new Error('DATABASE_SSL_CA must contain a valid PEM certificate.');
    }
    if (!caCertificate.ca) {
      throw new Error('DATABASE_SSL_CA must contain a CA certificate.');
    }
    if (expectedCaFingerprint) {
      const actualFingerprint = normalizeSha256Fingerprint(caCertificate.fingerprint256);
      if (actualFingerprint !== expectedCaFingerprint) {
        throw new Error('DATABASE_SSL_CA does not match DATABASE_SSL_CA_SHA256.');
      }
    }
  }

  const ssl = {
    rejectUnauthorized,
    ...(sslCa ? { ca: sslCa } : {}),
  };

  if (railwayHostnameCompatibility) {
    if (!rejectUnauthorized || !sslCa || !expectedCaFingerprint) {
      throw new Error('Railway private-hostname compatibility requires verified TLS, a CA certificate, and its SHA-256 fingerprint.');
    }
    const databaseHostname = parsedDatabaseUrl.hostname.toLowerCase();
    if (!databaseHostname.endsWith(RAILWAY_PRIVATE_HOST_SUFFIX)) {
      throw new Error('Railway private-hostname compatibility is limited to *.railway.internal database hosts.');
    }
    ssl.checkServerIdentity = (hostname, certificate) => {
      const standardError = checkTlsServerIdentity(hostname, certificate);
      if (!standardError) return undefined;
      const normalizedHostname = String(hostname || '').replace(/\.$/, '').toLowerCase();
      if (standardError.code !== 'ERR_TLS_CERT_ALTNAME_INVALID' || normalizedHostname !== databaseHostname) {
        return standardError;
      }
      const railwayCertificateError = checkTlsServerIdentity('localhost', certificate);
      return railwayCertificateError || undefined;
    };
  }

  return ssl;
}

export function createPostgresStore(databaseUrl = process.env.DATABASE_URL, env = process.env, options = {}) {
  if (!databaseUrl) return null;
  const ssl = createDatabaseSslConfig(databaseUrl, env);
  const configuredConnectionTimeout = Number(env.DATABASE_POOL_CONNECTION_TIMEOUT_MS || 5_000);
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl,
    // A hosted writer reserves one connection; migrations and reads use the rest.
    max: Math.max(2, Number(env.DATABASE_POOL_SIZE) || 5),
    connectionTimeoutMillis: Number.isFinite(configuredConnectionTimeout) && configuredConnectionTimeout > 0
      ? configuredConnectionTimeout
      : 5_000,
  });
  return new PostgresStore(pool, options);
}

export class PostgresStore {
  constructor(pool, { onFatalSaveError = null } = {}) {
    this.pool = pool;
    this.onFatalSaveError = typeof onFatalSaveError === 'function' ? onFatalSaveError : null;
    this.fatalSaveErrorNotified = false;
    this.pendingSave = null;
    this.pendingStateFactory = null;
    this.lastSave = Promise.resolve();
    this.backgroundSaveQueued = false;
    this.lastSuccessfulSaveAt = null;
    this.lastFailedSaveAt = null;
    this.lastSaveErrorCode = null;
    this.lastHealthSuccessAt = null;
    this.lastHealthFailureAt = null;
    this.lastHealthErrorCode = null;
    this.stateRevision = 0;
    this.writerRequired = false;
    this.writer = null;
    this.writerQueue = Promise.resolve();
    this.closing = false;
  }

  // This session owns both the lock and all mutations. Losing the lock cannot
  // leave another connection free to commit writes on this process's behalf.
  async acquireWriter() {
    if (this.writerRequired || this.closing) throw new Error('Writer already requested or closed.');
    this.writerRequired = true;
    const client = await this.pool.connect();
    const lost = () => {
      if (this.writer !== client) return;
      this.writer = null;
      client.release(true);
      this.recordSaveFailure(Object.assign(new Error('Database writer session closed.'), { code: 'WRITER_SESSION_LOST' }));
    };
    client.on('error', lost);
    client.on('end', lost);
    try {
      // Stable, database-local Nine Below namespace. Session lock, not a
      // transaction lock: it must survive the reload and every commit.
      await client.query('SELECT pg_advisory_lock(1312967756, 1)');
      if (this.closing) throw new Error('Writer closed during handoff.');
      this.writer = client;
    } catch (error) {
      client.release(true);
      throw error;
    }
  }

  // Queue complete transactions, not individual statements, on the pinned
  // session. A waiter never falls back to another connection after lock loss.
  async writeConnection() {
    if (this.closing) throw new Error('Store is closing.');
    if (!this.writerRequired) return this.pool.connect();
    const previous = this.writerQueue;
    let release;
    this.writerQueue = new Promise(resolve => { release = resolve; });
    await previous;
    const client = this.writer;
    if (!client) {
      release();
      throw Object.assign(new Error('No database writer.'), { code: 'WRITER_SESSION_LOST' });
    }
    return { query: (...args) => client.query(...args), release };
  }

  async writeQuery(sql, values) {
    if (!this.writerRequired && !this.closing) return this.pool.query(sql, values);
    const client = await this.writeConnection();
    try {
      return await client.query(sql, values);
    } finally {
      client.release();
    }
  }

  async healthCheck({ timeoutMs = 3_000 } = {}) {
    const startedAt = Date.now();
    let timeout;
    try {
      const query = this.pool.query('SELECT 1 AS ok');
      const result = await Promise.race([
        query,
        new Promise((_, reject) => {
          timeout = setTimeout(() => {
            const error = new Error('Database health check timed out.');
            error.code = 'HEALTH_CHECK_TIMEOUT';
            reject(error);
          }, Math.max(500, Number(timeoutMs) || 3_000));
        }),
      ]);
      if (result?.rows?.[0]?.ok !== 1) throw new Error('Database health check returned an unexpected result.');
      this.lastHealthSuccessAt = Date.now();
      this.lastHealthErrorCode = null;
      return {
        ok: true,
        latencyMs: this.lastHealthSuccessAt - startedAt,
        checkedAt: this.lastHealthSuccessAt,
      };
    } catch (error) {
      this.lastHealthFailureAt = Date.now();
      this.lastHealthErrorCode = persistenceErrorCode(error?.code, 'DATABASE_QUERY_FAILED');
      return {
        ok: false,
        latencyMs: this.lastHealthFailureAt - startedAt,
        checkedAt: this.lastHealthFailureAt,
        errorCode: this.lastHealthErrorCode,
      };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  runtimeStatus() {
    return {
      savePending: !!this.pendingSave || !!this.pendingStateFactory,
      lastSuccessfulSaveAt: this.lastSuccessfulSaveAt,
      lastFailedSaveAt: this.lastFailedSaveAt,
      lastSaveErrorCode: this.lastSaveErrorCode,
      lastHealthSuccessAt: this.lastHealthSuccessAt,
      lastHealthFailureAt: this.lastHealthFailureAt,
      lastHealthErrorCode: this.lastHealthErrorCode,
    };
  }

  recordSaveSuccess() {
    this.lastSuccessfulSaveAt = Date.now();
    this.lastSaveErrorCode = null;
  }

  recordSaveFailure(error) {
    this.lastFailedSaveAt = Date.now();
    this.lastSaveErrorCode = persistenceErrorCode(error?.code, 'DATABASE_SAVE_FAILED');
    if (['STALE_STATE_WRITE', 'WRITER_SESSION_LOST'].includes(error?.code) && this.onFatalSaveError && !this.fatalSaveErrorNotified) {
      this.fatalSaveErrorNotified = true;
      try {
        this.onFatalSaveError(error);
      } catch {
        console.error('Postgres fatal-save handler failed:', this.lastSaveErrorCode);
      }
    }
  }

  async migrate() {
    if (this.migrated) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS golf9_meta (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    for (const [table, key] of COLLECTION_TABLES) {
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS golf9_${table} (
          ${key} TEXT PRIMARY KEY,
          data JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
    }
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS golf9_catalog_assets (
        url TEXT PRIMARY KEY,
        mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/webp', 'image/jpeg')),
        content BYTEA NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 4194304),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS golf9_early_access_signups_consent_idx
        ON golf9_early_access_signups ((data->>'consentStatus'));
      CREATE INDEX IF NOT EXISTS golf9_early_access_signups_stage_idx
        ON golf9_early_access_signups ((data->>'testerStage'));
      CREATE INDEX IF NOT EXISTS golf9_early_access_signups_signup_id_idx
        ON golf9_early_access_signups ((data->>'signupId'));
      CREATE INDEX IF NOT EXISTS golf9_early_access_signups_platforms_idx
        ON golf9_early_access_signups USING GIN ((data->'platforms'));
      CREATE INDEX IF NOT EXISTS golf9_early_access_campaigns_status_idx
        ON golf9_early_access_campaigns ((data->>'status'));
      CREATE INDEX IF NOT EXISTS golf9_early_access_deliveries_status_idx
        ON golf9_early_access_deliveries ((data->>'status'));
      CREATE INDEX IF NOT EXISTS golf9_early_access_deliveries_campaign_idx
        ON golf9_early_access_deliveries ((data->>'campaignId'));
    `);
    this.migrated = true;
  }

  async readCatalogAsset(url) {
    const { rows } = await this.pool.query('SELECT mime_type, content FROM golf9_catalog_assets WHERE url = $1', [url]);
    return rows[0] || null;
  }

  async load() {
    await this.migrate();
    const state = {
      users: [],
      sessions: [],
      results: [],
      rankedSeason: null,
      competitiveConfig: null,
      economyConfig: null,
      notificationConfig: null,
      availabilityConfig: null,
      afkConfig: null,
      forfeitConfig: null,
      releasePolicy: null,
      catalog: { live: [], draft: [], versions: [] },
      clubs: [],
      admins: [],
      adminSessions: [],
      adminAudit: [],
      adminRecoveryRequests: [],
      accountDeletionRequests: [],
      providerTransactions: [],
      supportTickets: [],
      mailEntries: [],
      bans: [],
      inviteCodes: [],
      earlyAccessConfig: null,
      earlyAccessSignups: [],
      earlyAccessCampaigns: [],
      earlyAccessDeliveries: [],
    };

    const meta = await this.pool.query('SELECT key, value FROM golf9_meta');
    for (const row of meta.rows) {
      if (META_KEYS.includes(row.key)) state[row.key] = row.value;
      if (row.key === 'auditAnchor') state.auditAnchor = row.value;
      if (row.key === 'stateRevision') this.stateRevision = Math.max(0, Number(row.value) || 0);
    }

    for (const [table] of COLLECTION_TABLES) {
      const rows = await this.pool.query(`SELECT data FROM golf9_${table}`);
      const values = rows.rows.map(row => row.data);
      if (table === 'catalog_live') state.catalog.live = values;
      else if (table === 'catalog_draft') state.catalog.draft = values;
      else if (table === 'catalog_versions') state.catalog.versions = values;
      else if (table === 'admin_sessions') state.adminSessions = values;
      else if (table === 'admin_audit') state.adminAudit = orderedAudit(values, state.auditAnchor);
      else if (table === 'admin_recovery_requests') state.adminRecoveryRequests = values;
      else if (table === 'account_deletion_requests') state.accountDeletionRequests = values;
      else if (table === 'provider_transactions') state.providerTransactions = values;
      else if (table === 'support_tickets') state.supportTickets = values;
      else if (table === 'mail_entries') state.mailEntries = values;
      else if (table === 'invite_codes') state.inviteCodes = values;
      else if (table === 'early_access_signups') state.earlyAccessSignups = values;
      else if (table === 'early_access_campaigns') state.earlyAccessCampaigns = values;
      else if (table === 'early_access_deliveries') state.earlyAccessDeliveries = values;
      else state[table] = values;
    }

    return state;
  }

  async save(state, artwork = null, retention = null) {
    await this.migrate();
    const client = await this.writeConnection();
    try {
      await client.query('BEGIN');
      const revisionResult = await client.query("SELECT value FROM golf9_meta WHERE key = 'stateRevision' FOR UPDATE");
      const storedRevision = Math.max(0, Number(revisionResult.rows[0]?.value) || 0);
      if (storedRevision !== this.stateRevision) {
        const error = new Error('Another server instance advanced the persistent state. This instance is fenced from writing.');
        error.code = 'STALE_STATE_WRITE';
        throw error;
      }
      const nextRevision = storedRevision + 1;
      // Append only. Keep binary data out of collection rewrites and load().
      if (artwork) {
        await client.query('INSERT INTO golf9_catalog_assets (url, mime_type, content) VALUES ($1, $2, $3)',
          [artwork.asset.url, artwork.asset.mimeType, artwork.bytes]);
      }
      for (const key of META_KEYS) {
        await client.query(`
          INSERT INTO golf9_meta (key, value, updated_at)
          VALUES ($1, $2::jsonb, NOW())
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        `, [key, json(state[key])]);
      }

      const collections = {
        users: state.users || [],
        sessions: state.sessions || [],
        results: state.results || [],
        clubs: state.clubs || [],
        catalog_live: state.catalog?.live || [],
        catalog_draft: state.catalog?.draft || [],
        catalog_versions: state.catalog?.versions || [],
        admins: state.admins || [],
        admin_sessions: state.adminSessions || [],
        admin_audit: state.adminAudit || [],
        admin_recovery_requests: state.adminRecoveryRequests || [],
        account_deletion_requests: state.accountDeletionRequests || [],
        provider_transactions: state.providerTransactions || [],
        support_tickets: state.supportTickets || [],
        mail_entries: state.mailEntries || [],
        bans: state.bans || [],
        invite_codes: state.inviteCodes || [],
        early_access_signups: state.earlyAccessSignups || [],
        early_access_campaigns: state.earlyAccessCampaigns || [],
        early_access_deliveries: state.earlyAccessDeliveries || [],
      };

      for (const [table, key] of COLLECTION_TABLES) {
        const mergeByUpdatedAt = ['early_access_signups', 'early_access_campaigns', 'early_access_deliveries'].includes(table);
        const appendOnly = table === 'admin_audit';
        if (!mergeByUpdatedAt && !appendOnly) await client.query(`DELETE FROM golf9_${table}`);
        const rows = [];
        for (const item of collections[table]) {
          const id = itemId(item, key);
          if (!id) continue;
          rows.push([String(id), json(item)]);
        }
        // Keep timestamp-merged early-access rows sequential so duplicate IDs
        // retain the existing last/newest-update semantics. Ordinary snapshots
        // and append-only audit rows can be inserted in bounded batches instead
        // of paying a database round trip for every account/catalog/audit item.
        const batchSize = mergeByUpdatedAt ? 1 : 200;
        for (let offset = 0; offset < rows.length; offset += batchSize) {
          const batch = rows.slice(offset, offset + batchSize);
          const values = batch.map((_, index) => `($${index * 2 + 1}, $${index * 2 + 2}::jsonb, NOW())`).join(', ');
          const conflictClause = mergeByUpdatedAt
            ? ` ON CONFLICT (${key}) DO UPDATE
                  SET data = EXCLUDED.data, updated_at = NOW()
                ${earlyAccessWriteGuard(table)}`
            : appendOnly ? ` ON CONFLICT (${key}) DO NOTHING` : '';
          await client.query(
            `INSERT INTO golf9_${table} (${key}, data, updated_at) VALUES ${values}${conflictClause}`,
            batch.flat()
          );
        }
      }
      // Merged signup rows don't disappear on snapshot replacement. Commit
      // expiry with feedback cleanup, never deleting a newer subscription.
      if (retention?.removedSignupIds?.length) {
        const active = new Set((state.earlyAccessSignups || []).map(row => row.signupId));
        const ids = retention.removedSignupIds.filter(id => !active.has(id));
        if (ids.length) await client.query(`
          DELETE FROM golf9_early_access_signups
           WHERE data->>'signupId' = ANY($1::text[])
             AND data->>'consentStatus' IN ('pending', 'unsubscribed')
             AND COALESCE((data->>'updatedAt')::numeric, 0) <= $2
        `, [ids, retention.at]);
      }
      if (retention?.deliveryIds?.length) {
        const live = new Set((state.earlyAccessDeliveries || []).map(row => row.deliveryId));
        await client.query(`
          DELETE FROM golf9_early_access_deliveries
           WHERE delivery_id = ANY($1::text[])
             AND data->>'status' IN ('sent', 'skipped', 'failed')
             AND (data->>'updatedAt')::numeric BETWEEN 1 AND $2
        `, [retention.deliveryIds.filter(id => !live.has(id)), retention.deliveryCutoff]);
      }
      // Ordinary saves stay append-only. Advance the boundary only in
      // the same transaction as removal of the exact expired prefix.
      if (retention?.auditIds?.length) {
        const ids = new Set(retention.auditIds);
        if (!state.auditAnchor || state.adminAudit.some(row => ids.has(row.auditId))) {
          throw new Error('Audit retention boundary mismatch');
        }
        const removed = await client.query(`
          DELETE FROM golf9_admin_audit
           WHERE audit_id = ANY($1::text[])
             AND (data->>'createdAt')::numeric BETWEEN 1 AND $2
           RETURNING audit_id
        `, [retention.auditIds, retention.auditThrough]);
        if (removed.rows.length !== ids.size) throw new Error('Incomplete audit retirement');
        await client.query(`
          INSERT INTO golf9_meta (key, value, updated_at) VALUES ('auditAnchor', $1::jsonb, NOW())
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        `, [json(state.auditAnchor)]);
      }
      await client.query(`
        INSERT INTO golf9_meta (key, value, updated_at)
        VALUES ('stateRevision', $1::jsonb, NOW())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      `, [json(nextRevision)]);
      await client.query('COMMIT');
      this.stateRevision = nextRevision;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async claimEarlyAccessDelivery({ now = Date.now(), leaseMs = 5 * 60 * 1000, maxAttempts = 5 } = {}) {
    await this.migrate();
    const client = await this.writeConnection();
    try {
      await client.query('BEGIN');
      const candidate = await client.query(`
        SELECT delivery_id, data
          FROM golf9_early_access_deliveries
         WHERE (
           (data->>'status' = 'queued' AND COALESCE((data->>'nextAttemptAt')::numeric, 0) <= $1)
           OR (data->>'status' = 'sending' AND COALESCE((data->>'leaseExpiresAt')::numeric, 0) <= $1)
         )
           AND COALESCE((data->>'attempts')::integer, 0) < $2
         ORDER BY COALESCE((data->>'nextAttemptAt')::numeric, 0), updated_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      `, [now, maxAttempts]);
      const row = candidate.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return null;
      }
      const delivery = {
        ...row.data,
        status: 'sending',
        attempts: Math.max(0, Number(row.data?.attempts) || 0) + 1,
        leaseExpiresAt: now + leaseMs,
        updatedAt: now,
      };
      await client.query(`
        UPDATE golf9_early_access_deliveries
           SET data = $2::jsonb, updated_at = NOW()
         WHERE delivery_id = $1
      `, [row.delivery_id, json(delivery)]);
      const campaignResult = await client.query('SELECT data FROM golf9_early_access_campaigns WHERE campaign_id = $1', [delivery.campaignId]);
      const signupResult = await client.query("SELECT data FROM golf9_early_access_signups WHERE data->>'signupId' = $1 LIMIT 1", [delivery.signupId]);
      await client.query('COMMIT');
      return {
        delivery,
        campaign: campaignResult.rows[0]?.data || null,
        signup: signupResult.rows[0]?.data || null,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async saveEarlyAccessQueueContext({ delivery, campaign, signup }) {
    const records = [
      ['early_access_deliveries', 'delivery_id', delivery?.deliveryId, delivery],
      ['early_access_campaigns', 'campaign_id', campaign?.campaignId, campaign],
    ].filter(([, , id, data]) => id && data);
    if (!records.length && !signup?.emailHash) return;
    const client = await this.writeConnection();
    try {
      await client.query('BEGIN');
      for (const [table, key, id, data] of records) {
        await client.query(`
          INSERT INTO golf9_${table} (${key}, data, updated_at)
          VALUES ($1, $2::jsonb, NOW())
          ON CONFLICT (${key}) DO UPDATE
            SET data = EXCLUDED.data, updated_at = NOW()
          ${earlyAccessWriteGuard(table)}
        `, [String(id), json(data)]);
      }
      if (signup?.emailHash && signup.signupId && signup.consentStatus === 'confirmed'
          && !signup.erasedAt && !signup.unsubscribedAt
          && (signup.needsReconfirmation === undefined || signup.needsReconfirmation === false)
          && Number.isSafeInteger(signup.consentRefreshedAt) && signup.consentRefreshedAt > 0) {
        const queueOwnedFields = {
          testerStage: signup.testerStage,
          selectedAt: signup.selectedAt,
          invitedAt: signup.invitedAt,
          // Activation belongs to the account lifecycle, never the mail queue.
          updatedAt: signup.updatedAt,
        };
        await client.query(`
          UPDATE golf9_early_access_signups
             SET data = data || $2::jsonb, updated_at = NOW()
           WHERE email_hash = $1
             AND data->>'consentStatus' = 'confirmed'
             AND COALESCE(data->>'erasedAt', '') = ''
             AND COALESCE(data->>'unsubscribedAt', '') = ''
             AND data->>'signupId' = $3
             AND data->'consentRefreshedAt' = to_jsonb($4::bigint)
             AND COALESCE(data->'needsReconfirmation', 'false'::jsonb) = 'false'::jsonb
             AND (data->>'testerStage' = $2::jsonb->>'testerStage'
               OR (data->>'testerStage' = 'selected' AND $2::jsonb->>'testerStage' = 'onboarding')
               OR (data->>'testerStage' = 'ready' AND $2::jsonb->>'testerStage' = 'invited'))
             AND COALESCE((data->>'updatedAt')::numeric, 0) <= $5
        `, [String(signup.emailHash), json(queueOwnedFields), signup.signupId,
          String(signup.consentRefreshedAt), signup.updatedAt]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getEarlyAccessSignup(signupId) {
    const result = await this.pool.query(
      "SELECT data FROM golf9_early_access_signups WHERE data->>'signupId' = $1 LIMIT 1",
      [String(signupId || '')],
    );
    return result.rows[0]?.data || null;
  }

  async saveEarlyAccessSignup(signup) {
    if (!signup?.emailHash) return;
    await this.writeQuery(`
      INSERT INTO golf9_early_access_signups (email_hash, data, updated_at)
      VALUES ($1, $2::jsonb, NOW())
      ON CONFLICT (email_hash) DO UPDATE
        SET data = EXCLUDED.data, updated_at = NOW()
      ${earlyAccessWriteGuard('early_access_signups')}
    `, [String(signup.emailHash), json(signup)]);
  }

  async mutateMailClaim({ userId, mailId }, mutate) {
    const operation = this.lastSave.then(async () => {
      await this.migrate();
      const client = await this.writeConnection();
      try {
        await client.query('BEGIN');
        const revisionResult = await client.query("SELECT value FROM golf9_meta WHERE key = 'stateRevision' FOR UPDATE");
        const storedRevision = Math.max(0, Number(revisionResult.rows[0]?.value) || 0);
        if (storedRevision !== this.stateRevision) {
          const error = new Error('Another server instance advanced the persistent state. This instance is fenced from writing.');
          error.code = 'STALE_STATE_WRITE';
          throw error;
        }
        const userResult = await client.query('SELECT data FROM golf9_users WHERE user_id = $1 FOR UPDATE', [String(userId)]);
        const mailResult = await client.query('SELECT data FROM golf9_mail_entries WHERE mail_id = $1 FOR UPDATE', [String(mailId)]);
        if (!userResult.rows[0]?.data || !mailResult.rows[0]?.data) {
          await client.query('ROLLBACK');
          return { error: 'Mail not found.', status: 404 };
        }
        const user = structuredClone(userResult.rows[0].data);
        const mail = structuredClone(mailResult.rows[0].data);
        const result = mutate(user, mail);
        if (result?.error) {
          await client.query('ROLLBACK');
          return result;
        }
        await client.query('UPDATE golf9_users SET data = $2::jsonb, updated_at = NOW() WHERE user_id = $1', [String(userId), json(user)]);
        await client.query('UPDATE golf9_mail_entries SET data = $2::jsonb, updated_at = NOW() WHERE mail_id = $1', [String(mailId), json(mail)]);
        const nextRevision = storedRevision + 1;
        await client.query(`
          INSERT INTO golf9_meta (key, value, updated_at)
          VALUES ('stateRevision', $1::jsonb, NOW())
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        `, [json(nextRevision)]);
        await client.query('COMMIT');
        this.stateRevision = nextRevision;
        return { result, user, mail };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    });
    this.lastSave = operation.then(() => this.recordSaveSuccess()).catch(error => {
      this.recordSaveFailure(error);
    });
    return operation;
  }

  // Authentication handoffs must be committed before returning success or
  // exchanging a one-use provider code. Unlike background flush(), errors propagate.
  saveCritical(stateFactory, artwork = null, retention = null) {
    if (this.pendingSave) clearTimeout(this.pendingSave);
    this.pendingSave = null;
    this.pendingStateFactory = null;
    const operation = this.lastSave.then(() => this.save(stateFactory(), artwork, retention));
    this.lastSave = operation.then(() => this.recordSaveSuccess()).catch(error => {
      this.recordSaveFailure(error);
    });
    return operation;
  }

  scheduleSave(stateFactory) {
    if (this.pendingSave) clearTimeout(this.pendingSave);
    this.pendingStateFactory = stateFactory;
    this.pendingSave = setTimeout(() => {
      this.pendingSave = null;
      this.queueBackgroundSave();
    }, Number(process.env.DATABASE_SAVE_DEBOUNCE_MS || 150));
  }

  queueBackgroundSave() {
    if (this.backgroundSaveQueued) return;
    this.backgroundSaveQueued = true;
    this.lastSave = this.lastSave.then(async () => {
      this.backgroundSaveQueued = false;
      // Capture only when this write can actually begin. Repeated background
      // saves coalesce into one latest-state write, not a backlog of stale copies.
      const factory = this.pendingStateFactory;
      this.pendingStateFactory = null;
      if (!factory) return;
      await this.save(factory());
      this.recordSaveSuccess();
    }).catch(error => {
      this.recordSaveFailure(error);
      console.error('Postgres save failed:', this.lastSaveErrorCode);
    });
  }

  async flush() {
    if (this.pendingSave) {
      clearTimeout(this.pendingSave);
      this.pendingSave = null;
    }
    if (this.pendingStateFactory) this.queueBackgroundSave();
    await this.lastSave;
  }

  async close() {
    await this.flush();
    this.closing = true;
    await this.writerQueue;
    const client = this.writer;
    this.writer = null;
    // Discard rather than pool a session holding an advisory lock.
    if (client) client.release(true);
    await this.pool.end();
  }
}
