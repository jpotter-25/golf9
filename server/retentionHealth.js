const reviewLabels = {
  openCases: 'open support cases', activeBans: 'active restrictions', unclaimed: 'unclaimed rewards',
  inactive: 'inactive accounts', unknownMatchType: 'unknown match type', unknownSeason: 'missing season',
  auditChain: 'audit history', holdConfiguration: 'hold configuration',
};

// Read the last job and probe only. Viewing health must not scan, write, or
// read individual journal entries. Neither the card nor transition history
// should contain subjects, raw configuration, or error messages.
export function retentionHealth(job, journal, legacyCases, checkedAt, production) {
  const { privacy, running, retry, lastCompletedAt, nextAt } = job;
  const status = journal.status();
  const verifiedAt = journal.lastVerifiedAt();
  const checked = status === 'Backup hold' || status === 'Configured';
  const staleProbe = checked && (!verifiedAt || checkedAt - verifiedAt > 65 * 60_000);
  const late = !running && nextAt && checkedAt > nextAt + 60_000;
  const warnings = [];
  const guidance = [];
  function warn(message, action) {
    warnings.push(message);
    guidance.push(action);
  }
  if (status === 'Review required' || (production && status === 'Not configured') || staleProbe) {
    warn(staleProbe ? 'Journal check overdue.' : 'Independent journal needs review.',
      'Check the journal volume, verification and pending writes. Preserve recovery evidence.');
  }
  if (privacy?.review?.auditChain) warn('Audit history needs review.', 'Check the preserved baseline before relying on history.');
  if (privacy?.review?.unknownMatchType || privacy?.review?.unknownSeason) warn('Match history needs review.',
    'Preserve results until the match type and season dates can be verified.');
  if (retry || late) warn(late ? 'Retention check overdue.' : 'Retention retry pending.',
    'Check the database writer and saves. A failed save pauses new campaign processing until retry succeeds.');
  if (privacy?.mode === 'blocked') warn(privacy.review?.holdConfiguration
    ? 'Retention holds are invalid or overdue. Counts unavailable.' : 'Extended retention configuration blocked.',
    'Review the mode and hold schedule. Keep extended cleanup disabled.');
  if (status === 'Backup hold') warn('Backup hold: no verified cutoff for journal expiry.',
    'Reconcile scheduled, manual and retired backup histories. Preserve the journal; do not prune based on age alone.');
  if (legacyCases) warn('Legacy support cases need review.', 'Review prior deletion cases with authorized staff.');
  const metric = (label, value) => ({ label, value: String(value) });
  const time = at => at ? new Date(at).toISOString() : 'Pending';
  const unknown = privacy ? 'Unavailable' : 'Pending';
  return {
    id: 'privacy-retention', title: 'Privacy & Retention', checkedAt,
    status: warnings.length ? 'warning' : 'healthy',
    summary: warnings.join(' ') || (privacy ? 'Extended retention is report-only.' : 'Waiting for the first retention scan.'),
    metrics: [
      metric('Retention', running ? 'Running' : retry ? 'Retry pending' : late ? 'Overdue' : lastCompletedAt ? 'Complete' : 'Pending'),
      metric('Last retention check (UTC)', time(lastCompletedAt)),
      metric(retry ? 'Retry due (UTC)' : 'Next scan due (UTC)', running ? 'Running' : time(nextAt)),
      metric('Extended retention', privacy?.mode || 'Pending'),
      metric('Withdrawal journal', status),
      metric('Journal storage check', staleProbe ? 'Overdue' : checked ? 'Passed' : status),
      metric('Last successful probe (UTC)', verifiedAt ? time(verifiedAt) : 'None this run'),
      metric('Legacy deleted cases for review', legacyCases),
      ...(privacy?.legacyAudit ? [
        metric('Preserved audit history', privacy.legacyAudit.status),
        metric('Legacy branches (retained)', privacy.legacyAudit.branches),
      ] : []),
      metric('Eligible at last scan', privacy?.eligible ?? unknown),
      metric('Active retention holds', privacy?.holds ?? unknown),
      ...Object.entries(privacy?.changes || {}).map(([key, n]) => metric('Due: ' + key, n)),
      ...Object.entries(privacy?.review || {}).map(([key, n]) => metric('Review: ' + (reviewLabels[key] || key), n)),
    ],
    details: [
      'Extended cleanup is disabled. Due counts are rows or fields at the last completed scan, not people or completed deletions.',
      'Review counts are separate from due actions. Unclaimed rewards and active restrictions are protected.',
      'The daily job also processes early-access expiry. Refreshing this card does not start a scan.',
      'A journal storage check tests local reads and writes, not backup coverage or a successful restore.',
    ],
    guidance,
  };
}
