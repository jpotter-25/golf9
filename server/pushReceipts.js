import { createHash } from 'node:crypto';

const MINUTE = 60_000;
const KNOWN_ERRORS = new Set([
  'DeviceNotRegistered', 'InvalidCredentials', 'MismatchSenderId',
  'MessageTooBig', 'MessageRateExceeded',
]);

function fingerprint(token) {
  return createHash('sha256').update(token).digest('hex');
}

// Only remove the registration that generated the ticket. It may have been renewed
// or moved to another account in the meantime.
export function removeExpiredRegistration(tokens, target) {
  const index = tokens.findIndex(item => item.updatedAt === target.updatedAt
    && fingerprint(item.token) === target.digest);
  if (index < 0) return false;
  tokens.splice(index, 1);
  return true;
}

// Process-local diagnostics, not a delivery guarantee or a queue for resending messages.
export function createPushReceipts({ request, invalidate, now = Date.now, capacity = 10_000 }) {
  const pending = new Map();
  let polling = false;
  let accepted = 0;
  let rejected = 0;
  let unregistered = 0;
  let lastIssue = null;

  function issue(code) {
    lastIssue = { code, at: now() };
  }

  function reject(result, target) {
    const error = result?.details?.error;
    if (error === 'DeviceNotRegistered') {
      unregistered++;
      invalidate(target);
      return;
    }
    rejected++;
    issue(KNOWN_ERRORS.has(error) ? error : 'PushRejected');
  }

  function track(userId, tokens, tickets) {
    tokens.forEach(({ token, updatedAt }, index) => {
      const ticket = tickets[index];
      const target = { userId, updatedAt, digest: fingerprint(token) };
      if (ticket?.status !== 'ok' || typeof ticket.id !== 'string' || !ticket.id) {
        reject(ticket, target);
        return;
      }
      if (pending.size >= capacity) {
        pending.delete(pending.keys().next().value);
        issue('ReceiptCapacity');
      }
      const created = now();
      pending.set(ticket.id, { target, created, due: created + 15 * MINUTE, retries: 0 });
    });
  }

  async function poll() {
    if (polling || !pending.size) return;
    const at = now();
    const batch = new Map();
    for (const [id, entry] of pending) {
      if (at - entry.created >= 24 * 60 * MINUTE) {
        pending.delete(id);
        issue('ReceiptExpired');
      } else if (at >= entry.due) {
        batch.set(id, entry);
        if (batch.size >= 1000) break;
      }
    }
    if (!batch.size) return;
    polling = true;
    try {
      let results;
      try {
        results = await request([...batch.keys()]);
      } catch {
        issue('ReceiptRequestFailed');
      }
      for (const [id, entry] of batch) {
        if (pending.get(id) !== entry) continue;
        const receipt = results?.[id];
        if (receipt?.status !== 'ok' && receipt?.status !== 'error') {
          if (results) issue('ReceiptMissing');
          entry.due = at + Math.min(60, 5 * 2 ** entry.retries++) * MINUTE;
          continue;
        }
        pending.delete(id);
        if (receipt.status === 'ok') accepted++;
        else reject(receipt, entry.target);
      }
    } finally {
      polling = false;
    }
  }

  return {
    track, poll,
    sendFailed: () => issue('PushRequestFailed'),
    health: () => ({
      accepted, rejected, unregistered, pending: pending.size,
      warning: lastIssue && now() - lastIssue.at < 60 * MINUTE ? lastIssue.code : null,
    }),
  };
}
