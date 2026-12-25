import crypto from 'crypto';
import { publicEconomyCatalog } from './economy.js';
import { decryptEarlyAccessContact, encryptEarlyAccessContact } from './earlyAccess.js';
import { publicCosmeticCatalog, publicUserProfile } from './progression.js';
import {
  buildTotpUri,
  decryptMfaSecret,
  encryptMfaSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  matchingTotpCounter,
  normalizeRecoveryCode,
  totpQrDataUrl,
} from './adminMfa.js';
import {
  credentialVerifierMatches,
  isPublicHostedEnvironment,
  normalizeCredentialVerifier,
  persistentCredentialVerifier,
} from './securityTokens.js';

const ADMIN_SESSION_TTL_MS = 1000 * 60 * 60 * 8;
const ADMIN_MFA_TTL_MS = 1000 * 60 * 5;
const ADMIN_MFA_ENROLLMENT_TTL_MS = 1000 * 60 * 10;
const ADMIN_PRE_MFA_SESSION_TTL_MS = 1000 * 60 * 10;
const ADMIN_MFA_FAILURE_THRESHOLD = 8;
const ADMIN_MFA_LOCK_MS = 1000 * 60 * 15;
const ADMIN_LOGIN_LOCK_THRESHOLD = 5;
const ADMIN_LOGIN_LOCK_MS = 1000 * 60 * 15;
const ADMIN_RECOVERY_TTL_MS = 1000 * 60 * 15;
const ADMIN_RECOVERY_MAX_ATTEMPTS = 5;
const ADMIN_RECOVERY_COOLDOWN_MS = 1000 * 60 * 10;
const SUPPORT_TICKET_MAX_LENGTH = 3000;
const SUPPORT_ACTIVE_TICKET_LIMIT_PER_USER = 25;
const SUPPORT_TOTAL_TICKET_LIMIT_PER_USER = 250;
const SUPPORT_ACCESS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ADMIN_REASON_MAX_LENGTH = 240;
const ADMIN_PASSWORD_MIN_LENGTH = 12;

const ROLE_PERMISSIONS = {
  owner: ['*'],
  admin: [
    'users:read',
    'users:write',
    'invites:read',
    'invites:write',
    'support:read',
    'support:write',
    'support:piiRead',
    'users:deviceRead',
    'audit:piiRead',
    'economy:write',
    'cosmetics:write',
    'moderation:write',
    'audit:read',
    'catalog:read',
    'catalog:write',
    'clubs:write',
    'competitive:read',
    'competitive:write',
    'notifications:read',
    'notifications:write',
    'mail:read',
    'mail:write',
    'availability:read',
    'availability:write',
    'metrics:read',
    'earlyAccess:read',
    'earlyAccess:write',
    'earlyAccess:piiRead',
    'earlyAccess:erase',
    'earlyAccess:export',
    'earlyAccess:send',
  ],
  support: ['users:read', 'invites:read', 'support:read', 'support:write', 'support:piiRead', 'catalog:read', 'mail:read', 'mail:write', 'availability:read', 'metrics:read', 'earlyAccess:read', 'earlyAccess:write'],
  moderator: ['users:read', 'support:read', 'moderation:write', 'audit:read', 'catalog:read', 'availability:read', 'metrics:read'],
  economy: ['users:read', 'economy:write', 'cosmetics:write', 'catalog:read', 'catalog:write', 'competitive:read', 'mail:read', 'mail:write', 'availability:read', 'metrics:read'],
  readOnly: ['users:read', 'support:read', 'audit:read', 'catalog:read', 'competitive:read', 'mail:read', 'availability:read', 'metrics:read'],
};

const VALID_ROLES = Object.keys(ROLE_PERMISSIONS);
const VALID_TICKET_STATUSES = new Set(['open', 'in_review', 'waiting_on_player', 'resolved', 'closed']);
const VALID_MODERATION_TYPES = new Set(['account_ban', 'device_ban', 'suspension', 'chat_mute']);
const INVITE_CODE_MAX_LENGTH = 32;
const ADMIN_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function now() {
  return Date.now();
}

function safeString(value, maxLength = 120) {
  return String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function normalizeEmail(value) {
  const email = safeString(value, 120).toLowerCase();
  return email && ADMIN_EMAIL_PATTERN.test(email) ? email : '';
}

function generateTemporaryPassword() {
  return `${crypto.randomBytes(9).toString('base64url')}Aa9!`;
}

function generateMfaCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function validateAdminPassword(password) {
  const value = String(password || '');
  if (value.length < ADMIN_PASSWORD_MIN_LENGTH) return `Admin passwords must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters.`;
  if (!/[a-z]/.test(value)) return 'Admin passwords must include a lowercase letter.';
  if (!/[A-Z]/.test(value)) return 'Admin passwords must include an uppercase letter.';
  if (!/[0-9]/.test(value)) return 'Admin passwords must include a number.';
  if (!/[^A-Za-z0-9]/.test(value)) return 'Admin passwords must include a symbol.';
  return null;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const passwordHash = crypto.pbkdf2Sync(String(password || ''), salt, 120_000, 32, 'sha256').toString('hex');
  return { salt, passwordHash };
}

function verifyPassword(password, salt, passwordHash) {
  if (!salt || !passwordHash) return false;
  return hashPassword(String(password || ''), salt).passwordHash === passwordHash;
}

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function safeHashEqual(left, right) {
  const leftBuffer = Buffer.from(String(left || ''));
  const rightBuffer = Buffer.from(String(right || ''));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function recoveryMfaHash(adminId, code) {
  return persistentCredentialVerifier(normalizeRecoveryCode(code), `admin-mfa-recovery:${adminId}`);
}

function resetAuthenticator(admin) {
  admin.mfaSecretHash = '';
  admin.mfaSecretEncrypted = '';
  admin.mfaPendingSecretEncrypted = '';
  admin.mfaPendingCreatedAt = null;
  admin.mfaRecoveryCodeHashes = [];
  admin.mfaEnrolledAt = null;
  admin.mfaMethod = admin.mfaEnabled === false ? 'none' : 'pending';
}

// Keep a closed case count by day, never a cross-reference to the player,
// another case or match history. Rebuild by allowlist, including on reload.
function erasedCase(ticket) {
  const day = Math.floor((Number(ticket.updatedAt) || now()) / 86400000) * 86400000;
  return {
    ticketId: String(ticket.ticketId), accountErased: true, userId: null,
    source: ticket.source === 'early_access' ? 'early_access' : 'in_app', category: 'general', status: 'closed',
    createdAt: day, updatedAt: day,
  };
}

export function erasePlayerSupportTickets(store, userId) {
  if (!userId) return;
  store.supportTickets = store.supportTickets.map(ticket =>
    ticket.userId === userId ? erasedCase({ ticketId: crypto.randomUUID(), updatedAt: now() }) : ticket
  );
}

export function eraseSignupFeedback(store, signupIds, at = now()) {
  const targets = new Set(signupIds.filter(Boolean));
  if (!targets.size) return 0;
  let count = 0;
  store.supportTickets = store.supportTickets.map(ticket => {
    if (!targets.has(ticket.earlyAccessSignupId)) return ticket;
    count += 1;
    return erasedCase({ ticketId: crypto.randomUUID(), updatedAt: at, source: 'early_access' });
  });
  return count;
}

// Older deletions left encrypted content behind. Exclude those cases from
// support access without silently migrating historical records on startup.
function isDeletedCase(ticket) {
  return ticket.accountErased === true || String(ticket.userId || '').startsWith('deleted:');
}

export function isOpenSupportTicket(ticket) {
  return !isDeletedCase(ticket) && !['resolved', 'closed'].includes(ticket.status);
}

function supportPrivatePayload(ticket) {
  const protectedPayload = decryptEarlyAccessContact(ticket?.protectedPayloadEncrypted, process.env) || {};
  return {
    displayName: safeString(protectedPayload.displayName ?? ticket?.displayName, 40),
    contactName: safeString(protectedPayload.contactName ?? ticket?.contactName ?? ticket?.displayName, 80),
    contactEmail: normalizeEmail(protectedPayload.contactEmail ?? ticket?.contactEmail),
    website: safeString(protectedPayload.website ?? ticket?.website, 160),
    subject: safeString(protectedPayload.subject ?? ticket?.subject ?? 'Player support request', 100),
    message: safeString(protectedPayload.message ?? ticket?.message, SUPPORT_TICKET_MAX_LENGTH),
    notes: Array.isArray(protectedPayload.notes)
      ? protectedPayload.notes
      : (Array.isArray(ticket?.notes) ? ticket.notes : []),
  };
}

function protectSupportPrivatePayload(ticket, payload) {
  ticket.protectedPayloadEncrypted = encryptEarlyAccessContact(payload, process.env);
  ticket.displayName = '';
  ticket.contactName = '';
  ticket.contactEmail = '';
  ticket.website = '';
  ticket.subject = 'Protected support request';
  ticket.message = '';
  ticket.notes = [];
  return ticket;
}

function rolePermissions(role) {
  return ROLE_PERMISSIONS[role] || [];
}

export function adminHasPermission(admin, permission) {
  const permissions = rolePermissions(admin?.role);
  return permissions.includes('*') || permissions.includes(permission);
}

export function adminRoleOptions() {
  return VALID_ROLES.map(role => ({ role, permissions: rolePermissions(role) }));
}

function publicAdmin(admin) {
  return {
    adminId: admin.adminId,
    displayName: admin.displayName,
    email: admin.email || null,
    role: admin.role,
    mfaEnabled: admin.mfaEnabled !== false,
    mfaMethod: admin.mfaEnabled === false ? 'none' : admin.mfaMethod,
    authenticatorConfigured: admin.mfaMethod === 'totp' && !!admin.mfaSecretEncrypted,
    recoveryCodesRemaining: Array.isArray(admin.mfaRecoveryCodeHashes) ? admin.mfaRecoveryCodeHashes.length : 0,
    createdAt: admin.createdAt,
    lastLoginAt: admin.lastLoginAt || null,
    disabledAt: admin.disabledAt || null,
    lockedUntil: admin.lockedUntil || null,
    passwordChangedAt: admin.passwordChangedAt || null,
    recoveryEnabled: !!admin.email,
    permissions: rolePermissions(admin.role),
  };
}

function publicPreMfaAdmin(admin) {
  return {
    displayName: admin.displayName,
    mfaEnabled: admin.mfaEnabled !== false,
    mfaMethod: admin.mfaEnabled === false ? 'none' : admin.mfaMethod,
    authenticatorConfigured: admin.mfaMethod === 'totp' && !!admin.mfaSecretEncrypted,
  };
}

function ensureArray(store, key) {
  if (!Array.isArray(store[key])) store[key] = [];
  return store[key];
}

export function normalizeAdminStore(store) {
  ensureArray(store, 'admins');
  ensureArray(store, 'adminSessions');
  ensureArray(store, 'adminAudit');
  ensureArray(store, 'adminRecoveryRequests');
  ensureArray(store, 'supportTickets');
  ensureArray(store, 'bans');
  ensureArray(store, 'inviteCodes');

  store.admins = store.admins
    .filter(admin => admin?.adminId && admin?.displayName)
    .map(admin => {
      const adminId = String(admin.adminId);
      const mfaEnabled = admin.mfaEnabled !== false;
      const mfaSecretEncrypted = String(admin.mfaSecretEncrypted || '');
      const rawMfaSecretHash = String(admin.mfaSecretHash || '');
      const mfaSecretHash = rawMfaSecretHash
        ? normalizeCredentialVerifier(rawMfaSecretHash, `admin-legacy-mfa:${adminId}`)
        : '';
      const inferredMfaMethod = !mfaEnabled
        ? 'none'
        : mfaSecretEncrypted
          ? 'totp'
          : mfaSecretHash
            ? 'legacy'
            : 'pending';
      return {
        adminId,
        displayName: safeString(admin.displayName, 40),
        email: normalizeEmail(admin.email),
        role: VALID_ROLES.includes(admin.role) ? admin.role : 'readOnly',
        salt: String(admin.salt || ''),
        passwordHash: String(admin.passwordHash || ''),
        mfaSecretHash,
        mfaSecretEncrypted,
        mfaPendingSecretEncrypted: String(admin.mfaPendingSecretEncrypted || ''),
        mfaPendingCreatedAt: Number(admin.mfaPendingCreatedAt) || null,
        mfaRecoveryCodeHashes: Array.isArray(admin.mfaRecoveryCodeHashes)
          ? admin.mfaRecoveryCodeHashes.map(value => String(value)).filter(value => value.startsWith('v1:')).slice(0, 20)
          : [],
        mfaEnrolledAt: Number(admin.mfaEnrolledAt) || null,
        mfaMethod: ['none', 'pending', 'legacy', 'totp'].includes(admin.mfaMethod)
          ? admin.mfaMethod
          : inferredMfaMethod,
        mfaEnabled,
        mfaFailedAttempts: Math.max(0, Number(admin.mfaFailedAttempts) || 0),
        mfaLockedUntil: Number(admin.mfaLockedUntil) || null,
        lastAcceptedTotpCounter: Number.isSafeInteger(admin.lastAcceptedTotpCounter) ? admin.lastAcceptedTotpCounter : null,
        authVersion: Math.max(1, Number(admin.authVersion) || 1),
        recoveryFailedAttempts: Math.max(0, Number(admin.recoveryFailedAttempts) || 0),
        recoveryLockedUntil: Number(admin.recoveryLockedUntil) || null,
        createdAt: Number(admin.createdAt) || now(),
        lastLoginAt: Number(admin.lastLoginAt) || null,
        disabledAt: Number(admin.disabledAt) || null,
        failedLoginCount: Math.max(0, Number(admin.failedLoginCount) || 0),
        lastFailedLoginAt: Number(admin.lastFailedLoginAt) || null,
        lockedUntil: Number(admin.lockedUntil) || null,
        passwordChangedAt: Number(admin.passwordChangedAt) || null,
      };
    });

  store.adminSessions = store.adminSessions
    .filter(session => session?.token && session?.adminId && Number(session.expiresAt) > now())
    .map(session => ({
      token: normalizeCredentialVerifier(session.token, 'admin-session'),
      adminId: String(session.adminId),
      expiresAt: Number(session.expiresAt),
      mfaVerifiedAt: Number(session.mfaVerifiedAt) || null,
      mfaEnrollmentRequired: !!session.mfaEnrollmentRequired,
      challengeExpiresAt: Number(session.challengeExpiresAt) || Number(session.createdAt) + ADMIN_PRE_MFA_SESSION_TTL_MS,
      authVersion: Math.max(1, Number(session.authVersion) || 1),
      createdAt: Number(session.createdAt) || now(),
      ipHash: String(session.ipHash || ''),
      userAgent: safeString(session.userAgent, 180),
    }));

  store.adminAudit = store.adminAudit
    .filter(entry => entry?.auditId);

  store.adminRecoveryRequests = store.adminRecoveryRequests
    .filter(request => request?.requestId && request?.adminId)
    .map(request => ({
      requestId: String(request.requestId),
      adminId: String(request.adminId),
      email: normalizeEmail(request.email),
      codeHash: String(request.codeHash || ''),
      createdAt: Number(request.createdAt) || now(),
      expiresAt: Number(request.expiresAt) || now(),
      attempts: Math.max(0, Number(request.attempts) || 0),
      usedAt: Number(request.usedAt) || null,
      ipHash: String(request.ipHash || ''),
      userAgent: safeString(request.userAgent, 180),
    }))
    .filter(request => request.expiresAt > now() || request.usedAt)
    .slice(-100);

  store.supportTickets = store.supportTickets
    .filter(ticket => ticket?.ticketId)
    .map(ticket => ticket.accountErased === true ? erasedCase(ticket) : ({
      ticketId: String(ticket.ticketId),
      userId: ticket.userId ? String(ticket.userId) : null,
      displayName: safeString(ticket.displayName, 40),
      contactName: safeString(ticket.contactName || ticket.displayName, 80),
      contactEmail: normalizeEmail(ticket.contactEmail),
      earlyAccessSignupId: ticket.earlyAccessSignupId ? String(ticket.earlyAccessSignupId) : null,
      protectedPayloadEncrypted: String(ticket.protectedPayloadEncrypted || ''),
      source: ['in_app', 'ninebelow', 'potterwell'].includes(ticket.source) ? ticket.source : 'in_app',
      website: safeString(ticket.website, 160),
      publicReference: safeString(ticket.publicReference, 24).toUpperCase() || null,
      publicAccessTokenHash: ticket.publicAccessTokenHash ? String(ticket.publicAccessTokenHash) : null,
      publicAccessExpiresAt: Number(ticket.publicAccessExpiresAt) || null,
      publicAccessRevokedAt: Number(ticket.publicAccessRevokedAt) || null,
      category: safeString(ticket.category || 'general', 40),
      status: VALID_TICKET_STATUSES.has(ticket.status) ? ticket.status : 'open',
      closedAt: ['resolved', 'closed'].includes(ticket.status)
        ? Number(ticket.closedAt) || Number(ticket.updatedAt) || null : null,
      subject: safeString(ticket.subject || 'Player support request', 100),
      message: safeString(ticket.message, SUPPORT_TICKET_MAX_LENGTH),
      deviceHash: ticket.deviceHash ? String(ticket.deviceHash) : null,
      createdAt: Number(ticket.createdAt) || now(),
      updatedAt: Number(ticket.updatedAt) || Number(ticket.createdAt) || now(),
      assignedAdminId: ticket.assignedAdminId ? String(ticket.assignedAdminId) : null,
      notes: Array.isArray(ticket.notes) ? ticket.notes.slice(-100).map(note => ({
        noteId: String(note?.noteId || crypto.randomUUID()),
        authorType: ['admin', 'requester', 'system'].includes(note?.authorType)
          ? note.authorType
          : (note?.adminId ? 'admin' : 'system'),
        adminId: note?.adminId ? String(note.adminId) : null,
        adminName: safeString(note?.adminName, 40),
        requesterName: safeString(note?.requesterName, 80),
        text: safeString(note?.text, 1200),
        public: note?.public === true,
        createdAt: Number(note?.createdAt) || now(),
      })).filter(note => note.text) : [],
    }));

  for (const ticket of store.supportTickets) {
    if (isDeletedCase(ticket)) continue;
    const payload = supportPrivatePayload(ticket);
    if (!ticket.protectedPayloadEncrypted || ticket.notes.length > 0 || ticket.message || ticket.contactEmail || ticket.contactName || ticket.displayName || ticket.website) {
      protectSupportPrivatePayload(ticket, payload);
    }
  }

  store.bans = store.bans
    .filter(ban => ban?.banId)
    .map(ban => ({
      banId: String(ban.banId),
      type: VALID_MODERATION_TYPES.has(ban.type) ? ban.type : 'account_ban',
      userId: ban.userId ? String(ban.userId) : null,
      deviceHash: ban.deviceHash ? String(ban.deviceHash) : null,
      reason: safeString(ban.reason, ADMIN_REASON_MAX_LENGTH),
      createdAt: Number(ban.createdAt) || now(),
      expiresAt: Number(ban.expiresAt) || null,
      revokedAt: Number(ban.revokedAt) || null,
      createdBy: ban.createdBy ? String(ban.createdBy) : null,
    }));

  store.inviteCodes = store.inviteCodes
    .filter(invite => invite?.inviteId && (invite?.codeHash || invite?.code))
    .map(invite => ({
      inviteId: String(invite.inviteId),
      codeHash: invite.codeHash
        ? normalizeCredentialVerifier(invite.codeHash, 'signup-invite')
        : persistentCredentialVerifier(normalizeInviteCode(invite.code), 'signup-invite'),
      codePreview: safeString(invite.codePreview || normalizeInviteCode(invite.code).slice(-4), 8),
      label: safeString(invite.label || 'Pre-alpha invite', 80),
      note: safeString(invite.note || '', 240),
      maxUses: Math.max(1, Number(invite.maxUses) || 1),
      uses: Array.isArray(invite.uses) ? invite.uses.slice(-500).map(use => ({
        userId: String(use.userId || ''),
        displayName: safeString(use.displayName || '', 40),
        usedAt: Number(use.usedAt) || now(),
      })).filter(use => use.userId) : [],
      createdAt: Number(invite.createdAt) || now(),
      createdBy: invite.createdBy ? String(invite.createdBy) : null,
      expiresAt: Number(invite.expiresAt) || null,
      disabledAt: Number(invite.disabledAt) || null,
      disabledReason: safeString(invite.disabledReason || '', ADMIN_REASON_MAX_LENGTH),
      earlyAccessSignupId: invite.earlyAccessSignupId ? String(invite.earlyAccessSignupId) : null,
      earlyAccessCampaignId: invite.earlyAccessCampaignId ? String(invite.earlyAccessCampaignId) : null,
    }))
    .filter(invite => invite.codeHash);

  return store;
}

export function normalizeInviteCode(value) {
  return safeString(value, INVITE_CODE_MAX_LENGTH)
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, INVITE_CODE_MAX_LENGTH);
}

export function signupInvitesRequired(env = process.env) {
  return env.REQUIRE_INVITE_CODE === '1' || env.PREALPHA_INVITES_REQUIRED === '1';
}

function inviteStatus(invite) {
  if (invite.disabledAt) return 'disabled';
  if (invite.expiresAt && invite.expiresAt <= now()) return 'expired';
  if (invite.uses.length >= invite.maxUses) return 'exhausted';
  return 'active';
}

function publicInvite(invite, revealedCode = null) {
  return {
    inviteId: invite.inviteId,
    code: revealedCode,
    codePreview: invite.codePreview || '',
    label: invite.label,
    note: invite.note,
    maxUses: invite.maxUses,
    uses: invite.uses,
    remainingUses: Math.max(0, invite.maxUses - invite.uses.length),
    status: inviteStatus(invite),
    createdAt: invite.createdAt,
    createdBy: invite.createdBy,
    expiresAt: invite.expiresAt,
    disabledAt: invite.disabledAt,
    disabledReason: invite.disabledReason,
    earlyAccessSignupId: invite.earlyAccessSignupId || null,
    earlyAccessCampaignId: invite.earlyAccessCampaignId || null,
  };
}

export function adminInvites(store) {
  normalizeAdminStore(store);
  return store.inviteCodes.slice().sort((a, b) => b.createdAt - a.createdAt).map(invite => publicInvite(invite));
}

export function createInviteCode(store, admin, body = {}) {
  normalizeAdminStore(store);
  const providedCode = normalizeInviteCode(body.code);
  const code = providedCode || crypto.randomBytes(5).toString('hex').toUpperCase();
  if (code.length < 4) return { error: 'Invite code must be at least 4 characters.' };
  const codeHash = persistentCredentialVerifier(code, 'signup-invite');
  if (store.inviteCodes.some(invite => invite.codeHash === codeHash)) return { error: 'Invite code already exists.' };
  const invite = {
    inviteId: crypto.randomUUID(),
    codeHash,
    codePreview: code.slice(-4),
    label: safeString(body.label || 'Pre-alpha invite', 80),
    note: safeString(body.note || '', 240),
    maxUses: Math.max(1, Math.min(500, Number(body.maxUses) || 1)),
    uses: [],
    createdAt: now(),
    createdBy: admin?.adminId || null,
    expiresAt: Number(body.expiresAt) || null,
    disabledAt: null,
    disabledReason: '',
    earlyAccessSignupId: body.earlyAccessSignupId ? String(body.earlyAccessSignupId) : null,
    earlyAccessCampaignId: body.earlyAccessCampaignId ? String(body.earlyAccessCampaignId) : null,
  };
  store.inviteCodes.push(invite);
  return { invite: publicInvite(invite, code) };
}

export function disableInviteCode(store, inviteId, reason) {
  normalizeAdminStore(store);
  const normalizedCode = normalizeInviteCode(inviteId);
  const invite = store.inviteCodes.find(item => item.inviteId === inviteId || (
    normalizedCode && credentialVerifierMatches(item.codeHash, normalizedCode, 'signup-invite')
  ));
  if (!invite) return { error: 'Invite code not found.' };
  invite.disabledAt = now();
  invite.disabledReason = safeString(reason, ADMIN_REASON_MAX_LENGTH);
  return { invite: publicInvite(invite) };
}

export function validateSignupInvite(store, code, required = false) {
  normalizeAdminStore(store);
  const normalized = normalizeInviteCode(code);
  if (!normalized) {
    return required ? { error: 'A pre-alpha invite code is required.' } : { invite: null };
  }
  const invite = store.inviteCodes.find(item => credentialVerifierMatches(item.codeHash, normalized, 'signup-invite'));
  if (!invite) return { error: 'Invite code is invalid.' };
  const status = inviteStatus(invite);
  if (status !== 'active') return { error: `Invite code is ${status}.` };
  return { invite };
}

export function consumeSignupInvite(store, invite, user) {
  if (!invite || !user) return null;
  normalizeAdminStore(store);
  const target = store.inviteCodes.find(item => item.inviteId === invite.inviteId);
  if (!target) return null;
  target.uses.push({
    userId: user.userId,
    displayName: user.displayName,
    usedAt: now(),
  });
  return publicInvite(target);
}

export function normalizeUserAdminFields(user) {
  user.knownDevices = Array.isArray(user.knownDevices) ? user.knownDevices.slice(-20) : [];
  user.moderation ||= {};
  user.moderation.accountBannedAt = Number(user.moderation.accountBannedAt) || null;
  user.moderation.suspendedUntil = Number(user.moderation.suspendedUntil) || null;
  user.moderation.chatMutedUntil = Number(user.moderation.chatMutedUntil) || null;
  user.moderation.reason = safeString(user.moderation.reason, ADMIN_REASON_MAX_LENGTH);
  user.moderation.updatedAt = Number(user.moderation.updatedAt) || null;
  user.adminArchive ||= {};
  user.adminArchive.archivedAt = Number(user.adminArchive.archivedAt) || null;
  user.adminArchive.archivedBy = user.adminArchive.archivedBy ? String(user.adminArchive.archivedBy) : null;
  user.adminArchive.archivedByName = safeString(user.adminArchive.archivedByName || '', 40) || null;
  user.adminArchive.archiveReason = safeString(user.adminArchive.archiveReason || '', ADMIN_REASON_MAX_LENGTH) || null;
  user.adminArchive.restoredAt = Number(user.adminArchive.restoredAt) || null;
  user.adminArchive.restoredBy = user.adminArchive.restoredBy ? String(user.adminArchive.restoredBy) : null;
  user.adminArchive.restoredByName = safeString(user.adminArchive.restoredByName || '', 40) || null;
  user.adminArchive.restoreReason = safeString(user.adminArchive.restoreReason || '', ADMIN_REASON_MAX_LENGTH) || null;
  return user;
}

export function ensureBootstrapAdmin(store, env = process.env) {
  normalizeAdminStore(store);
  const username = safeString(env.ADMIN_BOOTSTRAP_USER || '', 40);
  const password = String(env.ADMIN_BOOTSTRAP_PASSWORD || '');
  const email = normalizeEmail(env.ADMIN_BOOTSTRAP_EMAIL);
  if (email === 'support@potterwell.com') throw new Error('Use a private ADMIN_BOOTSTRAP_EMAIL, not the public support inbox.');
  const mfaCode = String(env.ADMIN_BOOTSTRAP_MFA_CODE || '').trim();
  if (store.admins.length) {
    if (!email) return false;
    const target = store.admins.find(admin => admin.adminId === 'admin-owner')
      || store.admins.find(admin => username && admin.displayName.toLowerCase() === username.toLowerCase());
    if (!target || target.email) return false;
    target.email = email;
    return true;
  }
  if (!username || !password) return false;
  const passwordError = validateAdminPassword(password);
  if (passwordError) throw new Error(`ADMIN_BOOTSTRAP_PASSWORD is invalid: ${passwordError}`);
  if (mfaCode && !/^\d{6}$/.test(mfaCode)) throw new Error('ADMIN_BOOTSTRAP_MFA_CODE must be exactly six digits when configured.');
  if (isPublicHostedEnvironment(env) && mfaCode === '000000') throw new Error('ADMIN_BOOTSTRAP_MFA_CODE cannot use a known default in hosted environments.');
  const credentials = hashPassword(password);
  store.admins.push({
    adminId: 'admin-owner',
    displayName: username,
    email,
    role: 'owner',
    salt: credentials.salt,
    passwordHash: credentials.passwordHash,
    mfaSecretHash: mfaCode ? persistentCredentialVerifier(hashValue(mfaCode), 'admin-legacy-mfa:admin-owner') : '',
    mfaMethod: mfaCode ? 'legacy' : 'pending',
    mfaEnabled: true,
    createdAt: now(),
    lastLoginAt: null,
    disabledAt: null,
    failedLoginCount: 0,
    lastFailedLoginAt: null,
    lockedUntil: null,
    passwordChangedAt: now(),
  });
  return true;
}

export function seedDevelopmentAdmin(store, env = process.env) {
  normalizeAdminStore(store);
  if (env.SEED_ADMIN_ACCOUNT === '0' || isPublicHostedEnvironment(env) || store.admins.length) return false;
  const credentials = hashPassword('admin9');
  store.admins.push({
    adminId: 'dev-admin-owner',
    displayName: 'admin',
    email: normalizeEmail(env.ADMIN_BOOTSTRAP_EMAIL),
    role: 'owner',
    salt: credentials.salt,
    passwordHash: credentials.passwordHash,
    mfaSecretHash: persistentCredentialVerifier(hashValue('000000'), 'admin-legacy-mfa:dev-admin-owner'),
    mfaMethod: 'legacy',
    mfaEnabled: true,
    createdAt: now(),
    lastLoginAt: null,
    disabledAt: null,
    failedLoginCount: 0,
    lastFailedLoginAt: null,
    lockedUntil: null,
    passwordChangedAt: now(),
  });
  return true;
}

export function writeAudit(store, req, admin, action, target = {}, details = {}) {
  normalizeAdminStore(store);
  const previousHash = store.adminAudit.at(-1)?.entryHash || store.auditAnchor || '';
  const entry = {
    auditId: crypto.randomUUID(),
    adminId: admin?.adminId || null,
    adminName: admin?.displayName || 'system',
    action,
    target,
    details,
    createdAt: now(),
    previousHash,
  };
  entry.entryHash = hashValue(JSON.stringify(entry));
  store.adminAudit.push(entry);
  return entry;
}

function activeOwnerCount(store) {
  return store.admins.filter(admin => admin.role === 'owner' && !admin.disabledAt).length;
}

function findAdmin(store, adminId) {
  return store.admins.find(item => item.adminId === String(adminId || '') || item.displayName.toLowerCase() === safeString(adminId, 40).toLowerCase());
}

function assertAdminNameAvailable(store, displayName, currentAdminId = null) {
  const name = safeString(displayName, 40);
  if (name.length < 2) return { error: 'Admin name must be at least 2 characters.' };
  if (!/^[A-Za-z0-9 _.-]+$/.test(name)) return { error: 'Admin name may use letters, numbers, spaces, periods, dashes, and underscores.' };
  const exists = store.admins.some(admin => admin.adminId !== currentAdminId && admin.displayName.toLowerCase() === name.toLowerCase());
  if (exists) return { error: 'Admin name is already in use.' };
  return { displayName: name };
}

function assertAdminEmailAvailable(store, email, currentAdminId = null) {
  const normalized = normalizeEmail(email);
  if (!normalized) return { error: 'A valid admin email is required.' };
  if (normalized === 'support@potterwell.com') return { error: 'Use a private admin address, not the public support inbox.' };
  const exists = store.admins.some(admin => admin.adminId !== currentAdminId && admin.email && admin.email === normalized);
  if (exists) return { error: 'Admin email is already in use.' };
  return { email: normalized };
}

function revokeAdminSessions(store, adminId) {
  const before = store.adminSessions.length;
  store.adminSessions = store.adminSessions.filter(session => session.adminId !== adminId);
  return before - store.adminSessions.length;
}

function rotateAdminCredentials(store, admin, keepSession = null) {
  admin.authVersion = Math.max(1, Number(admin.authVersion) || 1) + 1;
  const revoked = revokeAdminSessions(store, admin.adminId);
  if (keepSession) {
    keepSession.authVersion = admin.authVersion;
    store.adminSessions.push(keepSession);
  }
  return Math.max(0, revoked - (keepSession ? 1 : 0));
}

export function adminAccounts(store) {
  normalizeAdminStore(store);
  return store.admins
    .slice()
    .sort((a, b) => Number(a.disabledAt || 0) - Number(b.disabledAt || 0) || a.displayName.localeCompare(b.displayName))
    .map(publicAdmin);
}

export function createAdminAccount(store, req, actor, body = {}) {
  normalizeAdminStore(store);
  const nameCheck = assertAdminNameAvailable(store, body.displayName);
  if (nameCheck.error) return nameCheck;
  const emailCheck = assertAdminEmailAvailable(store, body.email);
  if (emailCheck.error) return emailCheck;
  const role = VALID_ROLES.includes(body.role) ? body.role : 'readOnly';
  const temporaryPassword = body.temporaryPassword ? String(body.temporaryPassword) : generateTemporaryPassword();
  const passwordError = validateAdminPassword(temporaryPassword);
  if (passwordError) return { error: passwordError };
  const credentials = hashPassword(temporaryPassword);
  const mfaEnabled = body.mfaEnabled !== false;
  if (!mfaEnabled && isPublicHostedEnvironment(process.env)) return { error: 'MFA is required for hosted admin accounts.' };
  const admin = {
    adminId: crypto.randomUUID(),
    displayName: nameCheck.displayName,
    email: emailCheck.email,
    role,
    salt: credentials.salt,
    passwordHash: credentials.passwordHash,
    mfaSecretHash: '',
    mfaSecretEncrypted: '',
    mfaPendingSecretEncrypted: '',
    mfaPendingCreatedAt: null,
    mfaRecoveryCodeHashes: [],
    mfaEnrolledAt: null,
    mfaMethod: mfaEnabled ? 'pending' : 'none',
    mfaEnabled,
    createdAt: now(),
    lastLoginAt: null,
    disabledAt: null,
    failedLoginCount: 0,
    lastFailedLoginAt: null,
    lockedUntil: null,
    passwordChangedAt: now(),
  };
  store.admins.push(admin);
  writeAudit(store, req, actor, 'admin.admins.create', { adminId: admin.adminId }, {
    reason: cleanAdminReason(body.reason),
    displayName: admin.displayName,
    email: admin.email,
    role: admin.role,
    mfaEnabled: admin.mfaEnabled,
  });
  return {
    admin: publicAdmin(admin),
    temporaryPassword: body.temporaryPassword ? null : temporaryPassword,
  };
}

export function updateAdminAccount(store, req, actor, adminId, patch = {}) {
  normalizeAdminStore(store);
  const admin = findAdmin(store, adminId);
  if (!admin) return { error: 'Admin account not found.' };
  const before = publicAdmin(admin);
  if (patch.displayName !== undefined) {
    const nameCheck = assertAdminNameAvailable(store, patch.displayName, admin.adminId);
    if (nameCheck.error) return nameCheck;
    admin.displayName = nameCheck.displayName;
  }
  if (patch.email !== undefined) {
    const emailCheck = assertAdminEmailAvailable(store, patch.email, admin.adminId);
    if (emailCheck.error) return emailCheck;
    admin.email = emailCheck.email;
  }
  if (patch.role !== undefined) {
    if (!VALID_ROLES.includes(patch.role)) return { error: 'Invalid admin role.' };
    if (admin.role === 'owner' && patch.role !== 'owner' && activeOwnerCount(store) <= 1) {
      return { error: 'At least one active owner admin is required.' };
    }
    admin.role = patch.role;
  }
  if (patch.mfaEnabled !== undefined) {
    const enabled = patch.mfaEnabled !== false;
    if (!enabled && isPublicHostedEnvironment(process.env)) return { error: 'MFA is required for hosted admin accounts.' };
    if (admin.mfaEnabled !== enabled) {
      admin.mfaEnabled = enabled;
      resetAuthenticator(admin);
      revokeAdminSessions(store, admin.adminId);
    }
  }
  if (patch.resetMfa === true) {
    admin.mfaEnabled = true;
    resetAuthenticator(admin);
    revokeAdminSessions(store, admin.adminId);
  }
  if (patch.disabled !== undefined) {
    const disable = !!patch.disabled;
    if (disable && actor?.adminId === admin.adminId) return { error: 'You cannot disable your own admin account.' };
    if (disable && admin.role === 'owner' && activeOwnerCount(store) <= 1) {
      return { error: 'At least one active owner admin is required.' };
    }
    admin.disabledAt = disable ? (admin.disabledAt || now()) : null;
    if (disable) revokeAdminSessions(store, admin.adminId);
  }
  writeAudit(store, req, actor, 'admin.admins.update', { adminId: admin.adminId }, { reason: cleanAdminReason(patch.reason), before, after: publicAdmin(admin) });
  return { admin: publicAdmin(admin) };
}

export function resetAdminPassword(store, req, actor, adminId, body = {}) {
  normalizeAdminStore(store);
  const admin = findAdmin(store, adminId);
  if (!admin) return { error: 'Admin account not found.' };
  const temporaryPassword = body.temporaryPassword ? String(body.temporaryPassword) : generateTemporaryPassword();
  const passwordError = validateAdminPassword(temporaryPassword);
  if (passwordError) return { error: passwordError };
  const credentials = hashPassword(temporaryPassword);
  admin.salt = credentials.salt;
  admin.passwordHash = credentials.passwordHash;
  admin.passwordChangedAt = now();
  admin.failedLoginCount = 0;
  admin.lastFailedLoginAt = null;
  admin.lockedUntil = null;
  const revokedSessions = revokeAdminSessions(store, admin.adminId);
  writeAudit(store, req, actor, 'admin.admins.password.reset', { adminId: admin.adminId }, { reason: cleanAdminReason(body.reason), revokedSessions });
  return { admin: publicAdmin(admin), temporaryPassword: body.temporaryPassword ? null : temporaryPassword };
}

export function createAdminSession(store, req, admin) {
  normalizeAdminStore(store);
  const token = crypto.randomBytes(32).toString('hex');
  const session = {
    token: persistentCredentialVerifier(token, 'admin-session'),
    adminId: admin.adminId,
    expiresAt: now() + ADMIN_SESSION_TTL_MS,
    challengeExpiresAt: now() + ADMIN_PRE_MFA_SESSION_TTL_MS,
    authVersion: Math.max(1, Number(admin.authVersion) || 1),
    mfaVerifiedAt: null,
    mfaEnrollmentRequired: admin.mfaEnabled !== false && admin.mfaMethod === 'pending',
    createdAt: now(),
  };
  store.adminSessions.push(session);
  admin.lastLoginAt = now();
  return { ...session, token };
}

export function authenticateAdmin(store, token) {
  normalizeAdminStore(store);
  if (!token) return null;
  const session = store.adminSessions.find(item => (
    item.expiresAt > now() && credentialVerifierMatches(item.token, token, 'admin-session')
  ));
  if (!session) return null;
  const admin = store.admins.find(item => item.adminId === session.adminId && !item.disabledAt);
  if (!admin || session.authVersion !== admin.authVersion) return null;
  if (!session.mfaVerifiedAt && session.challengeExpiresAt <= now()) return null;
  return { session, admin };
}

export function loginAdmin(store, req, displayName, password) {
  normalizeAdminStore(store);
  const admin = store.admins.find(item => item.displayName.toLowerCase() === safeString(displayName, 40).toLowerCase() && !item.disabledAt);
  if (!admin) return { error: 'Invalid admin credentials.' };
  if (!verifyPassword(password, admin.salt, admin.passwordHash)) {
    admin.failedLoginCount = Math.max(0, Number(admin.failedLoginCount) || 0) + 1;
    admin.lastFailedLoginAt = now();
    if (admin.failedLoginCount >= ADMIN_LOGIN_LOCK_THRESHOLD) {
      writeAudit(store, req, admin, 'admin.login.locked', { adminId: admin.adminId }, { failedLoginCount: admin.failedLoginCount });
    } else {
      writeAudit(store, req, admin, 'admin.login.failed', { adminId: admin.adminId }, { failedLoginCount: admin.failedLoginCount });
    }
    return { error: 'Invalid admin credentials.', changed: true };
  }
  admin.failedLoginCount = 0;
  admin.lastFailedLoginAt = null;
  admin.lockedUntil = null;
  const session = createAdminSession(store, req, admin);
  writeAudit(store, req, admin, 'admin.login.started', { adminId: admin.adminId });
  return {
    sessionToken: session.token,
    token: session.token,
    mfaRequired: admin.mfaEnabled !== false && ['legacy', 'totp'].includes(admin.mfaMethod),
    mfaEnrollmentRequired: admin.mfaEnabled !== false && admin.mfaMethod === 'pending',
    admin: publicPreMfaAdmin(admin),
    changed: true,
  };
}

function findRecoveryAdmin(store, identifier) {
  const value = safeString(identifier, 120).toLowerCase();
  if (!value) return null;
  return store.admins.find(admin => !admin.disabledAt && (
    admin.displayName.toLowerCase() === value || (admin.email && admin.email === value)
  ));
}

function recoveryCodeHash(adminId, code) {
  return persistentCredentialVerifier(String(code || '').trim(), `admin-password-recovery:${adminId}`);
}

function pruneRecoveryRequests(store) {
  const cutoff = now() - ADMIN_RECOVERY_TTL_MS;
  store.adminRecoveryRequests = store.adminRecoveryRequests
    .filter(request => request.expiresAt > now() || Number(request.usedAt || 0) > cutoff)
    .slice(-100);
}

export async function requestAdminPasswordRecovery(store, req, identifier, sendRecoveryCode) {
  normalizeAdminStore(store);
  pruneRecoveryRequests(store);
  const admin = findRecoveryAdmin(store, identifier);
  if (!admin || !admin.email || admin.email === 'support@potterwell.com') return { ok: true, changed: false };
  const recentRequest = store.adminRecoveryRequests
    .filter(item => item.adminId === admin.adminId && !item.usedAt && item.expiresAt > now())
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (recentRequest && now() - recentRequest.createdAt < ADMIN_RECOVERY_COOLDOWN_MS) {
    return { ok: true, changed: false };
  }
  const code = generateMfaCode();
  const request = {
    requestId: crypto.randomUUID(),
    adminId: admin.adminId,
    email: admin.email,
    codeHash: recoveryCodeHash(admin.adminId, code),
    createdAt: now(),
    expiresAt: now() + ADMIN_RECOVERY_TTL_MS,
    attempts: 0,
    usedAt: null,
  };
  store.adminRecoveryRequests.push(request);
  writeAudit(store, req, admin, 'admin.password_recovery.requested', { adminId: admin.adminId });
  await sendRecoveryCode({ admin: publicAdmin(admin), code, expiresAt: request.expiresAt });
  return { ok: true, changed: true };
}

export function completeAdminPasswordRecovery(store, req, body = {}) {
  normalizeAdminStore(store);
  pruneRecoveryRequests(store);
  const admin = findRecoveryAdmin(store, body.identifier);
  const code = String(body.code || '').trim();
  const newPassword = String(body.newPassword || '');
  const passwordError = validateAdminPassword(newPassword);
  if (passwordError) return { error: passwordError };
  if (!admin) return { error: 'Invalid or expired recovery code.' };
  if (admin.recoveryLockedUntil && admin.recoveryLockedUntil > now()) {
    return { error: 'Invalid or expired recovery code.' };
  }
  const request = store.adminRecoveryRequests
    .filter(item => item.adminId === admin.adminId && !item.usedAt && item.expiresAt > now())
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (!request) return { error: 'Invalid or expired recovery code.' };
  if (request.attempts >= ADMIN_RECOVERY_MAX_ATTEMPTS || admin.recoveryFailedAttempts >= ADMIN_RECOVERY_MAX_ATTEMPTS) {
    return { error: 'Invalid or expired recovery code.' };
  }
  if (!safeHashEqual(request.codeHash, recoveryCodeHash(admin.adminId, code))) {
    request.attempts += 1;
    admin.recoveryFailedAttempts += 1;
    if (request.attempts >= ADMIN_RECOVERY_MAX_ATTEMPTS) request.usedAt = now();
    if (admin.recoveryFailedAttempts >= ADMIN_RECOVERY_MAX_ATTEMPTS) admin.recoveryLockedUntil = now() + ADMIN_RECOVERY_TTL_MS;
    return { error: 'Invalid or expired recovery code.', changed: true };
  }
  const credentials = hashPassword(newPassword);
  admin.salt = credentials.salt;
  admin.passwordHash = credentials.passwordHash;
  admin.passwordChangedAt = now();
  admin.failedLoginCount = 0;
  admin.lastFailedLoginAt = null;
  admin.lockedUntil = null;
  admin.recoveryFailedAttempts = 0;
  admin.recoveryLockedUntil = null;
  if (admin.mfaEnabled !== false) resetAuthenticator(admin);
  request.usedAt = now();
  request.attempts += 1;
  const revokedSessions = rotateAdminCredentials(store, admin);
  writeAudit(store, req, admin, 'admin.password_recovery.completed', { adminId: admin.adminId }, { revokedSessions });
  return { ok: true, admin: publicAdmin(admin), changed: true };
}

export async function verifyAdminMfa(store, req, token, code, persist, env = process.env) {
  const auth = authenticateAdmin(store, token);
  if (!auth) return { error: 'Admin authentication required.' };
  const result = verifyAdminFactor(store, req, auth, code, env, false);
  if (!result.remainingHashes) return result;
  // Commit the spent code before granting MFA, even if the process stops immediately after login.
  const { adminId } = auth.admin;
  writeAudit(store, req, auth.admin, 'admin.login.recovery_code.requested', { adminId });
  try {
    await persist(adminId, result.remainingHashes);
    store.admins.find(admin => admin.adminId === adminId).mfaRecoveryCodeHashes = result.remainingHashes;
  } catch {
    return { error: 'Recovery storage is unavailable. Try your authenticator.', status: 503, changed: true };
  }
  const current = authenticateAdmin(store, token);
  if (!current) return { error: 'Admin authentication required.', status: 401 };
  return completeAdminMfa(store, req, current, true);
}

function verifyAdminFactor(store, req, auth, code, env, totpOnly) {
  const normalizedCode = String(code || '').trim();
  let valid = false;
  let remainingHashes;
  let acceptedTotpCounter = null;
  if (auth.admin.mfaLockedUntil && auth.admin.mfaLockedUntil > now()) {
    return { error: 'Invalid authenticator or recovery code.', status: 429 };
  }
  if (auth.admin.mfaMethod === 'totp' && auth.admin.mfaSecretEncrypted) {
    try {
      acceptedTotpCounter = matchingTotpCounter(decryptMfaSecret(auth.admin.mfaSecretEncrypted, env), normalizedCode);
      valid = acceptedTotpCounter !== null
        && (auth.admin.lastAcceptedTotpCounter === null || acceptedTotpCounter > auth.admin.lastAcceptedTotpCounter);
    } catch {
      return { error: 'Authenticator configuration is unavailable. Contact an owner administrator.' };
    }
    if (!valid && !totpOnly) {
      const recoveryHash = recoveryMfaHash(auth.admin.adminId, normalizedCode);
      const recoveryIndex = auth.admin.mfaRecoveryCodeHashes.findIndex(hash => safeHashEqual(hash, recoveryHash));
      if (recoveryIndex >= 0) {
        remainingHashes = auth.admin.mfaRecoveryCodeHashes.filter((_, index) => index !== recoveryIndex);
        valid = true;
      }
    }
  } else if (!totpOnly && auth.admin.mfaMethod === 'legacy' && auth.admin.mfaSecretHash) {
    valid = credentialVerifierMatches(
      auth.admin.mfaSecretHash,
      hashValue(normalizedCode),
      `admin-legacy-mfa:${auth.admin.adminId}`,
    );
    if (valid) auth.session.mfaEnrollmentRequired = true;
  }
  if (!valid) {
    auth.admin.mfaFailedAttempts += 1;
    if (auth.admin.mfaFailedAttempts >= ADMIN_MFA_FAILURE_THRESHOLD) {
      auth.admin.mfaLockedUntil = now() + ADMIN_MFA_LOCK_MS;
      store.adminSessions = store.adminSessions.filter(session => session !== auth.session);
    }
    writeAudit(store, req, auth.admin, 'admin.login.mfa_failed', { adminId: auth.admin.adminId }, {
      attempts: auth.admin.mfaFailedAttempts,
    });
    return { error: 'Invalid authenticator or recovery code.', changed: true };
  }
  auth.admin.mfaFailedAttempts = 0;
  auth.admin.mfaLockedUntil = null;
  if (acceptedTotpCounter !== null) auth.admin.lastAcceptedTotpCounter = acceptedTotpCounter;
  if (remainingHashes) return { remainingHashes };
  if (!totpOnly) return completeAdminMfa(store, req, auth, false);
  auth.session.mfaVerifiedAt = now();
  return { changed: true };
}

function completeAdminMfa(store, req, auth, usedRecoveryCode) {
  auth.session.mfaVerifiedAt = now();
  writeAudit(store, req, auth.admin, usedRecoveryCode ? 'admin.login.recovery_code' : 'admin.login.completed', { adminId: auth.admin.adminId });
  return {
    admin: publicAdmin(auth.admin),
    mfaEnrollmentRequired: !!auth.session.mfaEnrollmentRequired,
    recoveryCodesRemaining: auth.admin.mfaRecoveryCodeHashes.length,
  };
}

export function canReplaceOwnRecoveryCodes({ admin, session }) {
  return admin.role === 'owner' && admin.mfaEnabled !== false && admin.mfaMethod === 'totp'
    && !!admin.mfaSecretEncrypted && !session.mfaEnrollmentRequired && !!session.mfaVerifiedAt
    && now() - session.mfaVerifiedAt <= ADMIN_MFA_TTL_MS;
}

// The route serializes credential changes while the staged hashes are written.
// No previous codes are invalidated in memory until persistence acknowledges the write.
export async function replaceOwnRecoveryCodes(store, req, persist, env = process.env) {
  const auth = req.admin;
  if (!canReplaceOwnRecoveryCodes(auth)) {
    return { error: 'A verified owner with an authenticator is required.', status: 403 };
  }
  const { code, confirmed } = req.body || {};
  if (confirmed !== true || typeof code !== 'string' || !/^\d{6}$/.test(code) || 'adminId' in req.body) {
    return { error: 'Confirm replacement and enter a new six-digit authenticator code.', status: 400 };
  }
  const verification = verifyAdminFactor(store, req, auth, code, env, true);
  if (verification.error) {
    if (verification.changed) verification.error = 'Wait for a fresh authenticator code and try again.';
    return verification;
  }
  const { adminId } = auth.admin;
  const recoveryCodes = generateRecoveryCodes();
  const hashes = recoveryCodes.map(value => recoveryMfaHash(adminId, value));
  writeAudit(store, req, auth.admin, 'admin.mfa.recovery_codes.requested', { adminId });
  try {
    await persist(adminId, hashes);
  } catch {
    writeAudit(store, req, auth.admin, 'admin.mfa.recovery_codes.failed', { adminId });
    return { error: 'Could not confirm the save. Keep your authenticator and retry with a fresh code.', status: 503, changed: true };
  }
  // Normalization during another request or snapshot can recreate the admin objects.
  store.admins.find(admin => admin.adminId === adminId).mfaRecoveryCodeHashes = hashes;
  writeAudit(store, req, auth.admin, 'admin.mfa.recovery_codes.replaced', { adminId }, {
    recoveryCodeCount: recoveryCodes.length,
  });
  return { recoveryCodes, changed: true };
}

export async function startAdminMfaEnrollment(store, req, token, env = process.env) {
  const auth = authenticateAdmin(store, token);
  if (!auth) return { error: 'Admin authentication required.', status: 401 };
  if (['totp', 'legacy'].includes(auth.admin.mfaMethod) && !auth.session.mfaVerifiedAt) {
    return { error: 'Verify the current authenticator before replacing it.', status: 403 };
  }
  try {
    const secret = generateTotpSecret();
    const uri = buildTotpUri({
      secret,
      accountName: auth.admin.email || auth.admin.displayName,
      issuer: 'Nine Below Admin',
    });
    auth.admin.mfaEnabled = true;
    auth.admin.mfaPendingSecretEncrypted = encryptMfaSecret(secret, env);
    auth.admin.mfaPendingCreatedAt = now();
    auth.session.mfaEnrollmentRequired = true;
    writeAudit(store, req, auth.admin, 'admin.mfa.enrollment.started', { adminId: auth.admin.adminId });
    return {
      secret,
      otpAuthUri: uri,
      qrDataUrl: await totpQrDataUrl(uri),
      expiresAt: auth.admin.mfaPendingCreatedAt + ADMIN_MFA_ENROLLMENT_TTL_MS,
      changed: true,
    };
  } catch (error) {
    return { error: error.message || 'Authenticator enrollment is unavailable.', status: 503 };
  }
}

export function confirmAdminMfaEnrollment(store, req, token, code, env = process.env) {
  const auth = authenticateAdmin(store, token);
  if (!auth) return { error: 'Admin authentication required.', status: 401 };
  if (!auth.admin.mfaPendingSecretEncrypted || !auth.admin.mfaPendingCreatedAt) {
    return { error: 'Start authenticator enrollment first.' };
  }
  if (now() - auth.admin.mfaPendingCreatedAt > ADMIN_MFA_ENROLLMENT_TTL_MS) {
    auth.admin.mfaPendingSecretEncrypted = '';
    auth.admin.mfaPendingCreatedAt = null;
    return { error: 'Authenticator setup expired. Start again.', changed: true };
  }
  try {
    const secret = decryptMfaSecret(auth.admin.mfaPendingSecretEncrypted, env);
    const acceptedCounter = matchingTotpCounter(secret, code);
    if (acceptedCounter === null) return { error: 'Invalid authenticator code.' };
    const recoveryCodes = generateRecoveryCodes();
    auth.admin.mfaSecretEncrypted = auth.admin.mfaPendingSecretEncrypted;
    auth.admin.mfaPendingSecretEncrypted = '';
    auth.admin.mfaPendingCreatedAt = null;
    auth.admin.mfaSecretHash = '';
    auth.admin.mfaRecoveryCodeHashes = recoveryCodes.map(value => recoveryMfaHash(auth.admin.adminId, value));
    auth.admin.mfaEnrolledAt = now();
    auth.admin.mfaMethod = 'totp';
    auth.admin.mfaEnabled = true;
    auth.admin.lastAcceptedTotpCounter = acceptedCounter;
    auth.admin.mfaFailedAttempts = 0;
    auth.admin.mfaLockedUntil = null;
    rotateAdminCredentials(store, auth.admin, auth.session);
    auth.session.mfaVerifiedAt = now();
    auth.session.mfaEnrollmentRequired = false;
    writeAudit(store, req, auth.admin, 'admin.mfa.enrollment.completed', { adminId: auth.admin.adminId }, {
      recoveryCodeCount: recoveryCodes.length,
    });
    return {
      admin: publicAdmin(auth.admin),
      recoveryCodes,
      changed: true,
    };
  } catch (error) {
    return { error: error.message || 'Authenticator enrollment failed.' };
  }
}

export function requireAdmin(store, permission = null) {
  return (req, res, next) => {
    const cookieToken = String(req.headers.cookie || '').match(/(?:^|;\s*)golf9_admin=([^;]+)/)?.[1];
    const headerToken = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    const auth = authenticateAdmin(store, decodeURIComponent(cookieToken || headerToken || ''));
    if (!auth) return res.status(401).json({ error: 'Admin authentication required.' });
    if (auth.session.mfaEnrollmentRequired) {
      return res.status(403).json({ error: 'Authenticator enrollment required.', code: 'ADMIN_MFA_ENROLLMENT_REQUIRED' });
    }
    if (auth.admin.mfaEnabled !== false && (!auth.session.mfaVerifiedAt || now() - auth.session.mfaVerifiedAt > ADMIN_MFA_TTL_MS)) {
      return res.status(403).json({ error: 'Admin MFA verification required.', code: 'ADMIN_MFA_REQUIRED' });
    }
    if (permission && !adminHasPermission(auth.admin, permission)) return res.status(403).json({ error: 'Admin permission denied.' });
    req.admin = auth;
    return next();
  };
}

export function activeBansFor(store, user, deviceHash = null) {
  normalizeAdminStore(store);
  normalizeUserAdminFields(user);
  const current = now();
  return store.bans.filter(ban => {
    if (ban.revokedAt) return false;
    if (ban.expiresAt && ban.expiresAt <= current) return false;
    if (ban.userId && user?.userId && ban.userId === user.userId) return true;
    return deviceHash && ban.deviceHash && ban.deviceHash === deviceHash;
  });
}

export function banErrorFor(store, user, deviceHash = null) {
  if (isUserArchived(user)) return 'This account has been archived by Nine Below support.';
  const bans = activeBansFor(store, user, deviceHash);
  const hardBan = bans.find(ban => ban.type === 'account_ban' || ban.type === 'device_ban');
  if (hardBan) return 'This account or device cannot access Nine Below.';
  const suspension = bans.find(ban => ban.type === 'suspension');
  if (suspension) return 'This account is temporarily suspended.';
  return null;
}

export function isUserArchived(user) {
  if (!user) return false;
  normalizeUserAdminFields(user);
  const archivedAt = Number(user.adminArchive?.archivedAt || 0);
  const restoredAt = Number(user.adminArchive?.restoredAt || 0);
  return archivedAt > 0 && restoredAt < archivedAt;
}

// Moderation needs this signal before authentication. A denied attempt must
// not create or refresh a device on the named player's account.
export function deviceRiskSignal(req, rawDeviceId = null) {
  const source = rawDeviceId || req.headers['x-golf9-device-id'] || req.headers['x-device-id'] || '';
  return source ? persistentCredentialVerifier(source, 'device-risk-signal') : null;
}

export function recordUserDevice(user, req, deviceHash) {
  if (!deviceHash) return;
  normalizeUserAdminFields(user);
  const platform = ['ios', 'android', 'web'].includes(req.headers['x-golf9-platform'])
    ? req.headers['x-golf9-platform'] : 'unknown';
  const existing = user.knownDevices.find(device => device.deviceHash === deviceHash);
  if (existing) {
    existing.lastSeenAt = now();
    existing.platform = platform;
  } else {
    user.knownDevices.push({ deviceHash, platform, firstSeenAt: now(), lastSeenAt: now() });
    if (user.knownDevices.length > 20) user.knownDevices.splice(0, user.knownDevices.length - 20);
  }
}

function publicUserForAdmin(user, rankedSeason, extras = {}, competitiveConfig = null, options = {}) {
  normalizeUserAdminFields(user);
  const lastSeenAt = user.knownDevices.reduce((latest, device) => Math.max(latest, Number(device.lastSeenAt) || 0), 0) || null;
  return {
    ...publicUserProfile(user, rankedSeason, competitiveConfig),
    clubId: user.clubId || null,
    knownDevices: options.includeDevices === true ? user.knownDevices : [],
    deviceCount: user.knownDevices.length,
    lastSeenAt,
    authProviderCount: Object.keys(user.authProviders || {}).length,
    moderation: user.moderation,
    archived: isUserArchived(user),
    adminArchive: user.adminArchive,
    ...extras,
  };
}

export function adminUserList(users, rankedSeason, query = '', competitiveConfig = null, options = {}) {
  const needle = safeString(query, 80).toLowerCase();
  const includeArchived = options.archived === true || options.includeArchived === true;
  return [...users.values()]
    .filter(user => includeArchived ? isUserArchived(user) : !isUserArchived(user))
    .filter(user => !needle || user.displayName.toLowerCase().includes(needle) || user.userId.toLowerCase().includes(needle))
    .slice(0, 100)
    .map(user => publicUserForAdmin(user, rankedSeason, {}, competitiveConfig, options));
}

export function adminUserDetail(user, rankedSeason, results, cosmeticCatalog, economyCatalog, competitiveConfig = null, options = {}) {
  return publicUserForAdmin(user, rankedSeason, {
    results: results.filter(result => result.players?.some(player => player.userId === user.userId)).slice(-25).reverse(),
    cosmetics: cosmeticCatalog,
    economy: economyCatalog,
  }, competitiveConfig, options);
}

export function cleanAdminReason(reason) {
  const cleaned = safeString(reason, ADMIN_REASON_MAX_LENGTH);
  return cleaned || null;
}

export function createSupportTicket(store, req, user, body = {}) {
  normalizeAdminStore(store);
  const message = safeString(body.message, SUPPORT_TICKET_MAX_LENGTH);
  if (message.length < 6) return { error: 'Support message must be at least 6 characters.' };
  if (user?.userId) {
    const userTickets = store.supportTickets.filter(ticket => ticket.userId === user.userId);
    if (userTickets.length >= SUPPORT_TOTAL_TICKET_LIMIT_PER_USER) {
      return { error: 'Your support history has reached its limit. Reply to an existing case or contact Potterwell support.' };
    }
    const activeTickets = userTickets.filter(isOpenSupportTicket);
    if (activeTickets.length >= SUPPORT_ACTIVE_TICKET_LIMIT_PER_USER) {
      return { error: 'You have too many active support cases. Reply to an existing case before opening another.' };
    }
  }
  const ticket = {
    ticketId: crypto.randomUUID(),
    userId: user?.userId || null,
    displayName: user?.displayName || safeString(body.displayName, 40),
    contactName: user?.displayName || safeString(body.displayName, 80),
    contactEmail: '',
    source: 'in_app',
    website: '',
    publicReference: null,
    publicAccessTokenHash: null,
    publicAccessExpiresAt: null,
    publicAccessRevokedAt: null,
    category: safeString(body.category || 'general', 40),
    status: 'open',
    subject: safeString(body.subject || 'Player support request', 100),
    message,
    deviceHash: null,
    createdAt: now(),
    updatedAt: now(),
    assignedAdminId: null,
    notes: [],
  };
  protectSupportPrivatePayload(ticket, {
    displayName: ticket.displayName,
    contactName: ticket.contactName,
    contactEmail: '',
    website: '',
    subject: ticket.subject,
    message: ticket.message,
    notes: [],
  });
  store.supportTickets.push(ticket);
  return { ticket: publicTicket(ticket) };
}

function supportReference(store, source) {
  const prefix = source === 'potterwell' ? 'PW' : 'NB';
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const suffix = crypto.randomBytes(5).toString('hex').toUpperCase();
    const reference = `${prefix}-${suffix}`;
    if (!store.supportTickets.some(ticket => ticket.publicReference === reference)) return reference;
  }
  return `${prefix}-${Date.now().toString(36).toUpperCase()}`;
}

export function createPublicSupportTicket(store, req, body = {}) {
  normalizeAdminStore(store);
  const requestedSource = String(body.product || body.source || '').trim().toLowerCase();
  const source = requestedSource === 'potterwell' ? 'potterwell' : 'ninebelow';
  const contactName = safeString(body.name, 80);
  const contactEmail = normalizeEmail(body.email);
  const subject = safeString(body.subject || 'Website support request', 100);
  const message = safeString(body.message, SUPPORT_TICKET_MAX_LENGTH);
  const category = safeString(body.category || 'general', 40);
  // Older web clients included the entire address, potentially including private links.
  const website = source === 'potterwell' ? 'https://potterwell.com' : 'https://ninebelow.potterwell.com';
  if (contactName.length < 2) return { error: 'Enter your name.' };
  if (!contactEmail) return { error: 'Enter a valid email address.' };
  if (subject.length < 3) return { error: 'Enter a short subject.' };
  if (message.length < 10) return { error: 'Tell us a little more so we can help.' };

  const accessToken = crypto.randomBytes(32).toString('base64url');
  const ticket = {
    ticketId: crypto.randomUUID(),
    userId: null,
    displayName: contactName,
    contactName,
    contactEmail,
    source,
    website,
    publicReference: supportReference(store, source),
    publicAccessTokenHash: persistentCredentialVerifier(accessToken, 'support-access'),
    publicAccessExpiresAt: now() + SUPPORT_ACCESS_TTL_MS,
    publicAccessRevokedAt: null,
    category,
    status: 'open',
    subject,
    message,
    deviceHash: null,
    createdAt: now(),
    updatedAt: now(),
    assignedAdminId: null,
    notes: [],
  };
  protectSupportPrivatePayload(ticket, {
    displayName: contactName,
    contactName,
    contactEmail,
    website,
    subject,
    message,
    notes: [],
  });
  store.supportTickets.push(ticket);
  return { ticket: publicTicket(ticket), accessToken };
}

function publicTicket(ticket, options = {}) {
  const includePii = options.includePii !== false;
  const payload = supportPrivatePayload(ticket);
  return {
    ticketId: ticket.ticketId,
    userId: ticket.userId,
    displayName: includePii ? payload.displayName : 'Protected requester',
    contactName: includePii ? payload.contactName : 'Protected requester',
    contactEmail: includePii ? (payload.contactEmail || null) : null,
    earlyAccessSignupId: ticket.earlyAccessSignupId || null,
    source: ticket.source || 'in_app',
    website: includePii ? (payload.website || null) : null,
    publicReference: ticket.publicReference || null,
    publicAccessEnabled: !!ticket.publicAccessTokenHash && !ticket.publicAccessRevokedAt && (!ticket.publicAccessExpiresAt || ticket.publicAccessExpiresAt > now()),
    category: ticket.category,
    status: ticket.status,
    subject: includePii ? payload.subject : 'Protected support request',
    message: includePii ? payload.message : 'Requester content is limited to authorized support staff.',
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    assignedAdminId: ticket.assignedAdminId,
    notes: includePii ? payload.notes : [],
  };
}

function findPublicTicket(store, reference, accessToken) {
  normalizeAdminStore(store);
  const normalizedReference = safeString(reference, 24).toUpperCase();
  const ticket = store.supportTickets.find(item => item.publicReference === normalizedReference);
  if (!ticket?.publicAccessTokenHash || isDeletedCase(ticket) || !accessToken || ticket.publicAccessRevokedAt) return null;
  if (ticket.publicAccessExpiresAt && ticket.publicAccessExpiresAt <= now()) return null;
  return credentialVerifierMatches(ticket.publicAccessTokenHash, accessToken, 'support-access') ? ticket : null;
}

export function publicSupportTicket(store, reference, accessToken, options = {}) {
  const ticket = findPublicTicket(store, reference, accessToken);
  if (!ticket) return { error: 'Support case not found or the private link is invalid.' };
  const visibleTicket = options.hydrate ? options.hydrate(publicTicket(ticket)) : publicTicket(ticket);
  return {
    ticket: {
      reference: visibleTicket.publicReference,
      source: visibleTicket.source,
      contactName: visibleTicket.contactName,
      category: visibleTicket.category,
      status: visibleTicket.status,
      subject: visibleTicket.subject,
      createdAt: visibleTicket.createdAt,
      updatedAt: visibleTicket.updatedAt,
      messages: [
        {
          messageId: `initial:${visibleTicket.ticketId}`,
          authorType: 'requester',
          authorName: visibleTicket.contactName,
          text: visibleTicket.message,
          createdAt: visibleTicket.createdAt,
        },
        ...(visibleTicket.notes || [])
          .filter(note => note.public)
          .map(note => ({
            messageId: note.noteId,
            authorType: note.authorType,
            authorName: note.authorType === 'admin'
              ? (note.adminName || 'Potterwell Support')
              : (note.requesterName || visibleTicket.contactName),
            text: note.text,
            createdAt: note.createdAt,
          })),
      ],
    },
  };
}

export function addRequesterSupportReply(store, reference, accessToken, body = {}) {
  const ticket = findPublicTicket(store, reference, accessToken);
  if (!ticket) return { error: 'Support case not found or the private link is invalid.' };
  if (ticket.status === 'closed') return { error: 'This support case is closed.' };
  const text = safeString(body.message, 1200);
  if (text.length < 2) return { error: 'Reply cannot be empty.' };
  const payload = supportPrivatePayload(ticket);
  payload.notes.push({
    noteId: crypto.randomUUID(),
    authorType: 'requester',
    adminId: null,
    adminName: '',
    requesterName: payload.contactName,
    text,
    public: true,
    createdAt: now(),
  });
  ticket.status = 'open';
  ticket.closedAt = null;
  ticket.updatedAt = now();
  protectSupportPrivatePayload(ticket, payload);
  return { ticket: publicTicket(ticket) };
}

export function adminTickets(store, status = null, options = {}) {
  normalizeAdminStore(store);
  return store.supportTickets
    .filter(ticket => !isDeletedCase(ticket) && (!status || ticket.status === status))
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(ticket => publicTicket(ticket, options));
}

export function updateSupportTicket(store, ticketId, patch = {}) {
  normalizeAdminStore(store);
  const ticket = store.supportTickets.find(item => item.ticketId === ticketId);
  if (!ticket || isDeletedCase(ticket)) return { error: 'Support ticket not found.' };
  const previousStatus = ticket.status;
  if (patch.status !== undefined) {
    if (!VALID_TICKET_STATUSES.has(patch.status)) return { error: 'Invalid support ticket status.' };
    ticket.status = patch.status;
    ticket.closedAt = ['resolved', 'closed'].includes(ticket.status) ? ticket.closedAt || now() : null;
  }
  if (patch.assignedAdminId !== undefined) ticket.assignedAdminId = patch.assignedAdminId ? String(patch.assignedAdminId) : null;
  ticket.updatedAt = now();
  return { ticket: publicTicket(ticket), previousStatus };
}

export function addSupportNote(store, ticketId, admin, note, options = {}) {
  normalizeAdminStore(store);
  const ticket = store.supportTickets.find(item => item.ticketId === ticketId);
  if (!ticket || isDeletedCase(ticket)) return { error: 'Support ticket not found.' };
  const text = safeString(note, 800);
  if (!text) return { error: 'Note cannot be empty.' };
  const payload = supportPrivatePayload(ticket);
  payload.notes.push({
    noteId: crypto.randomUUID(),
    authorType: 'admin',
    adminId: admin.adminId,
    adminName: admin.displayName,
    text,
    public: options.public === true,
    createdAt: now(),
  });
  if (options.public === true && ticket.status !== 'closed') {
    ticket.status = 'waiting_on_player';
    ticket.closedAt = null;
  }
  ticket.updatedAt = now();
  protectSupportPrivatePayload(ticket, payload);
  return { ticket: publicTicket(ticket) };
}

export function adminEconomySummary(users, economyConfig = null) {
  const allUsers = [...users.values()];
  return {
    users: allUsers.length,
    totalCoins: allUsers.reduce((sum, user) => sum + (user.currency?.coins || 0), 0),
    totalLifetimeCoins: allUsers.reduce((sum, user) => sum + (user.currency?.lifetimeCoins || 0), 0),
    catalog: publicEconomyCatalog(null, economyConfig),
  };
}

export function adminMetrics(users, rooms, clubs, supportTickets) {
  return {
    users: users.size,
    activeRooms: rooms.size,
    clubs: clubs.size,
    openTickets: supportTickets.filter(isOpenSupportTicket).length,
    onlineUsers: null,
  };
}

export function adminCosmeticCatalogFor(user, rankedSeason, catalog = undefined, competitiveConfig = null) {
  return publicCosmeticCatalog(user, rankedSeason, catalog, competitiveConfig);
}

export function publicAdminState(store) {
  normalizeAdminStore(store);
  return {
    admins: store.admins.map(publicAdmin),
    auditCount: store.adminAudit.length,
    supportTicketCount: store.supportTickets.length,
  };
}

export function setAdminCookie(res, token, options = {}) {
  const secure = options.secure === true ? '; Secure' : '';
  res.setHeader('Set-Cookie', `golf9_admin=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}${secure}`);
}

export function clearAdminCookie(res, options = {}) {
  const secure = options.secure === true ? '; Secure' : '';
  res.setHeader('Set-Cookie', `golf9_admin=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0${secure}`);
}

export { hashPassword as hashAdminPassword, hashValue as hashAdminValue, publicAdmin };
