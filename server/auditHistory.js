// The 24 Dec read-only inventory found a single connected history with
// three forks. Verify that shape independently of Postgres JSONB key order.
// Never rewrite old entries or make this history eligible for disposal.
const cutoff = Date.parse('2026-12-24T18:34:41Z');
const hash = /^[0-9a-f]{64}$/;
const canonical = (_, value) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;

export function reviewLegacyAudit(rows, anchor, journal) {
  const old = rows.filter(row => row.createdAt < cutoff);
  const result = { status: 'Review required', entries: old.length, branches: 0, leaves: 0 };
  const ids = new Set();
  const children = new Map();
  const nodes = new Map();
  if (anchor || old.length !== 300) return result;
  for (const row of old) {
    if (!Number.isSafeInteger(row.createdAt) || row.createdAt <= 0 ||
        typeof row.auditId !== 'string' || !row.auditId || ids.has(row.auditId) ||
        typeof row.entryHash !== 'string' || !hash.test(row.entryHash) || nodes.has(row.entryHash)) return result;
    ids.add(row.auditId);
    nodes.set(row.entryHash, row);
    const list = children.get(row.previousHash) || [];
    list.push(row);
    children.set(row.previousHash, list);
  }
  const roots = children.get('') || [];
  if (roots.length !== 1) return result;
  const pending = [...roots];
  const leaves = [];
  let reached = 0;
  while (pending.length) {
    const row = pending.pop();
    reached++;
    const links = children.get(row.entryHash) || [];
    if (links.some(child => child.createdAt < row.createdAt)) return result;
    if (links.length > 1) result.branches++;
    if (!links.length) leaves.push(row);
    pending.push(...links);
  }
  result.leaves = leaves.length;
  if (reached !== old.length || result.branches !== 3 || leaves.length !== 15) return result;
  // Same deterministic terminal as orderedAudit, never a random SQL row.
  const byTime = (a, b) => a.createdAt - b.createdAt || a.auditId.localeCompare(b.auditId, 'en');
  let tip = leaves.sort(byTime).at(-1);
  for (const row of rows) {
    if (row.createdAt < cutoff) continue;
    if (!Number.isSafeInteger(row.createdAt) || row.createdAt < tip.createdAt ||
        typeof row.auditId !== 'string' || !row.auditId || ids.has(row.auditId) ||
        typeof row.entryHash !== 'string' || !hash.test(row.entryHash) ||
        nodes.has(row.entryHash) || row.previousHash !== tip.entryHash) return result;
    ids.add(row.auditId);
    nodes.set(row.entryHash, row);
    tip = row;
  }
  // This first observation pins the preserved bytes going forward, not
  // authenticity before the inventory. Only a keyed digest leaves memory.
  try {
    result.status = journal.verifyLegacyAudit(JSON.stringify(old.sort(byTime), canonical));
  } catch {
    result.status = 'Review required';
  }
  return result;
}
