import { applyEarlyAccessRetention } from './earlyAccess.js';

const DAY = 86_400_000;

// Keep the original expiry set on a transient failure: the in-memory scan
// already removed those records. A restart instead re-scans durable state.
export function createRetentionJob({ store, eraseLinked, persist, notify, sweep, journal, env = process.env, clock = Date.now }) {
  let privacy;
  let pending;
  let running = false;
  let lastCompletedAt = null;
  let retry = false;
  let nextAt = 0;

  function validRenewal({ signupId, hash }) {
    const signup = store.signups.find(item => item.signupId === signupId);
    return signup?.consentStatus === 'pending' && signup.needsReconfirmation === true && !signup.erasedAt
      && !signup.unsubscribedAt && signup.testerStage !== 'declined' && signup.confirmationPurpose === 'reconfirm'
      && signup.confirmationTokenHash === hash && signup.confirmationExpiresAt > clock();
  }

  async function run() {
    const at = clock();
    if (running || at < nextAt) return;
    running = true;
    try {
      if (!pending) {
        const result = applyEarlyAccessRetention(store, { now: at, env });
        pending = {
          at, removedSignupIds: result.removedSignupIds, erasedSignupIds: result.erasedSignupIds,
          changed: result.changed,
          renewals: result.reconfirmations.map(message => ({
            signupId: message.signup.signupId, hash: message.signup.confirmationTokenHash, message,
          })),
        };
      }
      if (!pending.journaled && journal) {
        journal.maintain(pending.at);
        for (const id of new Set([...pending.erasedSignupIds, ...pending.removedSignupIds])) {
          journal.record('signup', id, pending.at);
        }
        pending.journaled = true;
      }
      if (sweep && !pending.privacy) pending.privacy = sweep(pending.at);
      const linked = eraseLinked([...pending.erasedSignupIds, ...pending.removedSignupIds], pending.at);
      pending.renewals = pending.renewals.filter(validRenewal);
      pending.changed ||= !!linked || !!pending.privacy?.changed;
      if (pending.changed) {
        await persist({ at: pending.at, removedSignupIds: pending.removedSignupIds, ...pending.privacy?.disposal });
      }
      privacy = pending.privacy?.summary;
      const { renewals } = pending;
      pending = null;
      lastCompletedAt = clock();
      nextAt = lastCompletedAt + DAY;
      retry = false;
      for (const renewal of renewals) {
        if (validRenewal(renewal)) notify(renewal.message);
      }
    } catch {
      retry = true;
      nextAt = clock() + 60_000;
      console.error('Retention failed; retry scheduled.');
    } finally {
      running = false;
    }
  }
  return { run, status: () => ({ running, retry, lastCompletedAt, nextAt: nextAt || null, ...(privacy && { privacy }) }) };
}
