const app = document.querySelector('#app');
const template = document.querySelector('#consoleTemplate');

let selectedUser = null;
let selectedCatalogItem = null;
let catalogDraft = [];
let catalogLive = [];
let selectedClub = null;
let competitiveConfig = null;
let economyWagerTables = [];
let economyClubConfig = null;
let notificationConfig = null;
let playerSearchResults = [];
let playerSort = { key: 'displayName', direction: 'asc' };
let selectedPlayerBulkIds = new Set();
let clubSearchResults = [];
let selectedClubBulkIds = new Set();
let adminAccountsCache = [];
let adminRolesCache = [];
let mailHistory = [];
let mailCosmetics = [];
let catalogAssetRequirements = {};
let liveOpsData = null;
let liveOpsSelectedFeature = 'global';
let liveOpsTesterIds = new Set();
let liveOpsTesterMatches = [];
let liveOpsCanWrite = false;
let earlyAccessSignupsCache = [];
let earlyAccessCampaignsCache = [];
let earlyAccessPermissions = [];
let earlyAccessEditingCampaignId = null;
let healthPollTimer = null;
let healthRequestInFlight = false;
let catalogPreviewAssetUrl = '';

const ADMIN_WORKSPACES = {
  health: { group: 'Overview', title: 'Command Center', description: 'See what needs attention and confirm Nine Below is running smoothly.' },
  players: { group: 'Community', title: 'Players', description: 'Find player accounts, understand their progress, and handle moderation safely.' },
  clubs: { group: 'Community', title: 'Clubs', description: 'Review club health, membership, rewards, and community activity.' },
  support: { group: 'Community', title: 'Player Support', description: 'Read player requests, respond clearly, and keep internal notes together.' },
  invites: { group: 'Engagement', title: 'Invites', description: 'Create and manage secure access codes for new testers and players.' },
  earlyAccess: { group: 'Engagement', title: 'Early Access', description: 'Guide waitlisted players from signup through onboarding and activation.' },
  mail: { group: 'Engagement', title: 'Player Mail', description: 'Send useful inbox messages and rewards without writing technical payloads.' },
  notifications: { group: 'Engagement', title: 'Notifications', description: 'Manage push templates and send timely messages to the right audience.' },
  catalog: { group: 'Game Design', title: 'Design Studio', description: 'Create cosmetics visually, choose their player journey, and publish when ready.' },
  economy: { group: 'Game Design', title: 'Economy', description: 'Balance coin entry points, wager tables, and long-term club goals.' },
  competitive: { group: 'Game Design', title: 'Competitive', description: 'Tune ranked progression, preview outcomes, and manage seasons.' },
  liveOps: { group: 'Game Design', title: 'Live Operations', description: 'Control feature availability, maintenance, and app release policy.' },
  admins: { group: 'Administration', title: 'Admin Team', description: 'Manage staff access, roles, recovery, and account security.' },
  audit: { group: 'Administration', title: 'Activity Log', description: 'Review who changed what and when across Nine Below.' },
};

const COSMETIC_TYPE_LABELS = {
  cardBack: 'Card Back',
  avatarIcon: 'Avatar Icon',
  avatarFrame: 'Avatar Frame',
  avatarAccessory: 'Avatar Accessory',
  title: 'Title',
  tableTheme: 'Table Theme',
};

const COSMETIC_SOURCE_LABELS = {
  starter: 'Starter collection',
  coin: 'Coin shop',
  ranked: 'Ranked rewards',
  club: 'Club rewards',
  event: 'Limited event',
};

const NOTIFICATION_LABELS = {
  turn: 'Your Turn',
  dailyBonus: 'Daily Bonus',
  roomInvite: 'Room Invite',
  friendRequest: 'Friend Request',
  mail: 'System Mail',
};

const PLAYER_TABLE_COLUMNS = [
  { key: 'displayName', label: 'Name', className: 'primary-cell' },
  { key: 'userId', label: 'User ID', className: 'mono-cell' },
  { key: 'level', label: 'Level', align: 'right' },
  { key: 'totalXp', label: 'XP', align: 'right' },
  { key: 'coins', label: 'Coins', align: 'right' },
  { key: 'rank', label: 'Rank' },
  { key: 'mmr', label: 'MMR', align: 'right' },
  { key: 'games', label: 'Games', align: 'right' },
  { key: 'wins', label: 'Wins', align: 'right' },
  { key: 'winRate', label: 'Win Rate', align: 'right' },
  { key: 'club', label: 'Club' },
  { key: 'moderation', label: 'Status' },
  { key: 'devices', label: 'Devices', align: 'right' },
  { key: 'lastSeen', label: 'Last Seen' },
];

async function api(path, options = {}) {
  const isForm = options.body instanceof FormData;
  const res = await fetch(`/admin/api${path}`, {
    ...options,
    credentials: 'same-origin',
    headers: isForm ? options.headers || {} : {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(body.error || `Request failed: ${res.status}`), {
      status: res.status, code: body.code,
    });
  }
  return body;
}

function status(message, tone = 'muted') {
  const node = document.querySelector('#status');
  if (!node) return;
  node.textContent = message || '';
  node.className = `status ${tone}`;
}

function money(value) {
  return `${Number(value || 0).toLocaleString()} coins`;
}

function renderConsole() {
  stopHealthPolling();
  app.replaceChildren(template.content.cloneNode(true));
  bindTabs();
  bindConsoleActions();
  applySavedConsoleDensity();
  updateWorkspaceHeading('health');
  loadMetrics();
  startHealthPolling();
}

function bindTabs() {
  document.querySelectorAll('.tabs button[data-tab]').forEach(button => {
    button.addEventListener('click', () => {
      document.querySelectorAll('.tabs button[data-tab]').forEach(item => item.classList.remove('active'));
      document.querySelectorAll('.tab').forEach(item => item.classList.remove('active'));
      button.classList.add('active');
      document.querySelector(`#${button.dataset.tab}`)?.classList.add('active');
      if (button.dataset.tab !== 'admins') clearReplacement();
      updateWorkspaceHeading(button.dataset.tab);
      startHealthPolling();
      if (button.dataset.tab === 'invites') loadInvites();
      if (button.dataset.tab === 'earlyAccess') loadEarlyAccess();
      if (button.dataset.tab === 'support') loadTickets();
      if (button.dataset.tab === 'mail') loadMail();
      if (button.dataset.tab === 'economy') loadEconomy();
      if (button.dataset.tab === 'notifications') loadNotifications();
      if (button.dataset.tab === 'liveOps') loadLiveOps();
      if (button.dataset.tab === 'competitive') loadCompetitive();
      if (button.dataset.tab === 'catalog') loadCatalog();
      if (button.dataset.tab === 'clubs') loadClubs();
      if (button.dataset.tab === 'admins') loadAdmins();
    });
  });
}

function updateWorkspaceHeading(tab) {
  const workspace = ADMIN_WORKSPACES[tab] || ADMIN_WORKSPACES.health;
  const kicker = document.querySelector('#pageKicker');
  const title = document.querySelector('#pageTitle');
  const description = document.querySelector('#pageDescription');
  if (kicker) kicker.textContent = workspace.group;
  if (title) title.textContent = workspace.title;
  if (description) description.textContent = workspace.description;
  document.title = `${workspace.title} - Nine Below Admin`;
}

function filterAdminNavigation() {
  const query = String(document.querySelector('#adminNavSearch')?.value || '').trim().toLowerCase();
  let visibleButtons = 0;
  document.querySelectorAll('.tabs .nav-group').forEach(group => {
    let visibleInGroup = 0;
    group.querySelectorAll('button[data-tab]').forEach(button => {
      const workspace = ADMIN_WORKSPACES[button.dataset.tab];
      const haystack = `${button.textContent} ${workspace?.group || ''} ${workspace?.description || ''}`.toLowerCase();
      const visible = !query || haystack.includes(query);
      button.classList.toggle('hidden', !visible);
      if (visible) visibleInGroup += 1;
    });
    group.classList.toggle('hidden', visibleInGroup === 0);
    visibleButtons += visibleInGroup;
  });
  document.querySelector('#navEmptyState')?.classList.toggle('hidden', visibleButtons > 0);
}

function applySavedConsoleDensity() {
  const compact = typeof localStorage !== 'undefined' && localStorage.getItem('nineBelowAdminDensity') === 'compact';
  const shell = document.querySelector('.console-shell');
  const toggle = document.querySelector('#toggleConsoleDensity');
  shell?.classList.toggle('compact-density', compact);
  if (toggle) {
    toggle.textContent = compact ? 'Compact view' : 'Comfortable view';
    toggle.setAttribute('aria-pressed', compact ? 'true' : 'false');
  }
}

function toggleConsoleDensity() {
  const shell = document.querySelector('.console-shell');
  const compact = !shell?.classList.contains('compact-density');
  if (typeof localStorage !== 'undefined') localStorage.setItem('nineBelowAdminDensity', compact ? 'compact' : 'comfortable');
  applySavedConsoleDensity();
}

function bindConsoleActions() {
  document.querySelector('#adminNavSearch')?.addEventListener('input', filterAdminNavigation);
  document.querySelector('#toggleConsoleDensity')?.addEventListener('click', toggleConsoleDensity);
  document.querySelector('#logoutButton').addEventListener('click', async () => {
    stopHealthPolling();
    clearReplacement();
    await api('/auth/logout', { method: 'POST' }).catch(() => null);
    location.reload();
  });
  document.querySelector('#healthSignIn')?.addEventListener('click', () => location.reload());
  document.querySelector('#refreshHealth')?.addEventListener('click', () => loadHealth({ force: true }));
  document.querySelector('#searchPlayers').addEventListener('click', searchPlayers);
  document.querySelector('#playerSearch').addEventListener('keydown', event => {
    if (event.key === 'Enter') searchPlayers();
  });
  document.querySelector('#playerResultFilter').addEventListener('input', renderPlayerResults);
  document.querySelector('#showArchivedPlayers').addEventListener('change', searchPlayers);
  document.querySelector('#loadInvites').addEventListener('click', loadInvites);
  document.querySelector('#inviteEditor').addEventListener('submit', createInvite);
  document.querySelector('#loadEarlyAccess').addEventListener('click', loadEarlyAccess);
  document.querySelector('#loadEarlyAccessCampaigns').addEventListener('click', loadEarlyAccessCampaigns);
  document.querySelector('#earlyAccessConfigForm').addEventListener('submit', saveEarlyAccessConfig);
  document.querySelector('#earlyAccessCampaignForm').addEventListener('submit', createEarlyAccessCampaignDraft);
  document.querySelector('#exportEarlyAccess').addEventListener('click', () => exportEarlyAccess('general'));
  document.querySelector('#exportGooglePlay').addEventListener('click', () => exportEarlyAccess('google-play'));
  document.querySelector('#earlyAccessSearch').addEventListener('keydown', event => { if (event.key === 'Enter') loadEarlyAccessSignups(); });
  document.querySelector('#earlyAccessSearch').addEventListener('change', loadEarlyAccessSignups);
  document.querySelector('#earlyAccessConsentFilter').addEventListener('change', loadEarlyAccessSignups);
  document.querySelector('#earlyAccessPlatformFilter').addEventListener('change', loadEarlyAccessSignups);
  document.querySelector('#earlyAccessStageFilter').addEventListener('change', loadEarlyAccessSignups);
  document.querySelector('#loadTickets').addEventListener('click', loadTickets);
  document.querySelector('#loadMail').addEventListener('click', loadMail);
  const mailForm = document.querySelector('#mailComposer');
  mailForm.elements.targetMode.value = 'one';
  updateMailAudience(mailForm);
  mailForm.elements.targetMode.addEventListener('change', () => updateMailAudience(mailForm));
  mailForm.addEventListener('submit', sendSystemMail);
  document.querySelector('#loadEconomy').addEventListener('click', loadEconomy);
  document.querySelector('#addWagerTable').addEventListener('click', addWagerTable);
  document.querySelector('#addClubPrestigeTier').addEventListener('click', addClubPrestigeTier);
  document.querySelector('#economyConfigEditor').addEventListener('submit', saveEconomyConfig);
  document.querySelector('#loadNotifications').addEventListener('click', loadNotifications);
  document.querySelector('#notificationConfigEditor').addEventListener('submit', saveNotificationConfig);
  const pushForm = document.querySelector('#customNotificationForm');
  pushForm.addEventListener('submit', sendCustomNotification);
  pushForm.elements.broadcast.addEventListener('change', () => {
    const fields = pushForm.elements;
    fields.target.disabled = fields.broadcast.checked;
    pushForm.querySelector('button[type=submit]').textContent = fields.broadcast.checked ? 'Review Broadcast' : 'Send Push';
  });
  document.querySelector('#loadLiveOps').addEventListener('click', loadLiveOps);
  document.querySelector('#liveOpsFeatureSearch').addEventListener('input', renderLiveOpsTree);
  document.querySelector('#liveOpsEditor').addEventListener('submit', publishLiveOps);
  document.querySelector('#liveOpsEditor').addEventListener('input', renderLiveOpsPreview);
  document.querySelector('#scheduleLiveOps').addEventListener('click', scheduleLiveOps);
  document.querySelector('#liveOpsGlobalSwitch').addEventListener('change', stageGlobalMaintenance);
  document.querySelector('#releasePolicyEditor').addEventListener('submit', publishReleasePolicy);
  document.querySelector('#releasePolicyEditor').addEventListener('input', renderReleasePolicyPreview);
  document.querySelector('#releasePolicyChannel').addEventListener('change', populateReleasePolicyEditor);
  document.querySelector('#releasePolicyPlatform').addEventListener('change', populateReleasePolicyEditor);
  document.querySelector('#scheduleReleasePolicy').addEventListener('click', scheduleReleasePolicy);
  document.querySelector('#searchLiveOpsTesters').addEventListener('click', searchLiveOpsTesters);
  document.querySelector('#liveOpsTesterSearch').addEventListener('keydown', event => {
    if (event.key === 'Enter') searchLiveOpsTesters();
  });
  document.querySelector('#saveLiveOpsTesters').addEventListener('click', saveLiveOpsTesters);
  document.querySelector('#afkConfigEditor').addEventListener('submit', saveAfkConfig);
  document.querySelector('#forfeitConfigEditor').addEventListener('submit', saveForfeitConfig);
  document.querySelector('#loadCompetitive').addEventListener('click', loadCompetitive);
  document.querySelector('#publishCompetitive').addEventListener('click', publishCompetitive);
  document.querySelector('#rollbackCompetitive').addEventListener('click', rollbackCompetitive);
  document.querySelector('#competitiveConfigEditor').addEventListener('submit', saveCompetitiveDraft);
  document.querySelector('#competitiveSimulator').addEventListener('submit', runCompetitiveSimulation);
  document.querySelector('#competitiveSimulator select[name="playerCount"]').addEventListener('change', updateCompetitivePlacementOptions);
  document.querySelector('#createSeason').addEventListener('click', createCompetitiveSeason);
  document.querySelector('#loadRankedQueues').addEventListener('click', loadRankedQueues);
  document.querySelector('#competitivePlayerEditor').addEventListener('submit', adjustCompetitivePlayer);
  document.querySelector('#loadCatalog').addEventListener('click', loadCatalog);
  document.querySelector('#newCatalogItem').addEventListener('click', createCatalogItemDraft);
  document.querySelector('#publishCatalog').addEventListener('click', publishCatalog);
  document.querySelector('#catalogSearch').addEventListener('input', renderCatalog);
  document.querySelector('#catalogFilter').addEventListener('change', renderCatalog);
  document.querySelector('#catalogStateFilter').addEventListener('change', renderCatalog);
  document.querySelector('#catalogEditor').addEventListener('submit', saveCatalogItem);
  document.querySelector('#catalogEditor').addEventListener('input', syncCatalogDesigner);
  document.querySelector('#catalogEditor').addEventListener('change', syncCatalogDesigner);
  document.querySelector('#catalogEditor select[name="type"]').addEventListener('change', () => renderCatalogAssetHelp());
  document.querySelector('#catalogAdvancedToggle').addEventListener('click', toggleCatalogAdvanced);
  document.querySelectorAll('.palette-card').forEach(button => button.addEventListener('click', () => applyCatalogPalette(button)));
  document.querySelector('#catalogAsset').addEventListener('change', previewCatalogAsset);
  document.querySelector('#uploadCatalogAsset').addEventListener('click', uploadCatalogAsset);
  document.querySelector('#duplicateCatalogItem').addEventListener('click', duplicateCatalogItem);
  document.querySelector('#archiveCatalogItem').addEventListener('click', archiveCatalogItem);
  document.querySelector('#loadClubs').addEventListener('click', loadClubs);
  document.querySelector('#searchClubs').addEventListener('click', loadClubs);
  document.querySelector('#clubSearch').addEventListener('keydown', event => {
    if (event.key === 'Enter') loadClubs();
  });
  document.querySelector('#loadAdmins').addEventListener('click', loadAdmins);
  document.querySelector('#replaceRecoveryForm').addEventListener('submit', replaceMyRecoveryCodes);
  document.querySelector('#forgetReplacement').addEventListener('click', clearReplacement);
  document.querySelector('#ownRecovery').addEventListener('toggle', event => {
    if (!event.currentTarget.open) clearReplacement();
  });
  window.addEventListener('pagehide', clearReplacement);
  document.querySelector('#adminCreateForm').addEventListener('submit', createAdmin);
  document.querySelector('#loadAudit').addEventListener('click', loadAudit);
}

async function loadMetrics() {
  try {
    const { metrics } = await api('/metrics');
    status(`${metrics.users} players - ${metrics.activeRooms} active rooms - ${metrics.clubs} clubs - ${metrics.openTickets} open tickets`);
  } catch {
    status('');
  }
}

function healthStatusLabel(value) {
  if (value === 'healthy') return 'Healthy';
  if (value === 'warning') return 'Warning';
  if (value === 'critical') return 'Critical';
  return 'Unknown';
}

function healthStatusSummary(health) {
  if (health.status === 'critical') return 'Immediate attention is needed';
  if (health.status === 'warning') return 'Nine Below is operating with warnings';
  return 'All monitored systems are healthy';
}

function renderHealthReport(health) {
  const overall = document.querySelector('#healthOverall');
  const message = document.querySelector('#healthMessage');
  const summary = document.querySelector('#healthSummary');
  const grid = document.querySelector('#healthGrid');
  const events = document.querySelector('#healthEvents');
  const indicator = document.querySelector('#healthTabIndicator');
  if (!overall || !message || !summary || !grid || !events || !indicator) return;

  document.querySelector('#healthSignIn')?.classList.add('hidden');
  document.querySelector('#refreshHealth')?.classList.remove('hidden');
  overall.textContent = healthStatusSummary(health);
  overall.className = `health-heading health-${health.status}`;
  message.textContent = `Last checked ${new Date(health.checkedAt).toLocaleString()}. The Health badge remains live throughout the admin console.`;
  indicator.className = `health-tab-indicator health-${health.status}`;
  indicator.setAttribute('aria-label', `Health status: ${healthStatusLabel(health.status)}`);
  indicator.title = `Health: ${healthStatusLabel(health.status)}`;

  summary.innerHTML = ['healthy', 'warning', 'critical'].map(statusValue => `
    <div class="health-summary-stat health-${statusValue}">
      <span>${escapeHtml(healthStatusLabel(statusValue))}</span>
      <strong>${Number(health.counts?.[statusValue] || 0).toLocaleString()}</strong>
    </div>
  `).join('');

  // The ten-second refresh replaces the cards. Keep only UI state by
  // check ID, never copies of the previous response or detached elements.
  const openChecks = new Set(Array.from(grid.querySelectorAll('.health-details[open]'),
    item => item.closest('article')?.dataset.healthId));
  const focused = document.activeElement;
  const focusedCheck = focused?.matches('.health-details > summary') && grid.contains(focused)
    ? focused.closest('article')?.dataset.healthId : null;
  grid.innerHTML = (health.checks || []).map(check => {
    const metrics = (check.metrics || []).map(metric => `
      <div class="health-metric">
        <span>${escapeHtml(metric.label)}</span>
        <strong>${escapeHtml(metric.value)}</strong>
      </div>
    `).join('');
    const details = (check.details || []).map(item => `<li>${escapeHtml(item)}</li>`).join('');
    const guidance = (check.guidance || []).map(item => `<li>${escapeHtml(item)}</li>`).join('');
    const latency = Number.isFinite(check.latencyMs) ? ` · ${Number(check.latencyMs).toLocaleString()} ms` : '';
    return `
      <article class="health-card health-${escapeHtml(check.status)}" data-health-id="${escapeHtml(check.id)}">
        <div class="health-card-header">
          <div>
            <p class="health-card-title"><span class="health-dot" aria-hidden="true"></span>${escapeHtml(check.title)}</p>
            <span class="health-state-label">${escapeHtml(healthStatusLabel(check.status))}</span>
          </div>
          <time datetime="${escapeHtml(new Date(check.checkedAt).toISOString())}">${escapeHtml(new Date(check.checkedAt).toLocaleTimeString())}${escapeHtml(latency)}</time>
        </div>
        <p class="health-card-summary">${escapeHtml(check.summary)}</p>
        <div class="health-metrics">${metrics}</div>
        <details class="health-details">
          <summary>View context and next steps</summary>
          ${details ? `<h3>Context</h3><ul>${details}</ul>` : ''}
          ${guidance ? `<h3>Recommended action</h3><ul>${guidance}</ul>` : '<p>No action is currently required.</p>'}
        </details>
      </article>
    `;
  }).join('');

  for (const card of grid.querySelectorAll('article[data-health-id]')) {
    const id = card.dataset.healthId;
    if (openChecks.has(id)) card.querySelector('.health-details').open = true;
    if (id === focusedCheck) card.querySelector('summary').focus({ preventScroll: true });
  }

  events.innerHTML = (health.recentEvents || []).length
    ? health.recentEvents.map(event => `
      <div class="health-event health-${escapeHtml(event.status)}">
        <span class="health-dot" aria-hidden="true"></span>
        <div>
          <strong>${escapeHtml(event.title)}</strong>
          <p>${escapeHtml(healthStatusLabel(event.previousStatus))} → ${escapeHtml(healthStatusLabel(event.status))}: ${escapeHtml(event.summary)}</p>
          <time datetime="${escapeHtml(new Date(event.at).toISOString())}">${escapeHtml(new Date(event.at).toLocaleString())}</time>
        </div>
      </div>
    `).join('')
    : '<div class="empty-state">No health warnings or status changes have been detected since this server process started.</div>';
}

function renderHealthFailure(error) {
  const denied = error.status === 401 || error.status === 403;
  const mfa = error.code === 'ADMIN_MFA_REQUIRED';
  const signIn = error.status === 401 || mfa || error.code === 'ADMIN_MFA_ENROLLMENT_REQUIRED';
  if (denied) {
    stopHealthPolling();
    clearReplacement();
  }
  const title = mfa ? 'Verification expired' : signIn ? 'Sign in required'
    : denied ? 'Health access denied' : 'Health report unavailable';
  const overall = document.querySelector('#healthOverall');
  if (overall) {
    overall.textContent = title;
    overall.className = 'health-heading health-unknown';
  }
  const message = document.querySelector('#healthMessage');
  if (message) {
    message.textContent = signIn ? 'Sign in again to resume live checks. This is not a service alert.'
      : denied ? 'Your session cannot access this report. Check permissions with an owner.'
        : 'No current report. Refresh now and check Railway if the problem continues.';
  }
  for (const id of ['healthSummary', 'healthGrid', 'healthEvents']) {
    document.querySelector('#' + id)?.replaceChildren();
  }
  document.querySelector('#healthSignIn')?.classList.toggle('hidden', !signIn);
  document.querySelector('#refreshHealth')?.classList.toggle('hidden', signIn);
  const indicator = document.querySelector('#healthTabIndicator');
  if (indicator) {
    indicator.className = 'health-tab-indicator health-unknown';
    indicator.title = 'Health status: ' + title;
    indicator.setAttribute('aria-label', indicator.title);
  }
}

async function loadHealth({ force = false } = {}) {
  if (healthRequestInFlight) return;
  const refreshButton = document.querySelector('#refreshHealth');
  healthRequestInFlight = true;
  if (refreshButton) {
    refreshButton.disabled = true;
    refreshButton.textContent = 'Checking...';
  }
  try {
    const { health } = await api(`/health${force ? '?refresh=1' : ''}`);
    renderHealthReport(health);
  } catch (error) {
    renderHealthFailure(error);
  } finally {
    healthRequestInFlight = false;
    if (refreshButton) {
      refreshButton.disabled = false;
      refreshButton.textContent = 'Refresh now';
    }
  }
}

function stopHealthPolling() {
  if (!healthPollTimer) return;
  clearInterval(healthPollTimer);
  healthPollTimer = null;
}

function startHealthPolling() {
  stopHealthPolling();
  const healthActive = !!document.querySelector('#health.active');
  loadHealth();
  healthPollTimer = setInterval(() => {
    if (document.visibilityState !== 'hidden') loadHealth();
  }, healthActive ? 10_000 : 30_000);
}

async function searchPlayers() {
  const q = document.querySelector('#playerSearch').value.trim();
  const archived = document.querySelector('#showArchivedPlayers')?.checked ? '1' : '0';
  const { users } = await api(`/users?q=${encodeURIComponent(q)}&archived=${archived}`);
  playerSearchResults = users || [];
  selectedPlayerBulkIds = new Set();
  renderPlayerResults();
}

async function loadUser(userId) {
  const { user } = await api(`/users/${encodeURIComponent(userId)}`);
  selectedUser = user;
  renderUserDetail(user);
  highlightSelectedPlayerRow(user.userId);
}

function renderPlayerResults() {
  const output = document.querySelector('#playerResults');
  const countNode = document.querySelector('#playerResultCount');
  const filter = document.querySelector('#playerResultFilter')?.value.trim().toLowerCase() || '';
  const visibleUsers = playerSearchResults
    .filter(user => !filter || playerFilterText(user).includes(filter))
    .sort(comparePlayers);

  if (countNode) {
    const total = playerSearchResults.length;
    const visible = visibleUsers.length;
    countNode.textContent = total ? `${visible.toLocaleString()} of ${total.toLocaleString()} players shown` : 'No players loaded';
  }

  if (!visibleUsers.length) {
    output.innerHTML = '<div class="empty-state">No matching players found.</div>';
    return;
  }

  const visibleIds = visibleUsers.map(user => user.userId);
  const selectedVisibleCount = visibleIds.filter(userId => selectedPlayerBulkIds.has(userId)).length;
  const allVisibleSelected = visibleIds.length > 0 && selectedVisibleCount === visibleIds.length;
  output.innerHTML = `
    <div class="bulk-toolbar">
      <label class="checkline compact-check">
        <input id="selectAllPlayers" type="checkbox" ${allVisibleSelected ? 'checked' : ''} />
        Select visible
      </label>
      <span class="muted">${selectedPlayerBulkIds.size.toLocaleString()} selected</span>
      <select id="playerBulkAction">
        <option value="revokeSessions">Revoke sessions</option>
        <option value="grantCoins">Grant or remove coins</option>
        <option value="grantXp">Grant or remove XP</option>
        <option value="chat_mute">Mute chat</option>
        <option value="suspension">Suspend</option>
        <option value="account_ban">Ban account</option>
        <option value="clear_moderation">Clear moderation</option>
        <option value="archive">Archive</option>
        <option value="restore">Restore</option>
      </select>
      <button id="runPlayerBulkAction" type="button" ${selectedPlayerBulkIds.size ? '' : 'disabled'}>Apply to Players</button>
    </div>
    <table class="admin-table player-table">
      <thead>
        <tr>
          <th class="select-cell">Select</th>
          ${PLAYER_TABLE_COLUMNS.map(column => `
            <th class="${column.align === 'right' ? 'numeric' : ''}">
              <button type="button" class="table-sort ${playerSort.key === column.key ? 'active' : ''}" data-sort="${escapeHtml(column.key)}">
                ${escapeHtml(column.label)}${playerSort.key === column.key ? ` ${playerSort.direction === 'asc' ? '^' : 'v'}` : ''}
              </button>
            </th>
          `).join('')}
        </tr>
      </thead>
      <tbody>
        ${visibleUsers.map(user => `
          <tr data-user-id="${escapeHtml(user.userId)}" tabindex="0" class="${selectedUser?.userId === user.userId ? 'selected' : ''}">
            <td class="select-cell"><input type="checkbox" data-select-user="${escapeHtml(user.userId)}" ${selectedPlayerBulkIds.has(user.userId) ? 'checked' : ''} aria-label="Select ${escapeHtml(user.displayName || user.userId)}" /></td>
            ${PLAYER_TABLE_COLUMNS.map(column => `
              <td class="${column.align === 'right' ? 'numeric' : ''} ${column.className || ''}">
                ${playerCellMarkup(user, column.key)}
              </td>
            `).join('')}
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;

  output.querySelectorAll('[data-sort]').forEach(button => {
    button.addEventListener('click', () => {
      const key = button.dataset.sort;
      playerSort = {
        key,
        direction: playerSort.key === key && playerSort.direction === 'asc' ? 'desc' : 'asc',
      };
      renderPlayerResults();
    });
  });
  output.querySelector('#selectAllPlayers')?.addEventListener('change', event => {
    visibleIds.forEach(userId => {
      if (event.currentTarget.checked) selectedPlayerBulkIds.add(userId);
      else selectedPlayerBulkIds.delete(userId);
    });
    renderPlayerResults();
  });
  output.querySelectorAll('[data-select-user]').forEach(input => {
    input.addEventListener('click', event => event.stopPropagation());
    input.addEventListener('change', event => {
      const userId = event.currentTarget.dataset.selectUser;
      if (event.currentTarget.checked) selectedPlayerBulkIds.add(userId);
      else selectedPlayerBulkIds.delete(userId);
      renderPlayerResults();
    });
  });
  output.querySelector('#runPlayerBulkAction')?.addEventListener('click', runPlayerBulkAction);
  output.querySelectorAll('[data-user-id]').forEach(row => {
    row.addEventListener('click', event => {
      if (event.target.closest('input, button, select')) return;
      loadUser(row.dataset.userId);
    });
    row.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        loadUser(row.dataset.userId);
      }
    });
  });
}

async function runPlayerBulkAction() {
  const userIds = [...selectedPlayerBulkIds];
  if (!userIds.length) return;
  const action = document.querySelector('#playerBulkAction')?.value || 'revokeSessions';
  const labels = {
    revokeSessions: 'revoke sessions for',
    grantCoins: 'adjust coins for',
    grantXp: 'adjust XP for',
    chat_mute: 'mute chat for',
    suspension: 'suspend',
    account_ban: 'ban',
    clear_moderation: 'clear moderation for',
    archive: 'archive',
    restore: 'restore',
  };
  if (!confirm(`Bulk ${labels[action] || action} ${userIds.length} selected player${userIds.length === 1 ? '' : 's'}?`)) return;
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  const payload = { action, userIds, reason };
  if (action === 'grantCoins' || action === 'grantXp') {
    const amount = Number(prompt(action === 'grantCoins' ? 'Coin amount, e.g. 500 or -250' : 'XP amount, e.g. 500 or -250', '500'));
    if (!Number.isFinite(amount) || amount === 0) return alert('Enter a non-zero amount.');
    payload.amount = amount;
  }
  if (action === 'chat_mute' || action === 'suspension') {
    const hours = Number(prompt('Duration hours', '24'));
    payload.durationMs = Math.max(1, Number.isFinite(hours) ? hours : 24) * 60 * 60 * 1000;
  }
  try {
    const result = await api('/users/bulk', { method: 'POST', body: JSON.stringify(payload) });
    const ok = (result.results || []).filter(item => item.ok).length;
    const failed = (result.results || []).length - ok;
    status(`Bulk player action complete: ${ok} succeeded${failed ? `, ${failed} failed` : ''}.`, failed ? 'error' : 'ok');
    selectedPlayerBulkIds = new Set();
    await searchPlayers();
    if (selectedUser) loadUser(selectedUser.userId).catch(() => null);
  } catch (error) {
    alert(error.message);
  }
}

function highlightSelectedPlayerRow(userId) {
  document.querySelectorAll('#playerResults [data-user-id]').forEach(row => {
    row.classList.toggle('selected', row.dataset.userId === userId);
  });
}

function playerFilterText(user) {
  return PLAYER_TABLE_COLUMNS
    .map(column => String(playerRawValue(user, column.key) ?? ''))
    .join(' ')
    .toLowerCase();
}

function comparePlayers(a, b) {
  const direction = playerSort.direction === 'desc' ? -1 : 1;
  const left = playerSortValue(a, playerSort.key);
  const right = playerSortValue(b, playerSort.key);
  if (typeof left === 'number' && typeof right === 'number') return (left - right) * direction;
  return String(left).localeCompare(String(right), undefined, { numeric: true, sensitivity: 'base' }) * direction;
}

function playerSortValue(user, key) {
  const value = playerRawValue(user, key);
  if (value == null) return '';
  return value;
}

function playerCellMarkup(user, key) {
  const value = playerRawValue(user, key);
  if (key === 'displayName') return `<strong>${escapeHtml(value || 'Unnamed')}</strong>`;
  if (key === 'coins' || key === 'totalXp' || key === 'mmr' || key === 'games' || key === 'wins' || key === 'devices') {
    return escapeHtml(Number(value || 0).toLocaleString());
  }
  if (key === 'winRate') return escapeHtml(formatPercent(value));
  if (key === 'moderation') return `<span class="status-pill ${value === 'Clear' ? 'ok-pill' : 'danger-pill'}">${escapeHtml(value)}</span>`;
  if (key === 'lastSeen') return escapeHtml(formatLastSeen(value));
  return escapeHtml(value || '-');
}

function playerRawValue(user, key) {
  const stats = user.statistics || {};
  const games = Number(stats.gamesPlayed || 0);
  const wins = Number(stats.wins || 0);
  switch (key) {
    case 'displayName':
      return user.displayName || '';
    case 'userId':
      return user.userId || '';
    case 'level':
      return Number(user.progression?.level || 1);
    case 'totalXp':
      return Number(user.progression?.totalXp || 0);
    case 'coins':
      return Number(user.currency?.coins || 0);
    case 'rank':
      return user.competitive?.league?.name || 'Unranked';
    case 'mmr':
      return Number(user.competitive?.mmr || 0);
    case 'games':
      return games;
    case 'wins':
      return wins;
    case 'winRate':
      return games ? wins / games : 0;
    case 'club':
      return user.clubId || 'No club';
    case 'moderation':
      return moderationStatus(user);
    case 'devices':
      return Number(user.deviceCount ?? user.knownDevices?.length ?? 0);
    case 'lastSeen':
      return Number(user.lastSeenAt || 0);
    default:
      return '';
  }
}

function moderationStatus(user) {
  if (user.archived) return 'Archived';
  const moderation = user.moderation || {};
  const currentTime = Date.now();
  if (moderation.accountBannedAt) return 'Banned';
  if (Number(moderation.suspendedUntil || 0) > currentTime) return 'Suspended';
  if (Number(moderation.chatMutedUntil || 0) > currentTime) return 'Muted';
  return 'Clear';
}

function formatPercent(value) {
  return `${Math.round((Number(value || 0)) * 100)}%`;
}

function formatLastSeen(value) {
  const timestamp = Number(value || 0);
  return timestamp ? new Date(timestamp).toLocaleString() : 'Never';
}

function renderUserDetail(user) {
  const node = document.querySelector('#playerDetail');
  node.classList.remove('hidden');
  const equipped = user.inventory?.equipped || {};
  const progression = user.progression || {};
  const cosmeticOptions = cosmeticSelectOptions(user);
  const forfeitDiscipline = user.forfeitDiscipline || {};
  const rankedForfeit = forfeitDiscipline.ranked || {};
  const rankedLockLabel = rankedForfeit.restricted && rankedForfeit.lockedUntil
    ? `Restricted until ${new Date(rankedForfeit.lockedUntil).toLocaleString()}`
    : 'Ranked access clear';
  node.innerHTML = `
    <h2>${escapeHtml(user.displayName)}</h2>
    <p class="muted">${escapeHtml(user.userId)}</p>
    <div class="statline">
      ${user.archived ? '<span class="chip danger-chip">Archived</span>' : ''}
      <span class="chip">Coins ${money(user.currency?.coins)}</span>
      <span class="chip">Level ${user.progression?.level ?? 1}</span>
      <span class="chip">${Number(progression.totalXp || 0).toLocaleString()} XP</span>
      <span class="chip">Wins ${user.statistics?.wins ?? 0}</span>
      <span class="chip">MMR ${user.competitive?.mmr ?? 0}</span>
    </div>
    <div class="admin-toolbox">
      <form id="playerProgressionEditor" class="card compact">
        <strong>Progression</strong>
        <p class="muted">Apply exactly one operation. Setting a level moves the player to the start of that level.</p>
        <div class="row three">
          <label>XP delta <input name="xpDelta" type="number" placeholder="+500 or -250" /></label>
          <label>Set total XP <input name="totalXp" type="number" min="0" placeholder="${Number(progression.totalXp || 0)}" /></label>
          <label>Set level <input name="level" type="number" min="1" max="500" placeholder="${Number(progression.level || 1)}" /></label>
        </div>
        <input name="reason" placeholder="Required audit reason" required />
        <button type="submit">Apply Progression</button>
      </form>
      <form id="playerCoinsEditor" class="card compact">
        <strong>Currency</strong>
        <p class="muted">Add or remove spendable coins without touching account ownership.</p>
        <div class="row two">
          <label>Coin delta <input name="amount" type="number" placeholder="+500 or -250" required /></label>
          <label>Reason <input name="reason" placeholder="Required audit reason" required /></label>
        </div>
        <button type="submit">Adjust Coins</button>
      </form>
      <form id="playerCosmeticEditor" class="card compact">
        <strong>Cosmetics</strong>
        <p class="muted">Grant, revoke, or equip any catalog item for this player.</p>
        <label>Catalog item
          <select name="cosmeticId" required>
            ${cosmeticOptions}
          </select>
        </label>
        <input name="reason" placeholder="Required audit reason" required />
        <div class="actions-inline">
          <button type="submit" name="intent" value="grant">Grant</button>
          <button type="submit" name="intent" value="equip" class="ghost">Equip</button>
          <button type="submit" name="intent" value="revoke" class="danger">Revoke</button>
        </div>
      </form>
      <form id="playerForfeitEditor" class="card compact">
        <strong>Forfeit Discipline</strong>
        <p class="muted">${escapeHtml(rankedLockLabel)} - ${Number(rankedForfeit.rollingCount || 0)} in the rolling window - ${Number(rankedForfeit.seasonCount || 0)} this season.</p>
        <div class="row two">
          <label>Manual restriction (hours) <input name="durationHours" type="number" min="1" max="8760" value="24" /></label>
          <label>Reason <input name="reason" placeholder="Required audit reason" required /></label>
        </div>
        <div class="actions-inline">
          <button type="submit" name="intent" value="set">Set Restriction</button>
          <button type="submit" name="intent" value="lift" class="ghost">Lift Restriction</button>
          <button type="submit" name="intent" value="reset" class="danger">Reset History</button>
        </div>
        <div class="list">
          ${(forfeitDiscipline.events || []).slice(0, 6).map(item => `<p class="muted">${escapeHtml(String(item.matchType || 'match'))} - ${escapeHtml(new Date(item.settledAt).toLocaleString())} - ${escapeHtml(item.roomCode || 'no room')}</p>`).join('') || '<p class="muted">No recorded forfeits.</p>'}
        </div>
      </form>
    </div>
    <div class="card">
      <strong>Equipped</strong>
      <p class="muted">Card: ${escapeHtml(equipped.cardBack || 'default')} - Icon: ${escapeHtml(equipped.avatarIcon || 'default')} - Frame: ${escapeHtml(equipped.avatarFrame || 'default')} - Accessory: ${escapeHtml(equipped.avatarAccessory || 'none')} - Title: ${escapeHtml(equipped.title || 'default')} - Table: ${escapeHtml(equipped.tableTheme || 'default')}</p>
    </div>
    <div class="card">
      <strong>Devices</strong>
      ${(user.knownDevices || []).map(device => `<p class="muted">${escapeHtml(device.platform)} - ${escapeHtml(device.deviceHash.slice(0, 14))} - ${new Date(device.lastSeenAt).toLocaleString()}</p>`).join('') || '<p class="muted">No devices recorded yet.</p>'}
    </div>
    <div class="actions">
      <button data-action="rename">Rename</button>
      <button data-action="password">Reset Password</button>
      <button data-action="sessions">Revoke Sessions</button>
      <button data-action="mute">Mute Chat</button>
      <button data-action="suspend">Suspend</button>
      <button data-action="ban" class="danger">Ban Account</button>
      <button data-action="deviceBan" class="danger">Ban Device</button>
      <button data-action="clear">Clear Moderation</button>
      ${user.archived
        ? '<button data-action="restore">Restore Player</button>'
        : '<button data-action="archive" class="danger">Archive Player</button>'}
    </div>
  `;
  node.querySelector('#playerProgressionEditor')?.addEventListener('submit', adjustPlayerProgression);
  node.querySelector('#playerCoinsEditor')?.addEventListener('submit', adjustPlayerCoins);
  node.querySelector('#playerCosmeticEditor')?.addEventListener('submit', adjustPlayerCosmetic);
  node.querySelector('#playerForfeitEditor')?.addEventListener('submit', managePlayerForfeit);
  node.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', () => runUserAction(button.dataset.action)));
}

function cosmeticSelectOptions(user) {
  const cosmetics = [...(user.cosmetics || [])]
    .sort((a, b) => String(a.type || '').localeCompare(String(b.type || '')) || String(a.name || '').localeCompare(String(b.name || '')));
  if (!cosmetics.length) return '<option value="">No catalog items loaded</option>';
  return cosmetics.map(item => {
    const ownership = item.owned ? 'owned' : item.eligible ? 'eligible' : item.unlockStatus || 'locked';
    return `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)} - ${escapeHtml(item.type)} - ${escapeHtml(ownership)}</option>`;
  }).join('');
}

async function adjustPlayerProgression(event) {
  event.preventDefault();
  if (!selectedUser) return;
  const form = event.currentTarget;
  const payload = { reason: form.elements.reason.value };
  const xpDelta = form.elements.xpDelta.value.trim();
  const totalXp = form.elements.totalXp.value.trim();
  const level = form.elements.level.value.trim();
  const operations = [xpDelta, totalXp, level].filter(Boolean).length;
  if (operations !== 1) {
    alert('Fill exactly one progression field: XP delta, total XP, or level.');
    return;
  }
  if (xpDelta) payload.xpDelta = Number(xpDelta);
  if (totalXp) payload.totalXp = Number(totalXp);
  if (level) payload.level = Number(level);
  await api(`/users/${selectedUser.userId}/progression/adjust`, { method: 'POST', body: JSON.stringify(payload) });
  status('Progression updated.', 'ok');
  await loadUser(selectedUser.userId);
}

async function adjustPlayerCoins(event) {
  event.preventDefault();
  if (!selectedUser) return;
  const form = event.currentTarget;
  await api(`/users/${selectedUser.userId}/coins/adjust`, {
    method: 'POST',
    body: JSON.stringify({
      amount: Number(form.elements.amount.value),
      reason: form.elements.reason.value,
    }),
  });
  status('Coins updated.', 'ok');
  await loadUser(selectedUser.userId);
}

async function adjustPlayerCosmetic(event) {
  event.preventDefault();
  if (!selectedUser) return;
  const form = event.currentTarget;
  const intent = event.submitter?.value || 'grant';
  const cosmeticId = form.elements.cosmeticId.value;
  if (!cosmeticId) return;
  const endpoint = intent === 'equip' ? 'equip' : intent === 'revoke' ? 'revoke' : 'grant';
  await api(`/users/${selectedUser.userId}/cosmetics/${endpoint}`, {
    method: 'POST',
    body: JSON.stringify({
      cosmeticId,
      reason: form.elements.reason.value,
    }),
  });
  status(`Cosmetic ${endpoint} complete.`, 'ok');
  await loadUser(selectedUser.userId);
}

async function managePlayerForfeit(event) {
  event.preventDefault();
  if (!selectedUser) return;
  const form = event.currentTarget;
  const action = event.submitter?.value || 'lift';
  const reason = form.elements.reason.value.trim();
  if (!reason) return status('An administrative reason is required.', 'error');
  if (action === 'reset' && !confirm('Reset this player\'s complete forfeit history and lift the current ranked restriction?')) return;
  await api(`/users/${selectedUser.userId}/forfeit-discipline`, {
    method: 'POST',
    body: JSON.stringify({
      action,
      durationHours: action === 'set' ? Number(form.elements.durationHours.value) : undefined,
      reason,
    }),
  });
  status(action === 'reset' ? 'Forfeit history reset.' : action === 'set' ? 'Ranked restriction set.' : 'Ranked restriction lifted.', 'ok');
  await loadUser(selectedUser.userId);
}

async function runUserAction(action) {
  if (!selectedUser) return;
  try {
    if (action === 'coins') {
      const amount = prompt('Coin amount to add or remove, e.g. 500 or -250');
      const reason = prompt('Reason for audit log');
      await api(`/users/${selectedUser.userId}/coins/adjust`, { method: 'POST', body: JSON.stringify({ amount, reason }) });
    }
    if (action === 'rename') {
      const displayName = prompt('New display name', selectedUser.displayName);
      const reason = prompt('Reason for audit log');
      await api(`/users/${selectedUser.userId}/profile`, { method: 'PATCH', body: JSON.stringify({ displayName, reason }) });
    }
    if (action === 'password') {
      const temporaryPassword = prompt('Temporary password, or leave blank to generate') || undefined;
      const reason = prompt('Reason for audit log');
      const result = await api(`/users/${selectedUser.userId}/password-reset`, { method: 'POST', body: JSON.stringify({ temporaryPassword, reason }) });
      alert(`Temporary password: ${result.temporaryPassword}`);
    }
    if (action === 'grant' || action === 'revoke') {
      const cosmeticId = prompt('Cosmetic id');
      const reason = prompt('Reason for audit log');
      await api(`/users/${selectedUser.userId}/cosmetics/${action}`, { method: 'POST', body: JSON.stringify({ cosmeticId, reason }) });
    }
    if (action === 'sessions') {
      const reason = prompt('Reason for audit log');
      await api(`/users/${selectedUser.userId}/sessions/revoke`, { method: 'POST', body: JSON.stringify({ reason }) });
    }
    if (['mute', 'suspend', 'ban', 'deviceBan', 'clear'].includes(action)) {
      const map = { mute: 'chat_mute', suspend: 'suspension', ban: 'account_ban', deviceBan: 'device_ban', clear: 'clear' };
      const reason = prompt('Reason for audit log');
      const durationMs = action === 'mute' || action === 'suspend' ? Number(prompt('Duration hours', '24')) * 60 * 60 * 1000 : 0;
      await api(`/users/${selectedUser.userId}/moderation`, { method: 'POST', body: JSON.stringify({ action: map[action], durationMs, reason }) });
    }
    if (action === 'archive') {
      const reason = prompt('Reason for archiving this player');
      if (!reason) return;
      if (!confirm(`Archive ${selectedUser.displayName}? This disables login and game access but keeps records.`)) return;
      await api(`/users/${selectedUser.userId}/archive`, { method: 'POST', body: JSON.stringify({ reason }) });
    }
    if (action === 'restore') {
      const reason = prompt('Reason for restoring this player');
      if (!reason) return;
      await api(`/users/${selectedUser.userId}/restore`, { method: 'POST', body: JSON.stringify({ reason }) });
    }
    status('Action completed.', 'ok');
    await loadUser(selectedUser.userId);
  } catch (error) {
    alert(error.message);
  }
}

async function loadInvites() {
  const { inviteRequired, invites } = await api('/invites');
  const output = document.querySelector('#inviteOutput');
  const header = document.createElement('div');
  header.className = 'card';
  header.innerHTML = `<strong>Signup gate: ${inviteRequired ? 'Invite required' : 'Open signup'}</strong><p class="muted">Set REQUIRE_INVITE_CODE=1 on staging to require these codes.</p>`;
  const cards = (invites || []).map(invite => {
    const card = document.createElement('div');
    card.className = `card ${invite.status !== 'active' ? 'dim' : ''}`;
    card.innerHTML = `
      <strong>••••${escapeHtml(invite.codePreview || '')} <span class="chip">${escapeHtml(invite.status)}</span></strong>
      <p class="muted">${escapeHtml(invite.label)} - ${invite.remainingUses}/${invite.maxUses} remaining${invite.expiresAt ? ` - expires ${new Date(invite.expiresAt).toLocaleDateString()}` : ''}</p>
      ${invite.note ? `<p>${escapeHtml(invite.note)}</p>` : ''}
      <div class="statline">
        ${(invite.uses || []).slice(-6).map(use => `<span class="chip">${escapeHtml(use.displayName)} ${new Date(use.usedAt).toLocaleDateString()}</span>`).join('')}
      </div>
      ${invite.status === 'active' ? '<button class="danger">Disable Invite</button>' : ''}
    `;
    const disable = card.querySelector('button');
    if (disable) disable.addEventListener('click', () => disableInvite(invite.inviteId));
    return card;
  });
  output.replaceChildren(header, ...cards);
}

async function createInvite(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  const expiresAtValue = form.elements.expiresAt.value;
  const created = await api('/invites', {
    method: 'POST',
    body: JSON.stringify({
      reason,
      code: form.elements.code.value,
      label: form.elements.label.value,
      maxUses: form.elements.maxUses.value ? Number(form.elements.maxUses.value) : 1,
      expiresAt: expiresAtValue ? new Date(`${expiresAtValue}T23:59:59Z`).getTime() : null,
      note: form.elements.note.value,
    }),
  });
  form.reset();
  status(`Invite created: ${created.invite.code}. Copy it now; only the ending ${created.invite.codePreview} will be shown later.`, 'ok');
  await loadInvites();
}

async function disableInvite(inviteId) {
  const reason = prompt('Reason for disabling this invite');
  if (!reason) return;
  await api(`/invites/${encodeURIComponent(inviteId)}/disable`, { method: 'POST', body: JSON.stringify({ reason }) });
  status('Invite disabled.', 'ok');
  await loadInvites();
}

function earlyAccessCan(permission) {
  return earlyAccessPermissions.includes('*') || earlyAccessPermissions.includes(permission);
}

async function loadEarlyAccess() {
  try {
    const [overview, session, signups] = await Promise.all([
      api('/early-access/summary'),
      api('/auth/me'),
      api('/early-access/signups'),
    ]);
    earlyAccessPermissions = session.admin?.permissions || [];
    const canSend = earlyAccessCan('earlyAccess:send');
    const campaigns = canSend ? await api('/early-access/campaigns') : { campaigns: [] };
    earlyAccessSignupsCache = signups.signups || [];
    earlyAccessCampaignsCache = campaigns.campaigns || [];
    renderEarlyAccessOverview(overview);
    renderEarlyAccessSignups();
    renderEarlyAccessCampaigns();
    document.querySelector('#earlyAccessCampaignPanel').hidden = !canSend;
    document.querySelector('#earlyAccessCampaignListPanel').hidden = !canSend;
    document.querySelector('#earlyAccessConfigPanel').hidden = !canSend;
    document.querySelector('#exportEarlyAccess').hidden = !earlyAccessCan('earlyAccess:export');
    document.querySelector('#exportGooglePlay').hidden = !earlyAccessCan('earlyAccess:export');
  } catch (error) {
    status(error.message, 'error');
  }
}

function renderEarlyAccessOverview({ summary, config, email, inviteRequired }) {
  const stats = document.querySelector('#earlyAccessStats');
  const values = [
    ['Confirmed', summary.confirmed], ['Pending', summary.pending], ['Unsubscribed', summary.unsubscribed], ['Selected', summary.selected],
    ['Ready', summary.ready], ['Invited', summary.invited], ['Activated', summary.activated],
    ['iOS interest', summary.platforms?.ios], ['Android interest', summary.platforms?.android], ['Browser later', summary.platforms?.web_future],
  ];
  stats.innerHTML = values.map(([label, value]) => `<div class="summary-stat"><span>${escapeHtml(label)}</span><strong>${Number(value || 0).toLocaleString()}</strong></div>`).join('');
  document.querySelector('#earlyAccessReadiness').innerHTML = `
    <div class="split-header"><strong>Launch readiness</strong><span class="chip ${email.enabled ? 'gold' : ''}">${email.enabled ? 'Campaign email ready' : 'Campaign email locked'}</span></div>
    <p class="muted">Registration: ${escapeHtml(config.enrollmentStatus)} · SMTP: ${email.emailConfigured ? 'configured' : 'missing'} · Postal address: ${email.postalAddressConfigured ? 'configured' : 'missing'} · Security keys: ${email.security?.ready ? 'ready' : 'missing'} · Invite gate: ${inviteRequired ? 'required' : 'open'} · ${Number(email.emailsPerMinute || 0)} email/minute</p>
  `;
  const form = document.querySelector('#earlyAccessConfigForm');
  form.elements.enrollmentStatus.value = config.enrollmentStatus;
  form.elements.statusMessage.value = config.statusMessage;
}

async function saveEarlyAccessConfig(event) {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api('/early-access/config', {
      method: 'PATCH',
      body: JSON.stringify({
        config: { enrollmentStatus: form.elements.enrollmentStatus.value, statusMessage: form.elements.statusMessage.value },
        reason: form.elements.reason.value,
      }),
    });
    form.elements.reason.value = '';
    status('Early-access registration status saved.', 'ok');
    await loadEarlyAccess();
  } catch (error) {
    status(error.message, 'error');
  }
}

function earlyAccessQuery() {
  const params = new URLSearchParams();
  const values = {
    q: document.querySelector('#earlyAccessSearch').value.trim(),
    status: document.querySelector('#earlyAccessConsentFilter').value,
    platform: document.querySelector('#earlyAccessPlatformFilter').value,
    stage: document.querySelector('#earlyAccessStageFilter').value,
  };
  Object.entries(values).forEach(([key, value]) => { if (value) params.set(key, value); });
  return params;
}

async function loadEarlyAccessSignups() {
  try {
    const { signups } = await api(`/early-access/signups?${earlyAccessQuery()}`);
    earlyAccessSignupsCache = signups || [];
    renderEarlyAccessSignups();
  } catch (error) {
    status(error.message, 'error');
  }
}

function renderEarlyAccessSignups() {
  const output = document.querySelector('#earlyAccessSignups');
  if (!earlyAccessSignupsCache.length) {
    output.innerHTML = '<div class="empty-state">No early-access signups match these filters.</div>';
    return;
  }
  output.innerHTML = `
    <table class="admin-table early-access-table">
      <thead><tr><th>Contact</th><th>Platforms</th><th>Consent</th><th>Tester stage</th><th>Tags</th><th>Activity</th><th>Notes & consent history</th><th>Actions</th></tr></thead>
      <tbody>${earlyAccessSignupsCache.map(item => item.erasedAt ? `
        <tr>
          <td><strong>Contact erased</strong><br><span class="mono-cell">${escapeHtml(item.signupId)}</span></td>
          <td colspan="7" class="muted">Unsubscribed · Read-only consent record</td>
        </tr>` : `
        <tr data-signup-id="${escapeHtml(item.signupId)}">
          <td><strong>${escapeHtml(item.firstName || 'Unnamed')}</strong><br><span class="muted">${escapeHtml(item.email || 'PII erased')}</span><br><span class="mono-cell">${escapeHtml(item.signupId)}</span></td>
          <td>${item.platforms.map(platform => `<span class="chip">${escapeHtml(platform === 'web_future' ? 'browser later' : platform)}</span>`).join(' ')}</td>
          <td><span class="status-pill ${item.consentStatus === 'confirmed' ? 'ok-pill' : item.consentStatus === 'unsubscribed' ? 'danger-pill' : ''}">${escapeHtml(item.consentStatus)}</span></td>
          <td><select class="early-access-stage">${['waitlisted','selected','onboarding','ready','invited','activated','declined'].map(stage => `<option value="${stage}" ${item.testerStage === stage ? 'selected' : ''}>${stage}</option>`).join('')}</select></td>
          <td><input class="early-access-tags" value="${escapeHtml((item.tags || []).join(', '))}" placeholder="comma-separated" /></td>
          <td><span class="muted">Joined ${new Date(item.createdAt).toLocaleDateString()}<br>${item.activatedAt ? `Activated ${new Date(item.activatedAt).toLocaleDateString()}` : escapeHtml(item.source || 'website')}</span></td>
          <td>
            <details>
              <summary>${Number(item.notes?.length || 0)} notes · ${Number(item.consentHistory?.length || 0)} consent events</summary>
              <div class="early-access-history">
                ${(item.consentHistory || []).map(event => `<p><strong>${escapeHtml(event.type || 'consent')}</strong><br><span class="muted">${new Date(event.at || item.createdAt).toLocaleString()}</span></p>`).join('') || '<p class="muted">No consent events recorded.</p>'}
                ${(item.notes || []).map(note => `<p>${escapeHtml(note.text)}<br><span class="muted">${escapeHtml(note.adminName || 'Admin')} · ${new Date(note.createdAt).toLocaleString()}</span></p>`).join('') || '<p class="muted">No internal notes.</p>'}
                <label>Add internal note<textarea class="early-access-note" rows="2" maxlength="500"></textarea></label>
                <label>Audit reason<input class="early-access-reason" maxlength="240" placeholder="Required for changes" /></label>
              </div>
            </details>
          </td>
          <td><div class="actions-inline"><button data-early-action="save">Save</button><button data-early-action="unsubscribe" class="ghost">Unsubscribe</button>${earlyAccessCan('earlyAccess:erase') ? '<button data-early-action="erase" class="danger">Erase PII</button>' : ''}</div></td>
        </tr>`).join('')}</tbody>
    </table>`;
  output.querySelectorAll('[data-early-action]').forEach(button => {
    button.addEventListener('click', () => runEarlyAccessSignupAction(button.closest('[data-signup-id]'), button.dataset.earlyAction));
  });
}

async function runEarlyAccessSignupAction(row, action) {
  const signupId = row.dataset.signupId;
  const reasonField = row.querySelector('.early-access-reason');
  const reason = reasonField?.value.trim() || '';
  if (!reason) {
    status('Enter an audit reason in the participant history panel.', 'error');
    row.querySelector('details').open = true;
    reasonField?.focus();
    return;
  }
  try {
    if (action === 'erase') {
      if (!confirm('Permanently erase this signup’s contact information? The suppression record remains temporarily.')) return;
      await api(`/early-access/signups/${encodeURIComponent(signupId)}/erase`, { method: 'POST', body: JSON.stringify({ reason }) });
    } else {
      const note = action === 'save' ? (row.querySelector('.early-access-note')?.value || '') : '';
      await api(`/early-access/signups/${encodeURIComponent(signupId)}`, {
        method: 'PATCH',
        body: JSON.stringify(action === 'unsubscribe' ? { reason, unsubscribe: true } : {
          reason,
          testerStage: row.querySelector('.early-access-stage').value,
          tags: row.querySelector('.early-access-tags').value.split(',').map(value => value.trim()).filter(Boolean),
          note,
        }),
      });
    }
    status('Early-access signup updated.', 'ok');
    await Promise.all([loadEarlyAccessSignups(), loadEarlyAccessSummaryOnly()]);
  } catch (error) {
    status(error.message, 'error');
  }
}

async function loadEarlyAccessSummaryOnly() {
  const overview = await api('/early-access/summary');
  renderEarlyAccessOverview(overview);
}

async function exportEarlyAccess(format) {
  const query = earlyAccessQuery();
  if (format === 'google-play') query.set('format', 'google-play');
  try {
    const response = await fetch(`/admin/api/early-access/export.csv?${query}`, { credentials: 'same-origin' });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || 'Export failed.');
    }
    const blob = await response.blob();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = format === 'google-play' ? 'nine-below-google-play-testers.csv' : 'nine-below-early-access.csv';
    link.click();
    URL.revokeObjectURL(link.href);
    status('Early-access export downloaded and recorded in the audit log.', 'ok');
  } catch (error) {
    status(error.message, 'error');
  }
}

async function createEarlyAccessCampaignDraft(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const value = name => form.elements[name].value;
  const payload = {
    internalName: value('internalName'),
    type: value('type'),
    targetPlatform: value('targetPlatform'),
    waveSize: Number(value('waveSize')),
    startAt: value('startAt') ? new Date(value('startAt')).getTime() : null,
    scheduledAt: value('scheduledAt') ? new Date(value('scheduledAt')).getTime() : null,
    accessUrl: value('accessUrl'),
    subject: value('subject'),
    preheader: value('preheader'),
    heading: value('heading'),
    body: value('body'),
    focusBullets: value('focusBullets').split('\n').map(line => line.trim()).filter(Boolean),
    feedbackInstructions: value('feedbackInstructions'),
    ctaLabel: value('ctaLabel'),
    reason: value('reason'),
  };
  try {
    const endpoint = earlyAccessEditingCampaignId
      ? `/early-access/campaigns/${encodeURIComponent(earlyAccessEditingCampaignId)}`
      : '/early-access/campaigns';
    await api(endpoint, { method: earlyAccessEditingCampaignId ? 'PATCH' : 'POST', body: JSON.stringify(payload) });
    earlyAccessEditingCampaignId = null;
    form.reset();
    form.elements.waveSize.value = '100';
    form.querySelector('button[type="submit"]').textContent = 'Create Draft Campaign';
    status('Draft early-access campaign saved.', 'ok');
    await loadEarlyAccessCampaigns();
  } catch (error) {
    status(error.message, 'error');
  }
}

async function loadEarlyAccessCampaigns() {
  try {
    const { campaigns } = await api('/early-access/campaigns');
    earlyAccessCampaignsCache = campaigns || [];
    renderEarlyAccessCampaigns();
  } catch (error) {
    status(error.message, 'error');
  }
}

function renderEarlyAccessCampaigns() {
  const output = document.querySelector('#earlyAccessCampaigns');
  if (!earlyAccessCampaignsCache.length) {
    output.innerHTML = '<div class="empty-state">No early-access campaigns have been created.</div>';
    return;
  }
  const canSend = earlyAccessCan('earlyAccess:send');
  output.replaceChildren(...earlyAccessCampaignsCache.map(campaign => {
    const card = document.createElement('div');
    card.className = 'card';
    const deliveries = campaign.deliveries || {};
    card.innerHTML = `
      <div class="split-header"><div><strong>${escapeHtml(campaign.internalName)}</strong><p class="muted">${escapeHtml(campaign.type)} · ${escapeHtml(campaign.targetPlatform)} · ${Number(campaign.recipientCount || 0).toLocaleString()} recipients</p></div><span class="chip">${escapeHtml(campaign.status)}</span></div>
      <h3>${escapeHtml(campaign.subject)}</h3><p>${escapeHtml(campaign.heading)}</p>
      <div class="statline"><span class="chip">Queued ${Number(deliveries.queued || 0)}</span><span class="chip">Sending ${Number(deliveries.sending || 0)}</span><span class="chip">Sent ${Number(deliveries.sent || 0)}</span><span class="chip">Failed ${Number(deliveries.failed || 0)}</span><span class="chip">Skipped ${Number(deliveries.skipped || 0)}</span></div>
      <div class="actions-inline campaign-actions">
        <button data-campaign-action="preview" class="ghost">Preview Audience</button>
        ${canSend && campaign.status === 'draft' ? '<button data-campaign-action="edit" class="ghost">Edit Draft</button><button data-campaign-action="test" class="ghost">Test Send</button><button data-campaign-action="schedule">Schedule Wave</button>' : ''}
        ${canSend && ['scheduled','sending'].includes(campaign.status) ? '<button data-campaign-action="cancel" class="danger">Cancel</button>' : ''}
        ${canSend && Number(deliveries.failed || 0) ? '<button data-campaign-action="retry" class="ghost">Retry Failed</button>' : ''}
      </div>`;
    card.querySelectorAll('[data-campaign-action]').forEach(button => button.addEventListener('click', () => runEarlyAccessCampaignAction(campaign, button.dataset.campaignAction)));
    return card;
  }));
}

async function runEarlyAccessCampaignAction(campaign, action) {
  try {
    if (action === 'edit') {
      const form = document.querySelector('#earlyAccessCampaignForm');
      earlyAccessEditingCampaignId = campaign.campaignId;
      const set = (name, value) => { form.elements[name].value = value ?? ''; };
      set('internalName', campaign.internalName);
      set('type', campaign.type);
      set('targetPlatform', campaign.targetPlatform);
      set('waveSize', campaign.waveSize);
      set('startAt', campaign.startAt ? new Date(campaign.startAt).toISOString().slice(0, 16) : '');
      set('scheduledAt', campaign.scheduledAt ? new Date(campaign.scheduledAt).toISOString().slice(0, 16) : '');
      set('accessUrl', campaign.accessUrl);
      set('subject', campaign.subject);
      set('preheader', campaign.preheader);
      set('heading', campaign.heading);
      set('body', campaign.body);
      set('focusBullets', (campaign.focusBullets || []).join('\n'));
      set('feedbackInstructions', campaign.feedbackInstructions);
      set('ctaLabel', campaign.ctaLabel);
      set('reason', '');
      form.querySelector('button[type="submit"]').textContent = 'Save Draft Campaign';
      form.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (action === 'preview') {
      const result = await api(`/early-access/campaigns/${encodeURIComponent(campaign.campaignId)}/preview`);
      alert(`${result.recipientCount.toLocaleString()} confirmed signup(s) currently match this wave.\n\n${(result.sample || []).map(item => `${item.firstName || 'Unnamed'} — ${item.email}`).join('\n') || 'No sample recipients.'}`);
      return;
    }
    const reason = prompt('Reason for the audit log');
    if (!reason) return;
    if (action === 'test') {
      await api(`/early-access/campaigns/${encodeURIComponent(campaign.campaignId)}/test-send`, { method: 'POST', body: JSON.stringify({ reason }) });
      status('Test campaign email sent to your admin address.', 'ok');
    }
    if (action === 'schedule') {
      const defaultTime = campaign.scheduledAt ? new Date(campaign.scheduledAt).toISOString() : new Date().toISOString();
      const scheduledAt = prompt('Send at this ISO date/time', defaultTime);
      if (!scheduledAt || Number.isNaN(new Date(scheduledAt).getTime())) throw new Error('Enter a valid schedule time.');
      if (!confirm(`Queue up to ${campaign.waveSize} ${campaign.targetPlatform} recipient(s) for this ${campaign.type} wave?`)) return;
      await api(`/early-access/campaigns/${encodeURIComponent(campaign.campaignId)}/schedule`, { method: 'POST', body: JSON.stringify({ reason, scheduledAt }) });
      status('Early-access wave scheduled.', 'ok');
    }
    if (action === 'cancel') {
      if (!confirm('Cancel all unsent deliveries in this campaign?')) return;
      await api(`/early-access/campaigns/${encodeURIComponent(campaign.campaignId)}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) });
      status('Campaign cancelled and unsent invite codes disabled.', 'ok');
    }
    if (action === 'retry') {
      await api(`/early-access/campaigns/${encodeURIComponent(campaign.campaignId)}/retry-failed`, { method: 'POST', body: JSON.stringify({ reason }) });
      status('Failed deliveries returned to the durable queue.', 'ok');
    }
    await Promise.all([loadEarlyAccessCampaigns(), loadEarlyAccessSummaryOnly(), loadEarlyAccessSignups()]);
  } catch (error) {
    status(error.message, 'error');
  }
}

async function loadTickets() {
  const { tickets, staffAlertsEnabled } = await api('/support/tickets');
  document.querySelector('#supportAlertStatus').textContent = staffAlertsEnabled
    ? 'Staff email alerts contain only a case reference and a link to this console.'
    : 'Staff email alerts are off. Check this inbox for new requests and replies.';
  const output = document.querySelector('#tickets');
  output.replaceChildren(...tickets.map(ticket => {
    const card = document.createElement('div');
    card.className = 'card support-ticket';
    const source = ticket.source === 'potterwell'
      ? 'Potterwell.com'
      : ticket.source === 'ninebelow'
        ? 'NineBelow.Potterwell.com'
        : 'In-app';
    const thread = (ticket.notes || []).map(note => `
      <article class="support-message ${note.public ? 'public' : 'internal'}">
        <div class="split-header">
          <strong>${escapeHtml(note.authorType === 'requester' ? (note.requesterName || ticket.contactName || 'Requester') : (note.adminName || 'Staff'))}</strong>
          <span class="muted">${note.public ? 'Public' : 'Internal'} - ${new Date(note.createdAt).toLocaleString()}</span>
        </div>
        <p>${escapeHtml(note.text)}</p>
      </article>
    `).join('');
    card.innerHTML = `
      <div class="split-header">
        <div>
          <p class="eyebrow">${escapeHtml(ticket.publicReference || 'PLAYER CASE')}</p>
          <h3>${escapeHtml(ticket.subject)}</h3>
        </div>
        <span class="support-source">${escapeHtml(source)}</span>
      </div>
      <p class="muted">${escapeHtml(ticket.contactName || ticket.displayName || 'Unknown requester')} ${ticket.contactEmail ? `&lt;${escapeHtml(ticket.contactEmail)}&gt;` : ''} - ${escapeHtml(ticket.category)} - ${new Date(ticket.updatedAt).toLocaleString()}</p>
      <article class="support-message public">
        <div class="split-header"><strong>Initial request</strong><span class="muted">${new Date(ticket.createdAt).toLocaleString()}</span></div>
        <p>${escapeHtml(ticket.message)}</p>
      </article>
      <div class="support-thread">${thread}</div>
      <div class="support-compose">
        <label>Status
          <select class="ticket-status">
            ${['open', 'in_review', 'waiting_on_player', 'resolved', 'closed'].map(status => `<option ${status === ticket.status ? 'selected' : ''}>${status}</option>`).join('')}
          </select>
        </label>
        <label>Reply or note
          <textarea class="ticket-note" maxlength="800" placeholder="${ticket.publicAccessEnabled ? 'Write a requester reply or an internal note' : 'Write an internal note'}"></textarea>
          ${ticket.publicAccessEnabled ? '<small>Public replies appear on the private case page. The requester gets an email notice without the reply text.</small>' : ''}
        </label>
        <div class="support-actions">
          <button class="ticket-update">Update Status</button>
          ${ticket.publicAccessEnabled ? '<button class="ticket-reply public-reply">Send Public Reply</button>' : ''}
          <button class="ticket-internal internal-note ghost">Add Internal Note</button>
        </div>
      </div>
    `;
    card.querySelector('.ticket-update').addEventListener('click', async () => {
      await api(`/support/tickets/${ticket.ticketId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: card.querySelector('.ticket-status').value }),
      });
      status('Ticket status updated.', 'ok');
      await loadTickets();
    });
    card.querySelector('.ticket-reply')?.addEventListener('click', async () => {
      const note = card.querySelector('.ticket-note').value.trim();
      if (!note) return status('Write a reply first.', 'error');
      await api(`/support/tickets/${ticket.ticketId}/notes`, {
        method: 'POST',
        body: JSON.stringify({ note, public: true }),
      });
      status('Public reply sent.', 'ok');
      await loadTickets();
    });
    card.querySelector('.ticket-internal').addEventListener('click', async () => {
      const note = card.querySelector('.ticket-note').value.trim();
      if (!note) return status('Write an internal note first.', 'error');
      await api(`/support/tickets/${ticket.ticketId}/notes`, {
        method: 'POST',
        body: JSON.stringify({ note, public: false }),
      });
      status('Internal note saved.', 'ok');
      await loadTickets();
    });
    return card;
  }));
}

async function loadMail() {
  const data = await api('/mail');
  mailHistory = data.history || [];
  mailCosmetics = data.cosmetics || [];
  renderMailComposer();
  renderMailHistory();
}

function renderMailComposer() {
  const select = document.querySelector('#mailComposer select[name="cosmeticId"]');
  if (!select) return;
  const current = select.value;
  select.innerHTML = `
    <option value="">No cosmetic</option>
    ${mailCosmetics.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)} - ${escapeHtml(item.type)}</option>`).join('')}
  `;
  select.value = mailCosmetics.some(item => item.id === current) ? current : '';
}

function mailAttachmentLabel(attachment) {
  if (attachment.type === 'coins') return `${Number(attachment.amount || 0).toLocaleString()} coins`;
  if (attachment.type === 'cosmetic') return `Cosmetic ${attachment.cosmeticId}`;
  return attachment.type || 'Reward';
}

function renderMailHistory() {
  const output = document.querySelector('#mailHistory');
  if (!output) return;
  if (!mailHistory.length) {
    output.innerHTML = '<div class="empty-state">No mail has been sent yet.</div>';
    return;
  }
  output.replaceChildren(...mailHistory.map(entry => {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="split-header">
        <div>
          <strong>${escapeHtml(entry.title)}</strong>
          <p class="muted">${escapeHtml(entry.createdByAdminName || 'system')} - ${new Date(entry.createdAt).toLocaleString()}</p>
        </div>
        <span class="chip">${Number(entry.recipientCount || 0).toLocaleString()} recipients</span>
      </div>
      <p>${escapeHtml(entry.body)}</p>
      <div class="statline">
        <span class="chip">Read ${Number(entry.readCount || 0).toLocaleString()}</span>
        <span class="chip">Claimed ${Number(entry.claimedCount || 0).toLocaleString()}</span>
        <span class="chip">Deleted ${Number(entry.deletedCount || 0).toLocaleString()}</span>
        ${(entry.attachments || []).map(item => `<span class="chip gold">${escapeHtml(mailAttachmentLabel(item))}</span>`).join('')}
        ${entry.expiresAt ? `<span class="chip">Expires ${new Date(entry.expiresAt).toLocaleDateString()}</span>` : ''}
      </div>
      <p class="muted">${(entry.recipients || []).map(item => escapeHtml(item.displayName || item.userId)).join(', ')}</p>
    `;
    return card;
  }));
}

function updateMailAudience(form) {
  const { targetMode, targets } = form.elements;
  const broadcast = targetMode.value === 'all';
  targets.required = !broadcast;
  targets.placeholder = broadcast ? 'Leave empty for everyone' :
    targetMode.value === 'selected' ? 'Separate players with commas' : 'Player ID or display name';
  form.querySelector('button[type=submit]').textContent = broadcast ? 'Review Broadcast to Everyone' : 'Review Mail';
}

function mailDraft(form) {
  const expiresAt = form.elements.expiresAt.value ? new Date(`${form.elements.expiresAt.value}T23:59:59`).toISOString() : null;
  return {
    targetType: form.elements.targetMode.value,
    targetUsers: form.elements.targets.value.trim(),
    title: form.elements.title.value,
    message: form.elements.message.value,
    coins: Number(form.elements.coins.value || 0),
    cosmeticId: form.elements.cosmeticId.value || null,
    expiresAt,
    reason: form.elements.reason.value,
  };
}

async function sendSystemMail(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type=submit]');
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const payload = mailDraft(form);
    const broadcast = payload.targetType === 'all';
    if (broadcast && payload.targetUsers) return alert('Clear the player list before selecting everyone.');
    if (!broadcast && !payload.targetUsers) return alert('Enter a player ID or display name.');
    const body = JSON.stringify(payload);
    const review = await api('/mail/preview', { method: 'POST', body });
    if (!review.reviewId || review.broadcast !== broadcast || !(review.count > 0) || body !== JSON.stringify(mailDraft(form))) {
      return status('Check the current draft and review again.', 'error');
    }
    const audience = broadcast ? 'ALL active players' : payload.targetUsers;
    const rewards = review.attachments.map(mailAttachmentLabel).join(', ') || 'None';
    const summary = [
      `Send to ${review.count.toLocaleString()} player(s)?`,
      `Rewards per player: ${rewards}`,
      `Total coins: ${(review.count * payload.coins).toLocaleString()}`,
      `Expires: ${review.expiresAt ? new Date(review.expiresAt).toLocaleString() : 'Never'}`,
      'This can trigger push notifications and cannot be recalled.',
      `Recipients: ${audience}`, '', review.title, review.body,
    ];
    if (!confirm(summary.join('\n'))) return;
    payload.reviewId = review.reviewId;
    if (broadcast) {
      if (!confirm(`Confirm broadcast to ALL ${review.count.toLocaleString()} active players, including any rewards?`)) return;
      payload.confirmBroadcast = true;
    }
    const data = await api('/mail', { method: 'POST', body: JSON.stringify(payload) });
    mailHistory = data.history || [];
    if (body === JSON.stringify(mailDraft(form))) form.reset();
    renderMailComposer();
    renderMailHistory();
    status(`Mail sent to ${data.count.toLocaleString()} player(s). Pushes queued: ${data.pushQueued || 0}.`, 'ok');
  } catch (error) {
    status(error.message, 'error');
  } finally {
    if (form.elements.targetMode.value === 'all') form.elements.targetMode.value = 'one';
    updateMailAudience(form);
    submit.disabled = false;
  }
}

async function loadEconomy() {
  const data = await api('/economy');
  economyWagerTables = [...(data.config?.wagerTables || data.economy?.catalog?.wagerTables || [])]
    .sort((a, b) => Number(a.buyIn || 0) - Number(b.buyIn || 0));
  economyClubConfig = normalizeClubConfigDraft(data.config?.clubConfig || data.economy?.catalog?.clubConfig || {});
  renderWagerTables();
  renderClubConfig();
  renderEconomyOutput(data.economy, data.config);
}

async function saveEconomyConfig(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const wagerTables = collectWagerTables();
  const clubConfig = collectClubConfig();
  const reason = form.reason.value.trim();
  if (!reason) {
    alert('Reason is required.');
    return;
  }
  const data = await api('/economy/config', {
    method: 'PATCH',
    body: JSON.stringify({ reason, config: { wagerTables, clubConfig } }),
  });
  form.reason.value = '';
  economyWagerTables = [...(data.config?.wagerTables || data.economy?.catalog?.wagerTables || [])]
    .sort((a, b) => Number(a.buyIn || 0) - Number(b.buyIn || 0));
  economyClubConfig = normalizeClubConfigDraft(data.config?.clubConfig || data.economy?.catalog?.clubConfig || {});
  renderWagerTables();
  renderClubConfig();
  renderEconomyOutput(data.economy, data.config);
  status('Economy settings saved.', 'ok');
}

function renderEconomyOutput(economy, config) {
  document.querySelector('#economyOutput').textContent = JSON.stringify({
    activeWagerBuyIns: (config?.wagerTables || economy?.catalog?.wagerTables || []).map(table => table.buyIn),
    clubConfig: config?.clubConfig || economy?.catalog?.clubConfig,
    economy,
  }, null, 2);
}

function renderWagerTables() {
  const output = document.querySelector('#wagerTableRows');
  output.replaceChildren(...economyWagerTables.map((table, index) => {
    const row = document.createElement('div');
    row.className = 'card wager-row';
    row.dataset.index = String(index);
    row.innerHTML = `
      <label>Buy-in
        <input data-field="buyIn" type="number" min="0" step="1" value="${Number(table.buyIn || 0)}" />
      </label>
      <label>Label
        <input data-field="label" value="${escapeHtml(table.label || '')}" placeholder="50,000" />
      </label>
      <label>Description
        <input data-field="description" value="${escapeHtml(table.description || '')}" placeholder="Buy in for coins." />
      </label>
      <button type="button" class="danger" data-remove-wager="${index}">Remove</button>
    `;
    row.querySelector('[data-remove-wager]').addEventListener('click', () => {
      economyWagerTables.splice(index, 1);
      renderWagerTables();
    });
    return row;
  }));
}

function collectWagerTables() {
  const rows = [...document.querySelectorAll('#wagerTableRows .wager-row')];
  const byBuyIn = new Map();
  for (const row of rows) {
    const buyIn = Math.max(0, Math.floor(Number(row.querySelector('[data-field="buyIn"]').value || 0)));
    const label = row.querySelector('[data-field="label"]').value.trim() || (buyIn ? buyIn.toLocaleString() : 'Free Play');
    const description = row.querySelector('[data-field="description"]').value.trim() || (buyIn ? `Buy in for ${buyIn.toLocaleString()} coins.` : 'No entry fee. Earn coins slowly through match rewards.');
    byBuyIn.set(buyIn, {
      id: buyIn ? `wager-${buyIn}` : 'free',
      label,
      buyIn,
      description,
      enabled: true,
      sortOrder: buyIn,
    });
  }
  if (!byBuyIn.has(0)) {
    byBuyIn.set(0, {
      id: 'free',
      label: 'Free Play',
      buyIn: 0,
      description: 'No entry fee. Earn coins slowly through match rewards.',
      enabled: true,
      sortOrder: 0,
    });
  }
  return [...byBuyIn.values()].sort((a, b) => a.buyIn - b.buyIn);
}

function addWagerTable() {
  const current = collectWagerTables();
  const highest = current.reduce((max, table) => Math.max(max, Number(table.buyIn || 0)), 0);
  const nextBuyIn = highest > 0 ? highest * 2 : 50;
  economyWagerTables = [
    ...current,
    {
      id: `wager-${nextBuyIn}`,
      label: nextBuyIn.toLocaleString(),
      buyIn: nextBuyIn,
      description: `Buy in for ${nextBuyIn.toLocaleString()} coins.`,
      enabled: true,
      sortOrder: nextBuyIn,
    },
  ];
  renderWagerTables();
}

function normalizeClubConfigDraft(input = {}) {
  const tiers = Array.isArray(input.prestigeTiers) && input.prestigeTiers.length ? input.prestigeTiers : [
    { tier: 1, name: 'Founding Club', treasuryCost: 5000, memberCap: 15, minClubLevel: 1, minMembers: 1, minWeeklyMatches: 0, minSeasonMatches: 0, perks: ['Club tag', 'Club chat', '15 member seats'] },
    { tier: 2, name: 'Growing Club', treasuryCost: 10000, memberCap: 20, minClubLevel: 3, minMembers: 5, minWeeklyMatches: 10, minSeasonMatches: 0, perks: ['20 member seats'] },
  ];
  return {
    minJoinLevel: 1,
    minCreateLevel: Number(input.minCreateLevel || 10),
    createCost: Number(input.createCost || 5000),
    prestigeTiers: tiers.map((tier, index) => ({
      tier: Number(tier.tier || index + 1),
      name: tier.name || `Tier ${index + 1}`,
      treasuryCost: Number(tier.treasuryCost ?? tier.cost ?? 0),
      memberCap: Number(tier.memberCap || 15),
      minClubLevel: Number(tier.minClubLevel || 1),
      minMembers: Number(tier.minMembers || 1),
      minWeeklyMatches: Number(tier.minWeeklyMatches || 0),
      minSeasonMatches: Number(tier.minSeasonMatches || 0),
      perks: Array.isArray(tier.perks) ? tier.perks : [],
    })).sort((a, b) => a.tier - b.tier),
  };
}

function renderClubConfig() {
  const form = document.querySelector('#economyConfigEditor');
  const config = economyClubConfig || normalizeClubConfigDraft();
  form.clubMinJoinLevel.value = 'Open to every level';
  form.clubMinCreateLevel.value = config.minCreateLevel;
  form.clubCreateCost.value = config.createCost;
  const output = document.querySelector('#clubPrestigeRows');
  output.replaceChildren(...config.prestigeTiers.map((tier, index) => {
    const row = document.createElement('div');
    row.className = 'card club-prestige-row';
    row.dataset.index = String(index);
    row.innerHTML = `
      <div class="row three">
        <label>Tier <input data-field="tier" type="number" min="1" value="${Number(tier.tier || index + 1)}" /></label>
        <label>Name <input data-field="name" value="${escapeHtml(tier.name || '')}" /></label>
        <label>Treasury cost <input data-field="treasuryCost" type="number" min="0" value="${Number(tier.treasuryCost || 0)}" /></label>
      </div>
      <div class="row three">
        <label>Member cap <input data-field="memberCap" type="number" min="1" value="${Number(tier.memberCap || 15)}" /></label>
        <label>Club level req <input data-field="minClubLevel" type="number" min="1" value="${Number(tier.minClubLevel || 1)}" /></label>
        <label>Members req <input data-field="minMembers" type="number" min="1" value="${Number(tier.minMembers || 1)}" /></label>
      </div>
      <div class="row two">
        <label>Weekly matches req <input data-field="minWeeklyMatches" type="number" min="0" value="${Number(tier.minWeeklyMatches || 0)}" /></label>
        <label>Season matches req <input data-field="minSeasonMatches" type="number" min="0" value="${Number(tier.minSeasonMatches || 0)}" /></label>
      </div>
      <label>Perks <input data-field="perks" value="${escapeHtml((tier.perks || []).join(', '))}" placeholder="Comma-separated perks" /></label>
      ${Number(tier.tier || index + 1) === 1 ? '<p class="muted">Tier 1 is the created club baseline.</p>' : `<button type="button" class="danger" data-remove-club-tier="${index}">Remove Tier</button>`}
    `;
    const remove = row.querySelector('[data-remove-club-tier]');
    if (remove) remove.addEventListener('click', () => {
      economyClubConfig = collectClubConfig();
      economyClubConfig.prestigeTiers.splice(index, 1);
      renderClubConfig();
    });
    return row;
  }));
}

function collectClubConfig() {
  const form = document.querySelector('#economyConfigEditor');
  const rows = [...document.querySelectorAll('#clubPrestigeRows .club-prestige-row')];
  const byTier = new Map();
  for (const row of rows) {
    const tier = Math.max(1, Math.floor(Number(row.querySelector('[data-field="tier"]').value || 1)));
    const memberCap = Math.max(1, Math.floor(Number(row.querySelector('[data-field="memberCap"]').value || 15)));
    byTier.set(tier, {
      tier,
      name: row.querySelector('[data-field="name"]').value.trim() || `Tier ${tier}`,
      treasuryCost: Math.max(0, Math.floor(Number(row.querySelector('[data-field="treasuryCost"]').value || 0))),
      memberCap,
      minClubLevel: Math.max(1, Math.floor(Number(row.querySelector('[data-field="minClubLevel"]').value || 1))),
      minMembers: Math.max(1, Math.min(memberCap, Math.floor(Number(row.querySelector('[data-field="minMembers"]').value || 1)))),
      minWeeklyMatches: Math.max(0, Math.floor(Number(row.querySelector('[data-field="minWeeklyMatches"]').value || 0))),
      minSeasonMatches: Math.max(0, Math.floor(Number(row.querySelector('[data-field="minSeasonMatches"]').value || 0))),
      perks: row.querySelector('[data-field="perks"]').value.split(',').map(item => item.trim()).filter(Boolean),
    });
  }
  if (!byTier.has(1)) {
    byTier.set(1, { tier: 1, name: 'Founding Club', treasuryCost: 5000, memberCap: 15, minClubLevel: 1, minMembers: 1, minWeeklyMatches: 0, minSeasonMatches: 0, perks: ['Club tag', 'Club chat', '15 member seats'] });
  }
  return {
    minJoinLevel: 1,
    minCreateLevel: Math.max(1, Math.floor(Number(form.clubMinCreateLevel.value || 10))),
    createCost: Math.max(0, Math.floor(Number(form.clubCreateCost.value || 5000))),
    prestigeTiers: [...byTier.values()].sort((a, b) => a.tier - b.tier),
  };
}

function addClubPrestigeTier() {
  economyClubConfig = collectClubConfig();
  const highest = economyClubConfig.prestigeTiers.reduce((max, tier) => Math.max(max, Number(tier.tier || 0)), 0);
  const previous = economyClubConfig.prestigeTiers.find(tier => tier.tier === highest) || economyClubConfig.prestigeTiers.at(-1) || {};
  economyClubConfig.prestigeTiers.push({
    tier: highest + 1,
    name: `Prestige ${highest + 1}`,
    treasuryCost: Math.max(10000, Number(previous.treasuryCost || 5000) * 2),
    memberCap: Number(previous.memberCap || 15) + 10,
    minClubLevel: Number(previous.minClubLevel || 1) + 3,
    minMembers: Math.max(1, Number(previous.minMembers || 1) + 5),
    minWeeklyMatches: 0,
    minSeasonMatches: Number(previous.minSeasonMatches || previous.minWeeklyMatches || 0) + 25,
    perks: [`${Number(previous.memberCap || 15) + 10} member seats`],
  });
  renderClubConfig();
}

async function loadNotifications() {
  const data = await api('/notifications');
  notificationConfig = data.config;
  renderNotifications(data.config, data.stats);
}

function renderNotifications(config, stats = {}) {
  const form = document.querySelector('#notificationConfigEditor');
  form.enabled.checked = config?.enabled !== false;
  form.customEnabled.checked = config?.custom?.enabled !== false;
  document.querySelector('#notificationStats').innerHTML = `
    <span class="chip">${Number(stats.registeredUsers || 0)} registered players</span>
    <span class="chip">${Number(stats.registeredTokens || 0)} device tokens</span>
  `;
  const rows = Object.entries(config?.types || {}).map(([type, item]) => {
    const row = document.createElement('div');
    row.className = 'card notification-row';
    row.dataset.type = type;
    row.innerHTML = `
      <label class="checkline"><input data-field="enabled" type="checkbox" ${item.enabled !== false ? 'checked' : ''} /> ${escapeHtml(NOTIFICATION_LABELS[type] || type)}</label>
      <label>Title
        <input data-field="title" value="${escapeHtml(item.title || '')}" />
      </label>
      <label>Message
        <textarea data-field="body" rows="2">${escapeHtml(item.body || '')}</textarea>
      </label>
      <p class="muted">Visible on lock screens. Do not include names, codes or private content. Only {reward} in Daily Bonus is supported. Other variables reset that field to its default.</p>
    `;
    return row;
  });
  document.querySelector('#notificationTemplateRows').replaceChildren(...rows);
}

function collectNotificationConfig() {
  const rows = [...document.querySelectorAll('#notificationTemplateRows .notification-row')];
  const types = {};
  for (const row of rows) {
    const type = row.dataset.type;
    types[type] = {
      enabled: row.querySelector('[data-field="enabled"]').checked,
      title: row.querySelector('[data-field="title"]').value.trim(),
      body: row.querySelector('[data-field="body"]').value.trim(),
    };
  }
  const form = document.querySelector('#notificationConfigEditor');
  return {
    enabled: form.enabled.checked,
    custom: { enabled: form.customEnabled.checked },
    types,
  };
}

async function saveNotificationConfig(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const reason = form.reason.value.trim();
  if (!reason) {
    alert('Reason is required.');
    return;
  }
  await api('/notifications', {
    method: 'PATCH',
    body: JSON.stringify({ reason, config: collectNotificationConfig() }),
  });
  form.reason.value = '';
  status('Notification settings saved.', 'ok');
  await loadNotifications();
}

async function sendCustomNotification(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = form.elements;
  const submit = form.querySelector('button[type=submit]');
  if (submit.disabled) return;
  const broadcast = fields.broadcast.checked;
  const payload = {
    target: broadcast ? '' : fields.target.value.trim(),
    title: fields.title.value.trim(),
    body: fields.body.value.trim(),
    campaignId: fields.campaignId.value.trim(),
    reason: fields.reason.value.trim(),
  };
  if (!broadcast && !payload.target) return alert('Enter a player ID or display name.');
  if (!payload.reason || !payload.title || !payload.body) return alert('Title, message and reason are required.');
  if (broadcast) {
    if (!confirm(`Send to ALL active players with registered devices? This cannot be recalled.\n\n${payload.title}\n${payload.body}`)) return;
    payload.confirmBroadcast = true;
  }
  submit.disabled = true;
  try {
    const result = await api('/notifications/send', { method: 'POST', body: JSON.stringify(payload) });
    form.reset();
    fields.target.disabled = false;
    submit.textContent = 'Send Push';
    status(result.queued ? `Push queued for ${result.queued} of ${result.targetedUsers} players. Delivery is not confirmed.` : 'No push queued. Check notification settings and device registrations.', result.queued ? 'ok' : 'muted');
  } catch (error) {
    status(error.message, 'error');
  } finally {
    submit.disabled = false;
  }
}

const LIVE_OPS_STATE_LABELS = {
  live: 'Live',
  coming_soon: 'Coming Soon',
  maintenance: 'Maintenance',
  hidden: 'Hidden',
};

async function loadLiveOps() {
  try {
    const [data, session] = await Promise.all([
      api('/live-ops'),
      api('/auth/me'),
    ]);
    liveOpsData = data;
    liveOpsCanWrite = ['owner', 'admin'].includes(session.admin?.role);
    liveOpsTesterIds = new Set(data.testerUserIds || []);
    liveOpsTesterMatches = data.testers || [];
    if (!(data.registry || []).some(feature => feature.key === liveOpsSelectedFeature)) liveOpsSelectedFeature = 'global';
    renderLiveOps();
  } catch (error) {
    status(error.message, 'error');
  }
}

function liveOpsEntry(featureKey) {
  return liveOpsData?.entries?.[featureKey] || {
    featureKey,
    state: 'live',
    title: '',
    message: '',
    retryAt: null,
  };
}

function liveOpsFeature(featureKey) {
  return (liveOpsData?.registry || []).find(feature => feature.key === featureKey) || null;
}

function effectiveLiveOpsEntry(featureKey) {
  const own = liveOpsEntry(featureKey);
  if (featureKey !== 'global' && featureKey !== 'inbox') {
    const globalEntry = liveOpsEntry('global');
    if (globalEntry.state !== 'live') return { ...globalEntry, featureKey, inheritedFrom: 'global', configuredState: own.state };
  }
  const feature = liveOpsFeature(featureKey);
  if (feature?.parent && feature.parent !== 'global') {
    const parent = effectiveLiveOpsEntry(feature.parent);
    if (parent.state !== 'live') return { ...parent, featureKey, inheritedFrom: parent.inheritedFrom || feature.parent, configuredState: own.state };
  }
  return { ...own, configuredState: own.state, inheritedFrom: null };
}

function renderLiveOps() {
  if (!liveOpsData) return;
  document.querySelector('#liveOpsRevision').textContent = `Revision ${liveOpsData.revision || 0}`;
  document.querySelector('#liveOpsGlobalSwitch').checked = liveOpsEntry('global').state !== 'live';
  renderLiveOpsImpact();
  renderLiveOpsTree();
  populateLiveOpsEditor();
  renderLiveOpsTesterResults();
  renderLiveOpsSchedules();
  renderLiveOpsRevisions();
  populateReleasePolicyEditor();
  renderReleasePolicySchedules();
  renderReleasePolicyRevisions();
  populateAfkConfigEditor();
  populateForfeitConfigEditor();
  applyLiveOpsPermissions();
}

function selectedReleasePolicyKey() {
  const channel = document.querySelector('#releasePolicyChannel')?.value || 'playtest';
  const platform = document.querySelector('#releasePolicyPlatform')?.value || 'android';
  return `${channel}.${platform}`;
}

function selectedReleasePolicyEntry() {
  const policy = liveOpsData?.releasePolicy;
  const key = selectedReleasePolicyKey();
  return policy?.entries?.[key] || {
    key,
    platform: document.querySelector('#releasePolicyPlatform')?.value || 'android',
    channel: document.querySelector('#releasePolicyChannel')?.value || 'playtest',
    latestBuild: 0,
    latestVersion: '',
    minimumBuild: 0,
    storeUrl: '',
    storeReady: false,
    enforcement: 'after_match',
    recommendedTitle: 'Nine Below update available',
    recommendedMessage: 'A newer version of Nine Below is ready.',
    requiredTitle: 'Update required',
    requiredMessage: 'Update Nine Below before online play can continue.',
  };
}

function populateReleasePolicyEditor() {
  const form = document.querySelector('#releasePolicyEditor');
  const policy = liveOpsData?.releasePolicy;
  if (!form || !policy) return;
  const entry = selectedReleasePolicyEntry();
  form.elements.latestBuild.value = entry.latestBuild ?? 0;
  form.elements.latestVersion.value = entry.latestVersion || '';
  form.elements.minimumBuild.value = entry.minimumBuild ?? 0;
  form.elements.storeUrl.value = entry.storeUrl || '';
  form.elements.storeReady.checked = entry.storeReady === true;
  form.elements.enforcement.value = entry.enforcement || 'after_match';
  form.elements.recommendedTitle.value = entry.recommendedTitle || '';
  form.elements.recommendedMessage.value = entry.recommendedMessage || '';
  form.elements.requiredTitle.value = entry.requiredTitle || '';
  form.elements.requiredMessage.value = entry.requiredMessage || '';
  const schedule = (policy.schedules || []).find(item => item.key === selectedReleasePolicyKey());
  form.elements.activateAt.value = schedule ? localDateTimeInput(schedule.activateAt) : '';
  form.elements.reason.value = '';
  const revision = document.querySelector('#releasePolicyRevision');
  revision.textContent = `Revision ${Number(policy.revision || 0)}`;
  const statusChip = document.querySelector('#releasePolicyStatus');
  if (!entry.storeReady) {
    statusChip.textContent = 'Release not confirmed';
    statusChip.className = 'chip';
  } else if (entry.minimumBuild > 0) {
    statusChip.textContent = `Requires build ${entry.minimumBuild}+`;
    statusChip.className = 'chip gold';
  } else if (entry.latestBuild > 0) {
    statusChip.textContent = `Recommends build ${entry.latestBuild}`;
    statusChip.className = 'chip blue';
  } else {
    statusChip.textContent = 'No build configured';
    statusChip.className = 'chip';
  }
  renderReleasePolicyPreview();
  applyLiveOpsPermissions();
}

function releasePolicyEditorPayload() {
  const form = document.querySelector('#releasePolicyEditor');
  return {
    platform: form.elements.platform.value,
    channel: form.elements.channel.value,
    entry: {
      latestBuild: Number(form.elements.latestBuild.value || 0),
      latestVersion: form.elements.latestVersion.value.trim(),
      minimumBuild: Number(form.elements.minimumBuild.value || 0),
      storeUrl: form.elements.storeUrl.value.trim(),
      storeReady: form.elements.storeReady.checked,
      enforcement: form.elements.enforcement.value,
      recommendedTitle: form.elements.recommendedTitle.value.trim(),
      recommendedMessage: form.elements.recommendedMessage.value.trim(),
      requiredTitle: form.elements.requiredTitle.value.trim(),
      requiredMessage: form.elements.requiredMessage.value.trim(),
    },
    activateAt: form.elements.activateAt.value ? new Date(form.elements.activateAt.value).getTime() : null,
    reason: form.elements.reason.value.trim(),
  };
}

function validateReleasePolicyPayload(payload, { scheduled = false } = {}) {
  if (!payload.reason) return 'An administrative reason is required.';
  if (!Number.isInteger(payload.entry.latestBuild) || payload.entry.latestBuild < 0) return 'Latest build must be a whole number.';
  if (!Number.isInteger(payload.entry.minimumBuild) || payload.entry.minimumBuild < 0) return 'Minimum build must be a whole number.';
  if (payload.entry.minimumBuild > payload.entry.latestBuild) return 'Minimum build cannot be higher than the latest build.';
  if (payload.entry.minimumBuild > 0 && !payload.entry.storeReady) return 'Confirm that the release is ready before requiring a build.';
  if ((payload.entry.latestBuild > 0 || payload.entry.minimumBuild > 0) && !payload.entry.storeUrl) return 'A store listing or browser game URL is required.';
  if (scheduled && (!payload.activateAt || payload.activateAt <= Date.now())) return 'Choose a future activation time.';
  return null;
}

function renderReleasePolicyPreview() {
  const preview = document.querySelector('#releasePolicyPreview');
  if (!preview || !liveOpsData?.releasePolicy) return;
  const { entry } = releasePolicyEditorPayload();
  let state = 'inactive';
  let label = 'No player prompt';
  let title = 'Release not confirmed';
  let message = 'Players remain on their current build until you confirm the selected store release is ready.';
  if (entry.storeReady && entry.minimumBuild > 0) {
    state = 'required';
    label = `Builds below ${entry.minimumBuild} are blocked`;
    title = entry.requiredTitle || 'Update required';
    message = entry.requiredMessage || 'Install the latest version to continue online.';
  } else if (entry.storeReady && entry.latestBuild > 0) {
    state = 'recommended';
    label = `Build ${entry.latestBuild} is recommended`;
    title = entry.recommendedTitle || 'Update available';
    message = entry.recommendedMessage || 'A newer version is ready.';
  }
  preview.className = `release-policy-preview release-${state}`;
  preview.innerHTML = `
    <span>${escapeHtml(label)}</span>
    <strong>${escapeHtml(title)}</strong>
    <p>${escapeHtml(message)}</p>
    <small>${entry.enforcement === 'immediate' ? 'Emergency lock, including active matches' : 'Active matches may finish before the update is required'}</small>
  `;
}

function confirmReleasePolicyIncrease(payload) {
  const current = selectedReleasePolicyEntry();
  if (payload.entry.minimumBuild <= Number(current.minimumBuild || 0)) return true;
  const emergency = payload.entry.enforcement === 'immediate'
    ? '\n\nEmergency mode will also interrupt matches already in progress.'
    : '';
  return confirm(`Require build ${payload.entry.minimumBuild} or newer? Confirm that build ${payload.entry.latestBuild} is downloadable on the selected store track.${emergency}`);
}

async function publishReleasePolicy(event) {
  event.preventDefault();
  if (!liveOpsCanWrite) return;
  const payload = releasePolicyEditorPayload();
  const error = validateReleasePolicyPayload(payload);
  if (error) return alert(error);
  if (!confirmReleasePolicyIncrease(payload)) return;
  const result = await api('/live-ops/releases/publish', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  liveOpsData.releasePolicy = result.releasePolicy;
  status(`${payload.channel} ${payload.platform} release policy published.`, 'ok');
  renderLiveOps();
}

async function scheduleReleasePolicy() {
  if (!liveOpsCanWrite) return;
  const payload = releasePolicyEditorPayload();
  const error = validateReleasePolicyPayload(payload, { scheduled: true });
  if (error) return alert(error);
  if (!confirmReleasePolicyIncrease(payload)) return;
  const key = `${payload.channel}.${payload.platform}`;
  const existing = (liveOpsData.releasePolicy?.schedules || []).find(schedule => schedule.key === key);
  const replace = !!existing && confirm('This release channel already has a pending schedule. Replace it?');
  if (existing && !replace) return;
  const result = await api('/live-ops/releases/schedule', {
    method: 'POST',
    body: JSON.stringify({ ...payload, replace }),
  });
  liveOpsData.releasePolicy = result.releasePolicy;
  status(`${payload.channel} ${payload.platform} release policy scheduled.`, 'ok');
  renderLiveOps();
}

function renderReleasePolicySchedules() {
  const output = document.querySelector('#releasePolicySchedules');
  const schedules = [...(liveOpsData?.releasePolicy?.schedules || [])].sort((a, b) => a.activateAt - b.activateAt);
  document.querySelector('#releasePolicyScheduleCount').textContent = `${schedules.length} scheduled`;
  output.innerHTML = schedules.map(schedule => `
    <div class="release-policy-list-item">
      <div>
        <strong>${escapeHtml(schedule.key)}</strong>
        <p>Build ${Number(schedule.entry.latestBuild)}; minimum ${Number(schedule.entry.minimumBuild)}</p>
        <small>${escapeHtml(new Date(schedule.activateAt).toLocaleString())} - ${escapeHtml(schedule.reason)}</small>
      </div>
      <button type="button" class="ghost" data-cancel-release-policy="${escapeHtml(schedule.key)}" ${liveOpsCanWrite ? '' : 'disabled'}>Cancel</button>
    </div>
  `).join('') || '<p class="muted">No scheduled app release changes.</p>';
  output.querySelectorAll('[data-cancel-release-policy]').forEach(button => {
    button.addEventListener('click', () => cancelReleasePolicySchedule(button.dataset.cancelReleasePolicy));
  });
}

async function cancelReleasePolicySchedule(key) {
  if (!liveOpsCanWrite) return;
  const reason = prompt('Administrative reason for cancelling this release schedule:');
  if (!reason?.trim()) return;
  if (!confirm(`Cancel the pending ${key} release change?`)) return;
  const result = await api(`/live-ops/releases/schedules/${encodeURIComponent(key)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason.trim() }),
  });
  liveOpsData.releasePolicy = result.releasePolicy;
  status('Release schedule cancelled.', 'ok');
  renderLiveOps();
}

function renderReleasePolicyRevisions() {
  const output = document.querySelector('#releasePolicyRevisions');
  const revisions = [...(liveOpsData?.releasePolicy?.revisions || [])].sort((a, b) => b.revision - a.revision);
  output.innerHTML = revisions.map(revision => `
    <div class="release-policy-list-item">
      <span class="chip blue">r${Number(revision.revision)}</span>
      <div>
        <strong>${escapeHtml(revision.action)}${revision.key ? ` - ${escapeHtml(revision.key)}` : ''}</strong>
        <p>${escapeHtml(revision.reason)}</p>
        <small>${escapeHtml(revision.actor || 'system')} - ${escapeHtml(new Date(revision.createdAt).toLocaleString())}</small>
      </div>
      <button type="button" class="ghost" data-restore-release-policy="${escapeHtml(revision.revisionId)}" ${liveOpsCanWrite ? '' : 'disabled'}>Restore</button>
    </div>
  `).join('') || '<p class="muted">No app release changes yet.</p>';
  output.querySelectorAll('[data-restore-release-policy]').forEach(button => {
    button.addEventListener('click', () => restoreReleasePolicyRevision(button.dataset.restoreReleasePolicy));
  });
}

async function restoreReleasePolicyRevision(revisionId) {
  if (!liveOpsCanWrite) return;
  const reason = prompt('Administrative reason for restoring this app release policy:');
  if (!reason?.trim()) return;
  if (!confirm('Restore this complete release-policy snapshot? Pending app release schedules will be cleared.')) return;
  const result = await api(`/live-ops/releases/revisions/${encodeURIComponent(revisionId)}/restore`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason.trim() }),
  });
  liveOpsData.releasePolicy = result.releasePolicy;
  status('App release policy restored.', 'ok');
  renderLiveOps();
}

function populateAfkConfigEditor() {
  const form = document.querySelector('#afkConfigEditor');
  const config = liveOpsData?.afkConfig || {};
  form.elements.takeoverMisses.value = config.takeoverMisses ?? 2;
  form.elements.penaltyAutomatedWindows.value = config.penaltyAutomatedWindows ?? 4;
  form.elements.sourceCueMs.value = config.sourceCueMs ?? 1300;
  form.elements.commitMs.value = config.commitMs ?? 3200;
  form.elements.coinPenalty.value = config.coinPenalty ?? 100;
  form.elements.reason.value = '';
}

async function saveAfkConfig(event) {
  event.preventDefault();
  if (!liveOpsCanWrite) return;
  const form = event.currentTarget;
  const reason = form.elements.reason.value.trim();
  if (!reason) return status('An administrative reason is required.', 'error');
  const config = {
    takeoverMisses: Number(form.elements.takeoverMisses.value),
    penaltyAutomatedWindows: Number(form.elements.penaltyAutomatedWindows.value),
    sourceCueMs: Number(form.elements.sourceCueMs.value),
    commitMs: Number(form.elements.commitMs.value),
    coinPenalty: Number(form.elements.coinPenalty.value),
  };
  const result = await api('/live-ops/afk', {
    method: 'POST',
    body: JSON.stringify({ config, reason }),
  });
  liveOpsData.afkConfig = result.afkConfig;
  status('Online AFK autoplay settings saved.', 'ok');
  populateAfkConfigEditor();
}

function populateForfeitConfigEditor() {
  const form = document.querySelector('#forfeitConfigEditor');
  const config = liveOpsData?.forfeitConfig || {};
  form.elements.enabled.checked = config.enabled !== false;
  form.elements.rankedRollingWindowHours.value = config.rankedRollingWindowHours ?? 24;
  form.elements.rankedRollingLockMinutes.value = (config.rankedRollingLockMinutes || [15, 120, 1440]).join(', ');
  form.elements.rankedSeasonLockSteps.value = JSON.stringify(config.rankedSeasonLockSteps || [], null, 2);
  form.elements.reason.value = '';
}

async function saveForfeitConfig(event) {
  event.preventDefault();
  if (!liveOpsCanWrite) return;
  const form = event.currentTarget;
  const reason = form.elements.reason.value.trim();
  if (!reason) return status('An administrative reason is required.', 'error');
  let rankedSeasonLockSteps;
  try {
    rankedSeasonLockSteps = JSON.parse(form.elements.rankedSeasonLockSteps.value || '[]');
  } catch {
    return status('Season escalation steps must be valid JSON.', 'error');
  }
  const rankedRollingLockMinutes = form.elements.rankedRollingLockMinutes.value
    .split(',')
    .map(value => Number(value.trim()))
    .filter(Number.isFinite);
  if (!rankedRollingLockMinutes.length) return status('Enter at least one rolling lock duration.', 'error');
  const result = await api('/live-ops/forfeit', {
    method: 'POST',
    body: JSON.stringify({
      config: {
        enabled: form.elements.enabled.checked,
        rankedRollingWindowHours: Number(form.elements.rankedRollingWindowHours.value),
        rankedRollingLockMinutes,
        rankedSeasonLockSteps,
      },
      reason,
    }),
  });
  liveOpsData.forfeitConfig = result.forfeitConfig;
  status('Ranked forfeit settings saved.', 'ok');
  populateForfeitConfigEditor();
}

function renderLiveOpsImpact() {
  const impact = liveOpsData?.impact || {};
  document.querySelector('#liveOpsImpact').innerHTML = [
    ['Queued players', impact.queuedPlayers || 0],
    ['Waiting rooms', impact.waitingRooms || 0],
    ['Waiting players', impact.waitingPlayers || 0],
    ['Protected active matches', impact.activeMatchesProtected || 0],
    ['Protected active players', impact.activePlayersProtected || 0],
  ].map(([label, value]) => `
    <div class="live-ops-metric"><strong>${Number(value).toLocaleString()}</strong><span>${escapeHtml(label)}</span></div>
  `).join('');
}

function renderLiveOpsTree() {
  const output = document.querySelector('#liveOpsFeatureTree');
  if (!output || !liveOpsData) return;
  const query = document.querySelector('#liveOpsFeatureSearch')?.value.trim().toLowerCase() || '';
  const visible = (liveOpsData.registry || []).filter(feature => !query
    || feature.label.toLowerCase().includes(query)
    || feature.key.toLowerCase().includes(query)
    || feature.group.toLowerCase().includes(query));
  const groups = [...new Set(visible.map(feature => feature.group))];
  output.innerHTML = groups.map(group => {
    const items = visible.filter(feature => feature.group === group);
    return `
      <details class="live-ops-group" open>
        <summary>${escapeHtml(group)} <span>${items.length}</span></summary>
        <div class="live-ops-group-items">
          ${items.map(feature => {
            const configured = liveOpsEntry(feature.key);
            const effective = effectiveLiveOpsEntry(feature.key);
            const inherited = effective.inheritedFrom
              ? `<span class="live-ops-inherited">via ${escapeHtml(liveOpsFeature(effective.inheritedFrom)?.label || effective.inheritedFrom)}</span>`
              : '';
            return `
              <button type="button" class="live-ops-feature ${feature.key === liveOpsSelectedFeature ? 'selected' : ''}" data-live-ops-feature="${escapeHtml(feature.key)}" style="--feature-depth:${feature.parent && feature.parent !== 'global' ? 1 : 0}">
                <span><strong>${escapeHtml(feature.label)}</strong><small>${escapeHtml(feature.impact)}</small></span>
                <span class="live-ops-state state-${escapeHtml(effective.state)}">${escapeHtml(LIVE_OPS_STATE_LABELS[effective.state] || effective.state)}${inherited}</span>
                ${configured.state !== effective.state ? `<small class="configured-note">Configured ${escapeHtml(LIVE_OPS_STATE_LABELS[configured.state] || configured.state)}</small>` : ''}
              </button>
            `;
          }).join('')}
        </div>
      </details>
    `;
  }).join('') || '<p class="muted">No matching features.</p>';
  output.querySelectorAll('[data-live-ops-feature]').forEach(button => {
    button.addEventListener('click', () => {
      liveOpsSelectedFeature = button.dataset.liveOpsFeature;
      renderLiveOpsTree();
      populateLiveOpsEditor();
    });
  });
}

function populateLiveOpsEditor() {
  const form = document.querySelector('#liveOpsEditor');
  const feature = liveOpsFeature(liveOpsSelectedFeature);
  const entry = liveOpsEntry(liveOpsSelectedFeature);
  if (!form || !feature) return;
  document.querySelector('#liveOpsSelectedGroup').textContent = feature.group;
  document.querySelector('#liveOpsSelectedLabel').textContent = feature.label;
  document.querySelector('#liveOpsSelectedKey').textContent = feature.key;
  form.state.value = entry.state;
  form.title.value = entry.title || '';
  form.message.value = entry.message || '';
  form.restoreAt.value = entry.retryAt && entry.retryAt > Date.now() ? localDateTimeInput(entry.retryAt) : '';
  const pending = (liveOpsData.schedules || []).find(schedule => schedule.featureKey === feature.key && !schedule.activatedAt);
  form.activateAt.value = pending ? localDateTimeInput(pending.activateAt) : '';
  renderLiveOpsPreview();
}

function localDateTimeInput(value) {
  const date = new Date(value);
  const local = new Date(date.getTime() - (date.getTimezoneOffset() * 60000));
  return local.toISOString().slice(0, 16);
}

function liveOpsEditorPayload() {
  const form = document.querySelector('#liveOpsEditor');
  return {
    featureKey: liveOpsSelectedFeature,
    entry: {
      state: form.state.value,
      title: form.title.value.trim(),
      message: form.message.value.trim(),
    },
    restoreAt: form.restoreAt.value ? new Date(form.restoreAt.value).getTime() : null,
    activateAt: form.activateAt.value ? new Date(form.activateAt.value).getTime() : null,
    reason: form.reason.value.trim(),
  };
}

function renderLiveOpsPreview() {
  const preview = document.querySelector('#liveOpsPreview');
  if (!preview || !liveOpsData) return;
  const payload = liveOpsEditorPayload();
  const feature = liveOpsFeature(payload.featureKey);
  const state = payload.entry.state;
  const fallbackTitle = state === 'coming_soon' ? 'Coming Soon' : state === 'maintenance' ? 'Temporarily Unavailable' : state === 'hidden' ? 'Hidden from Players' : 'Available Now';
  const fallbackMessage = state === 'live'
    ? `${feature?.label || 'This feature'} is available to everyone.`
    : 'This feature is not available right now. Please check back soon.';
  preview.className = `live-ops-preview state-${state}`;
  preview.innerHTML = `
    <div class="live-ops-preview-label">Player Preview</div>
    <strong>${escapeHtml(payload.entry.title || fallbackTitle)}</strong>
    <p>${escapeHtml(payload.entry.message || fallbackMessage)}</p>
    ${payload.restoreAt ? `<small>Expected back ${escapeHtml(new Date(payload.restoreAt).toLocaleString())}</small>` : ''}
  `;
}

function stageGlobalMaintenance(event) {
  liveOpsSelectedFeature = 'global';
  renderLiveOpsTree();
  populateLiveOpsEditor();
  const form = document.querySelector('#liveOpsEditor');
  form.state.value = event.currentTarget.checked ? 'maintenance' : 'live';
  if (event.currentTarget.checked && !form.title.value) form.title.value = 'Scheduled Maintenance';
  renderLiveOpsPreview();
  form.reason.focus();
}

async function publishLiveOps(event) {
  event.preventDefault();
  if (!liveOpsCanWrite) return;
  const payload = liveOpsEditorPayload();
  if (!payload.reason) return alert('An administrative reason is required.');
  if (payload.restoreAt && payload.restoreAt <= Date.now()) return alert('The restoration time must be in the future.');
  await api('/live-ops/publish', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  status(`${liveOpsFeature(payload.featureKey)?.label || payload.featureKey} published.`, 'ok');
  await loadLiveOps();
}

async function scheduleLiveOps() {
  if (!liveOpsCanWrite) return;
  const payload = liveOpsEditorPayload();
  if (!payload.reason) return alert('An administrative reason is required.');
  if (!payload.activateAt || payload.activateAt <= Date.now()) return alert('Choose a future activation time.');
  if (payload.restoreAt && payload.restoreAt <= payload.activateAt) return alert('Restoration must occur after activation.');
  const existing = (liveOpsData.schedules || []).find(schedule => schedule.featureKey === payload.featureKey);
  const replace = !!existing && confirm('This feature already has a pending schedule. Replace it?');
  if (existing && !replace) return;
  await api('/live-ops/schedule', {
    method: 'POST',
    body: JSON.stringify({ ...payload, replace }),
  });
  status(`${liveOpsFeature(payload.featureKey)?.label || payload.featureKey} scheduled.`, 'ok');
  await loadLiveOps();
}

async function searchLiveOpsTesters() {
  const query = document.querySelector('#liveOpsTesterSearch').value.trim();
  try {
    const data = await api(`/live-ops/testers?q=${encodeURIComponent(query)}`);
    liveOpsTesterMatches = data.users || [];
    renderLiveOpsTesterResults();
  } catch (error) {
    status(error.message, 'error');
  }
}

function renderLiveOpsTesterResults() {
  const output = document.querySelector('#liveOpsTesterResults');
  if (!output) return;
  document.querySelector('#liveOpsTesterCount').textContent = `${liveOpsTesterIds.size} tester${liveOpsTesterIds.size === 1 ? '' : 's'}`;
  const selectedRecords = (liveOpsData?.testers || []).filter(user => liveOpsTesterIds.has(user.userId));
  const records = [...selectedRecords, ...liveOpsTesterMatches]
    .filter((user, index, list) => list.findIndex(item => item.userId === user.userId) === index);
  output.innerHTML = records.map(user => `
    <label class="live-ops-tester ${liveOpsTesterIds.has(user.userId) ? 'selected' : ''}">
      <input type="checkbox" data-live-ops-tester="${escapeHtml(user.userId)}" ${liveOpsTesterIds.has(user.userId) ? 'checked' : ''} ${liveOpsCanWrite ? '' : 'disabled'} />
      <span><strong>${escapeHtml(user.displayName)}</strong><small>${escapeHtml(user.playerTag || user.userId)} - Level ${Number(user.level || 1)}</small></span>
    </label>
  `).join('') || '<p class="muted">Search for players to grant preview access.</p>';
  output.querySelectorAll('[data-live-ops-tester]').forEach(input => {
    input.addEventListener('change', () => {
      if (input.checked) liveOpsTesterIds.add(input.dataset.liveOpsTester);
      else liveOpsTesterIds.delete(input.dataset.liveOpsTester);
      renderLiveOpsTesterResults();
    });
  });
}

async function saveLiveOpsTesters() {
  if (!liveOpsCanWrite) return;
  const reasonInput = document.querySelector('#liveOpsTesterReason');
  const reason = reasonInput.value.trim();
  if (!reason) return alert('An administrative reason is required.');
  await api('/live-ops/testers', {
    method: 'POST',
    body: JSON.stringify({ testerUserIds: [...liveOpsTesterIds], reason }),
  });
  reasonInput.value = '';
  status('Tester preview access updated.', 'ok');
  await loadLiveOps();
}

function renderLiveOpsSchedules() {
  const output = document.querySelector('#liveOpsSchedules');
  const schedules = [...(liveOpsData?.schedules || [])].sort((a, b) => a.activateAt - b.activateAt);
  document.querySelector('#liveOpsScheduleCount').textContent = `${schedules.length} scheduled`;
  output.innerHTML = schedules.map(schedule => {
    const feature = liveOpsFeature(schedule.featureKey);
    const active = !!schedule.activatedAt;
    return `
      <div class="live-ops-schedule">
        <div>
          <strong>${escapeHtml(feature?.label || schedule.featureKey)}</strong>
          <p>${escapeHtml(LIVE_OPS_STATE_LABELS[schedule.entry.state] || schedule.entry.state)} ${active ? 'active' : `starts ${new Date(schedule.activateAt).toLocaleString()}`}</p>
          <small>${schedule.restoreAt ? `Restores ${escapeHtml(new Date(schedule.restoreAt).toLocaleString())}` : 'No automatic restoration'} - ${escapeHtml(schedule.reason)}</small>
        </div>
        <button type="button" class="ghost" data-cancel-live-ops="${escapeHtml(schedule.featureKey)}" ${liveOpsCanWrite ? '' : 'disabled'}>Cancel</button>
      </div>
    `;
  }).join('') || '<p class="muted">No scheduled changes.</p>';
  output.querySelectorAll('[data-cancel-live-ops]').forEach(button => {
    button.addEventListener('click', () => cancelLiveOpsSchedule(button.dataset.cancelLiveOps));
  });
}

async function cancelLiveOpsSchedule(featureKey) {
  if (!liveOpsCanWrite) return;
  const reason = prompt('Administrative reason for cancelling this schedule:');
  if (!reason?.trim()) return;
  if (!confirm('Cancel this schedule? An active timed window will be restored immediately.')) return;
  await api(`/live-ops/schedules/${encodeURIComponent(featureKey)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason.trim() }),
  });
  status('Scheduled change cancelled.', 'ok');
  await loadLiveOps();
}

function renderLiveOpsRevisions() {
  const output = document.querySelector('#liveOpsRevisions');
  const revisions = [...(liveOpsData?.revisions || [])].sort((a, b) => b.revision - a.revision);
  output.innerHTML = revisions.map(revision => `
    <div class="live-ops-revision">
      <span class="chip blue">r${Number(revision.revision)}</span>
      <div>
        <strong>${escapeHtml(revision.action)}${revision.featureKey ? ` - ${escapeHtml(liveOpsFeature(revision.featureKey)?.label || revision.featureKey)}` : ''}</strong>
        <p>${escapeHtml(revision.reason)}</p>
        <small>${escapeHtml(revision.actor || 'system')} - ${escapeHtml(new Date(revision.createdAt).toLocaleString())}</small>
      </div>
      <button type="button" class="ghost" data-restore-live-ops="${escapeHtml(revision.revisionId)}" ${liveOpsCanWrite ? '' : 'disabled'}>Restore</button>
    </div>
  `).join('') || '<p class="muted">No Live Ops revisions yet.</p>';
  output.querySelectorAll('[data-restore-live-ops]').forEach(button => {
    button.addEventListener('click', () => restoreLiveOpsRevision(button.dataset.restoreLiveOps));
  });
}

async function restoreLiveOpsRevision(revisionId) {
  if (!liveOpsCanWrite) return;
  const reason = prompt('Administrative reason for restoring this revision:');
  if (!reason?.trim()) return;
  if (!confirm('Restore this policy snapshot? Pending schedules will be cleared.')) return;
  await api(`/live-ops/revisions/${encodeURIComponent(revisionId)}/restore`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason.trim() }),
  });
  status('Live Ops revision restored.', 'ok');
  await loadLiveOps();
}

function applyLiveOpsPermissions() {
  const editor = document.querySelector('#liveOpsEditor');
  editor.querySelectorAll('input, select, textarea, button').forEach(control => {
    control.disabled = !liveOpsCanWrite;
  });
  document.querySelector('#liveOpsGlobalSwitch').disabled = !liveOpsCanWrite;
  document.querySelector('#saveLiveOpsTesters').disabled = !liveOpsCanWrite;
  document.querySelector('#liveOpsTesterReason').disabled = !liveOpsCanWrite;
  document.querySelector('#afkConfigEditor').querySelectorAll('input, button').forEach(control => {
    control.disabled = !liveOpsCanWrite;
  });
  document.querySelector('#forfeitConfigEditor').querySelectorAll('input, textarea, button').forEach(control => {
    control.disabled = !liveOpsCanWrite;
  });
  const releaseEditor = document.querySelector('#releasePolicyEditor');
  releaseEditor.querySelectorAll('input, textarea, button').forEach(control => {
    control.disabled = !liveOpsCanWrite;
  });
  releaseEditor.elements.enforcement.disabled = !liveOpsCanWrite;
  document.querySelector('#releasePolicyReadOnly').classList.toggle('hidden', liveOpsCanWrite);
  document.querySelector('#liveOpsReadOnly').classList.toggle('hidden', liveOpsCanWrite);
}

async function loadCompetitive() {
  const [overviewData, configData, queueData] = await Promise.all([
    api('/competitive/overview'),
    api('/competitive/config'),
    api('/competitive/queues'),
  ]);
  competitiveConfig = configData;
  renderCompetitiveOverview(overviewData.overview);
  renderCompetitiveConfig(configData);
  renderRankedQueues(queueData);
}

function renderCompetitiveOverview(overview) {
  const output = document.querySelector('#competitiveOverview');
  const seasonEnds = overview.season?.endsAt ? new Date(overview.season.endsAt).toLocaleString() : 'Unknown';
  const ladderCards = [2, 3, 4].map(playerCount => {
    const ladder = overview.ladders?.[String(playerCount)] || {};
    const confidence = ladder.confidence || {};
    const leagues = Object.entries(ladder.leagueDistribution || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([league, count]) => `${escapeHtml(league)} ${count}`)
      .join(' / ');
    return `
      <div class="card ladder-summary">
        <div class="split-header"><strong>${playerCount}P Ladder</strong><span class="chip">${Number(ladder.participants || 0)} active</span></div>
        <div class="metric-value">${Number(ladder.averageMmr || 0).toLocaleString()}</div>
        <p class="muted">Average private rating</p>
        <div class="statline">
          <span class="chip">${Number(confidence.placements || 0)} placement</span>
          <span class="chip blue">${Number(confidence.calibration || 0)} calibrating</span>
          <span class="chip gold">${Number(confidence.established || 0)} established</span>
        </div>
        <p class="muted ladder-distribution">${leagues || 'No ranked activity yet.'}</p>
      </div>
    `;
  }).join('');
  output.innerHTML = `
    <div class="card"><strong>${escapeHtml(overview.season?.name || 'Active Season')}</strong><p class="muted">${escapeHtml(overview.season?.id || '')}<br />Ends ${escapeHtml(seasonEnds)}</p></div>
    <div class="card"><strong>${overview.rankedPlayers}/${overview.totalPlayers}</strong><p class="muted">Ranked players</p></div>
    <div class="card"><strong>${overview.activeQueues}</strong><p class="muted">Queued players</p></div>
    <div class="card"><strong>${overview.activeRankedRooms}</strong><p class="muted">Active ranked rooms</p></div>
    ${ladderCards}
  `;
}

function renderCompetitiveConfig(data) {
  const form = document.querySelector('#competitiveConfigEditor');
  const draft = data.draft || data.live;
  const setValue = (name, value) => {
    if (form.elements[name]) form.elements[name].value = value ?? '';
  };
  setValue('placementMatchesRequired', draft.placementMatchesRequired);
  setValue('calibrationMatchesRequired', draft.confidence?.calibrationMatchesRequired);
  setValue('strengthAdjustmentCap', draft.strengthAdjustmentCap);
  setValue('returningPlacementMultiplier', draft.confidence?.returningPlacementMultiplier);
  setValue('calibrationGainMultiplier', draft.confidence?.calibrationGainMultiplier);
  setValue('calibrationLossMultiplier', draft.confidence?.calibrationLossMultiplier);
  setValue('firstPlacementStrengthCap', draft.confidence?.firstPlacementStrengthCap);
  [2, 3, 4].forEach(playerCount => {
    (draft.mmrDeltas?.[String(playerCount)] || []).forEach((value, index) => setValue(`delta${playerCount}_${index + 1}`, value));
  });
  setValue('firstRange', draft.matchmaking?.firstRange);
  setValue('secondRange', draft.matchmaking?.secondRange);
  setValue('maxRange', draft.matchmaking?.maxRange);
  setValue('expandStartSeconds', Math.round(Number(draft.matchmaking?.expandStartMs || 0) / 1000));
  setValue('expandEverySeconds', Math.round(Number(draft.matchmaking?.expandEveryMs || 0) / 1000));
  setValue('expandStep', draft.matchmaking?.expandStep);
  setValue('expandBase', draft.matchmaking?.expandBase);
  setValue('seasonLengthDays', draft.seasonLengthDays);
  setValue('rewardGraceDays', draft.rewardGraceDays);
  setValue('softResetMultiplier', draft.softReset?.multiplier);
  setValue('softResetAnchor', draft.softReset?.anchorMmr);
  setValue('softResetFloor', draft.softReset?.floor);
  form.elements.leagueBands.value = JSON.stringify(draft.leagueBands, null, 2);
  form.elements.rewards.value = JSON.stringify(draft.rewards, null, 2);
  const simulator = document.querySelector('#competitiveSimulator');
  simulator.elements.mmr.value = draft.baseMmr ?? 0;
  simulator.elements.opponentMmr.value = draft.baseMmr ?? 0;
  document.querySelector('#competitiveDraftBadge').textContent = `Draft ${escapeHtml(String(draft.versionId || '').slice(0, 18))}`;
  renderCompetitivePreflight(data.preflight);
  renderCompetitiveLeaguePreview(draft.leagueBands || []);
  const seasons = document.querySelector('#seasonOutput');
  seasons.replaceChildren(...(data.seasons || []).map(season => {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <strong>${escapeHtml(season.name)} <span class="chip">${escapeHtml(season.status)}</span></strong>
      <p class="muted">${escapeHtml(season.id)}<br />${new Date(season.startsAt).toLocaleString()} - ${new Date(season.endsAt).toLocaleString()}</p>
      <div class="actions-inline">
        <button data-season-activate="${escapeHtml(season.id)}">Activate</button>
        <button data-season-end="${escapeHtml(season.id)}" class="danger">End</button>
      </div>
    `;
    card.querySelector('[data-season-activate]').addEventListener('click', () => activateSeason(season.id));
    card.querySelector('[data-season-end]').addEventListener('click', () => endSeason(season.id));
    return card;
  }));
}

function renderCompetitivePreflight(preflight = {}) {
  const output = document.querySelector('#competitivePreflight');
  const errors = Array.isArray(preflight.errors) ? preflight.errors : [];
  const warnings = Array.isArray(preflight.warnings) ? preflight.warnings : [];
  const valid = preflight.valid !== false && !errors.length;
  output.className = `competitive-preflight ${valid ? 'ok' : 'error'}`;
  output.innerHTML = `
    <div>
      <strong>${valid ? 'Preflight passed' : 'Draft needs attention'}</strong>
      <p class="muted">${valid ? 'The draft is structurally safe to publish.' : `${errors.length} blocking issue${errors.length === 1 ? '' : 's'} must be corrected.`}</p>
    </div>
    <div class="preflight-messages">
      ${errors.map(message => `<span class="danger-chip">${escapeHtml(message)}</span>`).join('')}
      ${warnings.map(message => `<span class="chip gold">${escapeHtml(message)}</span>`).join('')}
      ${valid && !warnings.length ? '<span class="chip">No warnings</span>' : ''}
    </div>
  `;
  document.querySelector('#publishCompetitive').disabled = !valid;
}

function renderCompetitiveLeaguePreview(bands = []) {
  const output = document.querySelector('#competitiveLeaguePreview');
  output.replaceChildren(...bands.map((band, index) => {
    const row = document.createElement('div');
    row.className = 'league-preview-row';
    const upper = band.max === null || band.max === undefined ? 'open' : Number(band.max).toLocaleString();
    row.innerHTML = `
      <span class="league-order">${index + 1}</span>
      <div><strong>${escapeHtml(band.league)}</strong><p class="muted">${(band.divisions || []).map(escapeHtml).join(' / ') || 'Single division'}</p></div>
      <span class="mono-cell">${Number(band.min || 0).toLocaleString()} - ${upper}</span>
    `;
    return row;
  }));
}

function updateCompetitivePlacementOptions() {
  const form = document.querySelector('#competitiveSimulator');
  const count = Number(form.elements.playerCount.value) || 2;
  const previous = Number(form.elements.placement.value) || 1;
  form.elements.placement.replaceChildren(...Array.from({ length: count }, (_unused, index) => {
    const option = document.createElement('option');
    option.value = String(index + 1);
    option.textContent = `${index + 1}${index === 0 ? 'st' : index === 1 ? 'nd' : index === 2 ? 'rd' : 'th'}`;
    return option;
  }));
  form.elements.placement.value = String(Math.min(previous, count));
}

async function runCompetitiveSimulation(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const output = document.querySelector('#competitiveSimulationOutput');
  output.textContent = 'Running draft model...';
  try {
    const result = await api('/competitive/simulate', {
      method: 'POST',
      body: JSON.stringify({
        useDraft: true,
        playerCount: Number(form.elements.playerCount.value),
        placement: Number(form.elements.placement.value),
        stage: form.elements.stage.value,
        mmr: Number(form.elements.mmr.value),
        opponentMmr: Number(form.elements.opponentMmr.value),
      }),
    });
    const simulation = result.simulation;
    const direction = simulation.delta > 0 ? 'gain' : simulation.delta < 0 ? 'loss' : 'no change';
    output.className = `simulator-output ${simulation.delta >= 0 ? 'positive' : 'negative'}`;
    output.innerHTML = `
      <span class="simulation-delta">${simulation.delta > 0 ? '+' : ''}${simulation.delta}</span>
      <div><strong>${escapeHtml(direction)}</strong><p class="muted">${Number(simulation.ratingBefore).toLocaleString()} to ${Number(simulation.ratingAfter).toLocaleString()} in ${escapeHtml(simulation.stage)}</p></div>
    `;
  } catch (error) {
    output.className = 'simulator-output negative';
    output.textContent = error.message;
  }
}

function parseJsonField(form, name) {
  try {
    return JSON.parse(form.elements[name].value || 'null');
  } catch {
    throw new Error(`${name} must be valid JSON.`);
  }
}

async function saveCompetitiveDraft(event) {
  event.preventDefault();
  try {
    const form = event.currentTarget;
    const reason = prompt('Reason for audit log');
    if (!reason) return;
    const config = {
      placementMatchesRequired: Number(form.elements.placementMatchesRequired.value),
      strengthAdjustmentCap: Number(form.elements.strengthAdjustmentCap.value),
      seasonLengthDays: Number(form.elements.seasonLengthDays.value),
      rewardGraceDays: Number(form.elements.rewardGraceDays.value),
      confidence: {
        returningPlacementMultiplier: Number(form.elements.returningPlacementMultiplier.value),
        calibrationGainMultiplier: Number(form.elements.calibrationGainMultiplier.value),
        calibrationLossMultiplier: Number(form.elements.calibrationLossMultiplier.value),
        calibrationMatchesRequired: Number(form.elements.calibrationMatchesRequired.value),
        firstPlacementStrengthCap: Number(form.elements.firstPlacementStrengthCap.value),
      },
      softReset: {
        anchorMmr: Number(form.elements.softResetAnchor.value),
        multiplier: Number(form.elements.softResetMultiplier.value),
        floor: Number(form.elements.softResetFloor.value),
      },
      mmrDeltas: {
        2: [Number(form.elements.delta2_1.value), Number(form.elements.delta2_2.value)],
        3: [Number(form.elements.delta3_1.value), Number(form.elements.delta3_2.value), Number(form.elements.delta3_3.value)],
        4: [Number(form.elements.delta4_1.value), Number(form.elements.delta4_2.value), Number(form.elements.delta4_3.value), Number(form.elements.delta4_4.value)],
      },
      matchmaking: {
        firstRange: Number(form.elements.firstRange.value),
        secondRange: Number(form.elements.secondRange.value),
        expandStartMs: Number(form.elements.expandStartSeconds.value) * 1000,
        expandEveryMs: Number(form.elements.expandEverySeconds.value) * 1000,
        expandStep: Number(form.elements.expandStep.value),
        expandBase: Number(form.elements.expandBase.value),
        maxRange: Number(form.elements.maxRange.value),
      },
      leagueBands: parseJsonField(form, 'leagueBands'),
      rewards: parseJsonField(form, 'rewards'),
    };
    await api('/competitive/config/draft', { method: 'PATCH', body: JSON.stringify({ reason, config }) });
    status('Competitive draft saved.', 'ok');
    await loadCompetitive();
  } catch (error) {
    alert(error.message);
  }
}

async function publishCompetitive() {
  const reason = prompt('Publish reason for audit log');
  if (!reason) return;
  if (!confirm('Publish competitive rule changes live? This affects ranked immediately.')) return;
  await api('/competitive/config/publish', { method: 'POST', body: JSON.stringify({ reason }) });
  status('Competitive config published.', 'ok');
  await loadCompetitive();
}

async function rollbackCompetitive() {
  const reason = prompt('Rollback reason for audit log');
  if (!reason) return;
  const versionId = prompt('Version ID to rollback to, or leave blank for latest rollback snapshot') || null;
  await api('/competitive/config/rollback', { method: 'POST', body: JSON.stringify({ reason, versionId }) });
  status('Competitive config rolled back.', 'ok');
  await loadCompetitive();
}

async function createCompetitiveSeason() {
  const name = document.querySelector('#seasonName').value.trim() || 'New Ranked Season';
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  const startsAt = Date.now();
  const endsAt = startsAt + 90 * 24 * 60 * 60 * 1000;
  await api('/competitive/seasons', { method: 'POST', body: JSON.stringify({ reason, season: { name, startsAt, endsAt } }) });
  status('Season created.', 'ok');
  await loadCompetitive();
}

async function activateSeason(seasonId) {
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  const confirmText = prompt(`Type ACTIVATE ${seasonId} to confirm`);
  await api(`/competitive/seasons/${encodeURIComponent(seasonId)}/activate`, {
    method: 'POST',
    body: JSON.stringify({ reason, confirm: confirmText }),
  });
  status('Season activated.', 'ok');
  await loadCompetitive();
}

async function endSeason(seasonId) {
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  const confirmText = prompt(`Type END ${seasonId} to confirm`);
  await api(`/competitive/seasons/${encodeURIComponent(seasonId)}/end`, {
    method: 'POST',
    body: JSON.stringify({ reason, confirm: confirmText }),
  });
  status('Season ended and next season initialized.', 'ok');
  await loadCompetitive();
}

async function loadRankedQueues() {
  const data = await api('/competitive/queues');
  renderRankedQueues(data);
}

function renderRankedQueues(data) {
  const output = document.querySelector('#rankedQueuesOutput');
  const queueCards = (data.queues || []).map(entry => {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <strong>${escapeHtml(entry.displayName)} <span class="chip">MMR ${entry.mmr}</span></strong>
      <p class="muted">${escapeHtml(entry.userId)} - ${entry.maxPlayers} players - ${entry.rounds} rounds - ${Math.round(entry.waitMs / 1000)}s waiting - range +/-${entry.searchRange}</p>
      <button data-cancel-queue="${escapeHtml(entry.userId)}" class="danger">Cancel Queue</button>
    `;
    card.querySelector('button').addEventListener('click', () => cancelRankedQueue(entry.userId));
    return card;
  });
  const roomCards = (data.rooms || []).map(room => {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<strong>Room ${escapeHtml(room.code)}</strong><p class="muted">${escapeHtml(room.status)} - ${room.players.length}/${room.maxPlayers} players - ${room.rounds} rounds</p>`;
    return card;
  });
  output.replaceChildren(...queueCards, ...roomCards);
  if (!queueCards.length && !roomCards.length) output.innerHTML = '<p class="muted">No active ranked queues or rooms.</p>';
}

async function cancelRankedQueue(userId) {
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  await api(`/competitive/queues/${encodeURIComponent(userId)}?reason=${encodeURIComponent(reason)}`, { method: 'DELETE' });
  status('Queue entry cancelled.', 'ok');
  await loadRankedQueues();
}

async function adjustCompetitivePlayer(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const userId = form.elements.userId.value.trim();
  if (!userId) return alert('Enter a player user id or display name.');
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  const payload = {
    reason,
    playerCount: Number(form.elements.playerCount.value),
    clearHistory: form.elements.clearHistory.checked,
  };
  ['mmr', 'seasonBestMmr', 'careerBestMmr', 'placementsPlayed', 'calibrationMatchesPlayed', 'rankedGames', 'wins', 'losses'].forEach(key => {
    if (form.elements[key].value !== '') payload[key] = Number(form.elements[key].value);
  });
  const result = await api(`/users/${encodeURIComponent(userId)}/competitive/adjust`, { method: 'POST', body: JSON.stringify(payload) });
  status(`Competitive state updated for ${result.user.displayName}.`, 'ok');
  await loadCompetitive();
}

async function loadCatalog() {
  const data = await api('/catalog/cosmetics');
  catalogDraft = data.draft || data.cosmetics || [];
  catalogLive = data.live || [];
  catalogAssetRequirements = data.assetRequirements || {};
  renderCatalog();
}

function renderCatalog() {
  const typeFilter = document.querySelector('#catalogFilter')?.value || '';
  const stateFilter = document.querySelector('#catalogStateFilter')?.value || '';
  const search = String(document.querySelector('#catalogSearch')?.value || '').trim().toLowerCase();
  const liveIds = new Set(catalogLive.map(item => `${item.id}:${JSON.stringify(item)}`));
  const changedItems = catalogDraft.filter(item => !liveIds.has(`${item.id}:${JSON.stringify(item)}`));
  const draftCount = document.querySelector('#catalogDraftCount');
  if (draftCount) draftCount.textContent = changedItems.length
    ? `${changedItems.length} unpublished ${changedItems.length === 1 ? 'change' : 'changes'}`
    : 'No unpublished changes';
  const items = catalogDraft.filter(item => {
    if (search && !`${item.name} ${item.description} ${item.id} ${item.type}`.toLowerCase().includes(search)) return false;
    if (typeFilter && item.type !== typeFilter) return false;
    if (stateFilter === 'enabled' && !item.enabled) return false;
    if (stateFilter === 'disabled' && item.enabled) return false;
    if (stateFilter === 'sale' && !item.sale) return false;
    if (stateFilter === 'archived' && !item.archivedAt) return false;
    return true;
  });
  const output = document.querySelector('#catalogOutput');
  const cards = items.map(item => {
    const card = document.createElement('button');
    const changed = !liveIds.has(`${item.id}:${JSON.stringify(item)}`);
    card.type = 'button';
    card.className = `card ghost catalog-card ${item.enabled ? '' : 'dim'} ${item.archivedAt ? 'danger-border' : ''} ${selectedCatalogItem?.id === item.id ? 'selected' : ''}`;
    card.setAttribute('aria-pressed', selectedCatalogItem?.id === item.id ? 'true' : 'false');
    card.innerHTML = `
      <div class="catalog-preview" style="${previewStyle(item)}">${item.asset?.url ? `<img src="${escapeHtml(item.asset.url)}" alt="" />` : escapeHtml(item.visual?.mark || item.name.slice(0, 2).toUpperCase())}</div>
      <strong>${escapeHtml(item.name)}</strong>
      <p class="muted">${escapeHtml(COSMETIC_TYPE_LABELS[item.type] || item.type)} · ${escapeHtml(COSMETIC_SOURCE_LABELS[item.shopCategory] || item.shopCategory)}</p>
      <div class="statline">
        <span class="chip">${money(item.price)}</span>
        ${item.sale ? `<span class="chip gold">Sale ${money(item.salePrice)}</span>` : ''}
        <span class="chip">${item.enabled ? 'Available' : 'Hidden'}</span>
        ${changed ? '<span class="chip blue">Edited</span>' : ''}
      </div>
    `;
    card.addEventListener('click', () => editCatalogItem(item.id));
    return card;
  });
  if (cards.length) output.replaceChildren(...cards);
  else output.innerHTML = '<div class="card"><strong>No cosmetics found</strong><p class="muted">Try a different search or filter.</p></div>';
}

function previewStyle(item) {
  const visual = item.visual || {};
  return [
    `background:${escapeCss(visual.backgroundColor || '#132a40')}`,
    `border-color:${escapeCss(visual.borderColor || '#55a8ff')}`,
    `color:${escapeCss(visual.textColor || visual.accentColor || '#f6f8ff')}`,
  ].join(';');
}

function normalizeHexColor(value, fallback) {
  const candidate = String(value || '').trim();
  return /^#[0-9a-f]{6}$/i.test(candidate) ? candidate : fallback;
}

function catalogUnlockSummary(form) {
  const requirement = form.elements.unlockRequirement.value;
  if (requirement === 'level') return `Reach Level ${Number(form.elements.requiredLevel.value) || '?'}`;
  if (requirement === 'rank') return `Reach ${form.elements.requiredLeague.value.trim() || 'the selected rank'}`;
  if (requirement === 'club') return 'Earn through club progress';
  if (requirement === 'event') return 'Earn during its event';
  if (requirement === 'season') return 'Earn during its season';
  if (requirement === 'achievement') return 'Complete its achievement';
  return 'Available immediately';
}

function syncCatalogDesigner() {
  const form = document.querySelector('#catalogEditor');
  if (!form || form.classList.contains('hidden')) return;
  const type = form.elements.type.value;
  const name = form.elements.name.value.trim() || 'Untitled Cosmetic';
  const description = form.elements.description.value.trim() || 'Add a short player-facing description.';
  const background = normalizeHexColor(form.elements.backgroundColor.value, '#132a40');
  const border = normalizeHexColor(form.elements.borderColor.value, '#55a8ff');
  const accent = normalizeHexColor(form.elements.accentColor.value, '#ffd166');
  const rarity = form.elements.rarity.value || 'rare';
  const mark = form.elements.mark.value.trim() || name.slice(0, 2).toUpperCase();
  const preview = document.querySelector('#catalogLivePreview');
  const typeLabel = COSMETIC_TYPE_LABELS[type] || 'Cosmetic';
  const sourceLabel = COSMETIC_SOURCE_LABELS[form.elements.shopCategory.value] || 'Collection';
  const unlockSummary = catalogUnlockSummary(form);
  const sale = form.elements.sale.checked;
  const price = Number(sale ? form.elements.salePrice.value : form.elements.price.value) || 0;
  const rarityColors = { starter: '#aab4d5', common: '#b8c7d8', rare: '#55a8ff', epic: '#b79af7', legendary: '#ffd166' };

  document.querySelector('#catalogEditorType').textContent = typeLabel;
  document.querySelector('#catalogEditorTitle').textContent = name;
  const rarityNode = document.querySelector('#catalogPreviewRarity');
  rarityNode.textContent = rarity.charAt(0).toUpperCase() + rarity.slice(1);
  rarityNode.style.setProperty('--preview-border', rarityColors[rarity] || rarityColors.rare);

  if (preview) {
    preview.style.setProperty('--preview-bg', background);
    preview.style.setProperty('--preview-border', border);
    preview.style.setProperty('--preview-accent', accent);
    const assetUrl = catalogPreviewAssetUrl || selectedCatalogItem?.asset?.url || '';
    let artwork = '';
    if (assetUrl) {
      artwork = `<img class="preview-uploaded-art" src="${escapeHtml(assetUrl)}" alt="Preview of ${escapeHtml(name)}" />`;
    } else if (type === 'cardBack') {
      artwork = `<div class="preview-cardback" data-pattern="${escapeHtml(form.elements.pattern.value)}"><span>${escapeHtml(mark)}</span></div>`;
    } else if (type === 'tableTheme') {
      artwork = '<div class="preview-table"></div>';
    } else if (type === 'title') {
      artwork = `<div class="preview-title">${escapeHtml(name)}</div>`;
    } else {
      artwork = `<div class="preview-avatar">${type === 'avatarAccessory' ? '✦' : escapeHtml(mark.slice(0, 1))}</div>`;
    }
    preview.innerHTML = `<div class="preview-product">${artwork}<div><h4>${escapeHtml(name)}</h4><p>${escapeHtml(description)}</p></div></div>`;
  }

  const summary = document.querySelector('#catalogPlayerSummary');
  if (summary) summary.innerHTML = `
    <div class="player-summary-row"><span>Appears in</span><strong>${escapeHtml(sourceLabel)}</strong></div>
    <div class="player-summary-row"><span>Players unlock it by</span><strong>${escapeHtml(unlockSummary)}</strong></div>
    <div class="player-summary-row"><span>Player price</span><strong>${price ? money(price) : 'Reward / free'}</strong></div>
    <div class="player-summary-row"><span>Store visibility</span><strong>${form.elements.enabled.checked ? 'Available' : 'Hidden'}</strong></div>
  `;

  const requirement = form.elements.unlockRequirement.value;
  form.querySelectorAll('[data-requirement-field]').forEach(label => {
    label.classList.toggle('condition-hidden', label.dataset.requirementField !== requirement);
  });
  const guidance = document.querySelector('#unlockGuidance');
  if (guidance) guidance.textContent = requirement ? `Players must ${unlockSummary.charAt(0).toLowerCase()}${unlockSummary.slice(1)} before they can obtain this item.` : 'Players can obtain this item as soon as it is available.';
  form.querySelector('[data-sale-field]')?.classList.toggle('condition-hidden', !sale);
  document.querySelectorAll('.palette-card').forEach(button => {
    const active = button.dataset.background.toLowerCase() === background.toLowerCase()
      && button.dataset.border.toLowerCase() === border.toLowerCase()
      && button.dataset.accent.toLowerCase() === accent.toLowerCase();
    button.classList.toggle('active', active);
  });
}

function toggleCatalogAdvanced() {
  const form = document.querySelector('#catalogEditor');
  const button = document.querySelector('#catalogAdvancedToggle');
  const visible = !form.classList.contains('show-advanced');
  form.classList.toggle('show-advanced', visible);
  button.setAttribute('aria-pressed', visible ? 'true' : 'false');
  button.textContent = visible ? 'Hide Advanced' : 'Show Advanced';
}

function applyCatalogPalette(button) {
  const form = document.querySelector('#catalogEditor');
  if (!form || form.classList.contains('hidden')) return;
  form.elements.backgroundColor.value = button.dataset.background;
  form.elements.borderColor.value = button.dataset.border;
  form.elements.accentColor.value = button.dataset.accent;
  form.elements.pattern.value = button.dataset.palette;
  syncCatalogDesigner();
}

function editCatalogItem(id) {
  selectedCatalogItem = catalogDraft.find(item => item.id === id);
  if (!selectedCatalogItem) return;
  const form = document.querySelector('#catalogEditor');
  form.classList.remove('hidden');
  form.classList.remove('show-advanced');
  document.querySelector('#catalogAdvancedToggle').textContent = 'Show Advanced';
  document.querySelector('#catalogAdvancedToggle').setAttribute('aria-pressed', 'false');
  const item = selectedCatalogItem;
  for (const [key, value] of Object.entries({
    id: item.id,
    name: item.name,
    description: item.description,
    rarity: item.rarity || 'rare',
    type: item.type,
    shopCategory: item.shopCategory,
    price: item.price,
    salePrice: item.salePrice,
    unlockRequirement: item.unlockRequirement || '',
    requiredLevel: item.requiredLevel ?? '',
    requiredMmr: item.requiredMmr ?? '',
    requiredLeague: item.requiredLeague || '',
    seasonId: item.seasonId || '',
    backgroundColor: normalizeHexColor(item.visual?.backgroundColor, '#132a40'),
    borderColor: normalizeHexColor(item.visual?.borderColor, '#55a8ff'),
    accentColor: normalizeHexColor(item.visual?.accentColor, '#ffd166'),
    pattern: item.visual?.pattern || 'heritage',
    mark: item.visual?.mark || '',
    changeReason: '',
  })) {
    if (form.elements[key]) form.elements[key].value = value;
  }
  form.elements.enabled.checked = item.enabled !== false;
  form.elements.sale.checked = !!item.sale;
  form.elements.featured.checked = !!item.featured;
  form.querySelector('#catalogAsset').value = '';
  catalogPreviewAssetUrl = '';
  renderCatalogAssetHelp(item);
  syncCatalogDesigner();
  renderCatalog();
  form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function createCatalogItemDraft() {
  const id = `custom-cosmetic-${Date.now().toString(36)}`;
  const item = {
    id,
    name: 'Untitled Cosmetic',
    description: '',
    type: 'cardBack',
    shopCategory: 'coin',
    rarity: 'rare',
    price: 500,
    salePrice: 500,
    enabled: false,
    sale: false,
    featured: false,
    unlockRequirement: null,
    requiredLevel: null,
    requiredMmr: null,
    requiredLeague: null,
    seasonId: null,
    visual: { kind: 'preset', backgroundColor: '#132a40', borderColor: '#55a8ff', accentColor: '#ffd166', textColor: '#ffd166', mark: '9B', pattern: 'heritage' },
  };
  catalogDraft.unshift(item);
  renderCatalog();
  editCatalogItem(id);
  const nameInput = document.querySelector('#catalogEditor input[name="name"]');
  nameInput?.focus();
  nameInput?.select();
}

async function saveCatalogItem(event) {
  event.preventDefault();
  if (!selectedCatalogItem) return;
  const form = event.currentTarget;
  const reason = form.elements.changeReason.value.trim() || `Updated ${form.elements.name.value.trim() || selectedCatalogItem.name} in Design Studio.`;
  const item = {
    id: form.elements.id.value,
    name: form.elements.name.value,
    description: form.elements.description.value,
    rarity: form.elements.rarity.value,
    type: form.elements.type.value,
    shopCategory: form.elements.shopCategory.value,
    price: Number(form.elements.price.value || 0),
    salePrice: Number(form.elements.salePrice.value || 0),
    sale: form.elements.sale.checked,
    enabled: form.elements.enabled.checked,
    featured: form.elements.featured.checked,
    unlockRequirement: form.elements.unlockRequirement.value || null,
    requiredLevel: form.elements.requiredLevel.value ? Number(form.elements.requiredLevel.value) : null,
    requiredMmr: form.elements.requiredMmr.value ? Number(form.elements.requiredMmr.value) : null,
    requiredLeague: form.elements.requiredLeague.value || null,
    seasonId: form.elements.seasonId.value || null,
    visual: {
      ...(selectedCatalogItem.visual || {}),
      kind: 'preset',
      type: form.elements.type.value,
      backgroundColor: form.elements.backgroundColor.value,
      borderColor: form.elements.borderColor.value,
      accentColor: form.elements.accentColor.value,
      textColor: form.elements.accentColor.value,
      mark: form.elements.mark.value,
      pattern: form.elements.pattern.value,
    },
  };
  const result = await api(`/catalog/cosmetics/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: JSON.stringify({ item, reason }) });
  catalogDraft = result.draft;
  status('Draft saved.', 'ok');
  renderCatalog();
  editCatalogItem(item.id);
}

async function uploadCatalogAsset() {
  if (!selectedCatalogItem) return;
  const file = document.querySelector('#catalogAsset').files?.[0];
  if (!file) return alert('Choose an image file first.');
  const uploadType = document.querySelector('#catalogEditor select[name="type"]')?.value || selectedCatalogItem.type;
  const validation = await validateCatalogAssetFile(file, uploadType);
  if (validation.error) {
    setCatalogAssetError(validation.error);
    return;
  }
  const reason = `Uploaded artwork for ${selectedCatalogItem.name} in Design Studio.`;
  const data = await fileToBase64(file);
  await api(`/catalog/cosmetics/${encodeURIComponent(selectedCatalogItem.id)}/asset`, {
    method: 'POST',
    body: JSON.stringify({ reason, data, mimeType: file.type, originalName: file.name }),
  });
  status('Asset uploaded to draft item.', 'ok');
  await loadCatalog();
  editCatalogItem(selectedCatalogItem.id);
}

function assetSpecFor(type) {
  return catalogAssetRequirements[type] || null;
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

function renderCatalogAssetHelp(item = selectedCatalogItem) {
  const type = document.querySelector('#catalogEditor select[name="type"]')?.value || item?.type || '';
  const spec = assetSpecFor(type);
  const help = document.querySelector('#catalogAssetRequirement');
  const preview = document.querySelector('#catalogAssetPreview');
  setCatalogAssetError('');
  if (!help) return;
  if (!spec) {
    help.textContent = 'This cosmetic uses its built-in visual design and does not need an image upload.';
  } else {
    help.textContent = `${spec.width}x${spec.height} · ${(spec.mimeTypes || []).map(type => type.replace('image/', '').toUpperCase()).join(' or ')} · up to ${formatBytes(spec.maxBytes)}`;
  }
  if (preview) {
    if (item?.asset?.url) {
      preview.classList.remove('empty');
      preview.innerHTML = `<img src="${escapeHtml(item.asset.url)}" alt="" /><span>${escapeHtml(item.asset.width || spec?.width || '?')}x${escapeHtml(item.asset.height || spec?.height || '?')}</span>`;
    } else {
      preview.classList.add('empty');
      preview.textContent = 'No custom artwork selected.';
    }
  }
}

function setCatalogAssetError(message) {
  const node = document.querySelector('#catalogAssetError');
  if (node) node.textContent = message || '';
}

async function previewCatalogAsset() {
  const file = document.querySelector('#catalogAsset').files?.[0];
  const preview = document.querySelector('#catalogAssetPreview');
  setCatalogAssetError('');
  if (!file || !preview) {
    if (catalogPreviewAssetUrl.startsWith('blob:')) URL.revokeObjectURL(catalogPreviewAssetUrl);
    catalogPreviewAssetUrl = '';
    renderCatalogAssetHelp();
    syncCatalogDesigner();
    return;
  }
  const validation = await validateCatalogAssetFile(file, document.querySelector('#catalogEditor select[name="type"]')?.value || selectedCatalogItem?.type);
  if (validation.error) {
    preview.classList.add('empty');
    preview.textContent = 'Asset cannot be uploaded.';
    setCatalogAssetError(validation.error);
    return;
  }
  const url = URL.createObjectURL(file);
  if (catalogPreviewAssetUrl.startsWith('blob:')) URL.revokeObjectURL(catalogPreviewAssetUrl);
  catalogPreviewAssetUrl = url;
  preview.classList.remove('empty');
  preview.innerHTML = `<img src="${url}" alt="" /><span>${validation.width}x${validation.height} - ${formatBytes(file.size)}</span>`;
  syncCatalogDesigner();
}

function readImageSize(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const size = { width: image.naturalWidth, height: image.naturalHeight };
      URL.revokeObjectURL(url);
      resolve(size);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    image.src = url;
  });
}

async function validateCatalogAssetFile(file, type) {
  const spec = assetSpecFor(type);
  if (!spec) return { error: 'This cosmetic type does not support image uploads yet.' };
  if (!(spec.mimeTypes || []).includes(file.type)) {
    return { error: `Use ${(spec.mimeTypes || []).map(value => value.replace('image/', '').toUpperCase()).join(', ')} for this asset.` };
  }
  if (file.size > Number(spec.maxBytes || 0)) return { error: `Image is too large. Max size is ${formatBytes(spec.maxBytes)}.` };
  const size = await readImageSize(file);
  if (!size) return { error: 'Could not read this image. Try a PNG, WebP, or JPEG file.' };
  if (size.width !== spec.width || size.height !== spec.height) {
    return { error: `Image must be exactly ${spec.width}x${spec.height}. This file is ${size.width}x${size.height}.` };
  }
  return size;
}

async function duplicateCatalogItem() {
  if (!selectedCatalogItem) return;
  const reason = `Created a design copy of ${selectedCatalogItem.name}.`;
  const result = await api(`/catalog/cosmetics/${encodeURIComponent(selectedCatalogItem.id)}/duplicate`, { method: 'POST', body: JSON.stringify({ reason }) });
  catalogDraft = result.draft;
  renderCatalog();
  editCatalogItem(result.item.id);
}

async function archiveCatalogItem() {
  if (!selectedCatalogItem || !confirm(`Archive ${selectedCatalogItem.name}?`)) return;
  const reason = `Archived ${selectedCatalogItem.name} from Design Studio.`;
  const result = await api(`/catalog/cosmetics/${encodeURIComponent(selectedCatalogItem.id)}/archive`, { method: 'POST', body: JSON.stringify({ reason }) });
  catalogDraft = result.draft;
  status('Draft item archived. Publish to make it live.', 'ok');
  renderCatalog();
}

async function publishCatalog() {
  const liveIds = new Set(catalogLive.map(item => `${item.id}:${JSON.stringify(item)}`));
  const changedCount = catalogDraft.filter(item => !liveIds.has(`${item.id}:${JSON.stringify(item)}`)).length;
  if (!changedCount) return alert('There are no cosmetic changes to publish.');
  if (!confirm(`Publish ${changedCount} cosmetic ${changedCount === 1 ? 'change' : 'changes'} to players?`)) return;
  const reason = `Published ${changedCount} cosmetic design ${changedCount === 1 ? 'change' : 'changes'} from Design Studio.`;
  await api('/catalog/publish', { method: 'POST', body: JSON.stringify({ reason }) });
  status('Catalog published.', 'ok');
  await loadCatalog();
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function loadClubs() {
  const q = document.querySelector('#clubSearch').value.trim();
  const { clubs } = await api(`/clubs?q=${encodeURIComponent(q)}`);
  clubSearchResults = clubs || [];
  selectedClubBulkIds = new Set();
  renderClubResults();
}

function renderClubResults() {
  const output = document.querySelector('#clubsOutput');
  if (!clubSearchResults.length) {
    output.innerHTML = '<div class="empty-state">No matching clubs found.</div>';
    return;
  }
  const visibleIds = clubSearchResults.map(club => club.clubId);
  const selectedVisibleCount = visibleIds.filter(clubId => selectedClubBulkIds.has(clubId)).length;
  const allVisibleSelected = visibleIds.length > 0 && selectedVisibleCount === visibleIds.length;
  output.innerHTML = `
    <div class="bulk-toolbar">
      <label class="checkline compact-check">
        <input id="selectAllClubs" type="checkbox" ${allVisibleSelected ? 'checked' : ''} />
        Select visible
      </label>
      <span class="muted">${selectedClubBulkIds.size.toLocaleString()} selected</span>
      <select id="clubBulkAction">
        <option value="freeze">Freeze clubs</option>
        <option value="unfreeze">Unfreeze clubs</option>
        <option value="adjustXp">Adjust club XP</option>
        <option value="announce">Post announcement</option>
        <option value="rewardGrant">Grant reward</option>
        <option value="rewardRevoke">Revoke reward</option>
      </select>
      <button id="runClubBulkAction" type="button" ${selectedClubBulkIds.size ? '' : 'disabled'}>Apply to Clubs</button>
    </div>
    <table class="admin-table club-table">
      <thead>
        <tr>
          <th class="select-cell">Select</th>
          <th>Club</th>
          <th>Owner</th>
          <th class="numeric">Level</th>
          <th class="numeric">Members</th>
          <th class="numeric">Treasury</th>
          <th class="numeric">Requests</th>
          <th class="numeric">Event</th>
          <th>Status</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${clubSearchResults.map(club => `
          <tr data-club-id="${escapeHtml(club.clubId)}" tabindex="0" class="${selectedClub?.clubId === club.clubId ? 'selected' : ''}">
            <td class="select-cell"><input type="checkbox" data-select-club="${escapeHtml(club.clubId)}" ${selectedClubBulkIds.has(club.clubId) ? 'checked' : ''} aria-label="Select ${escapeHtml(club.name)}" /></td>
            <td class="primary-cell"><strong>${escapeHtml(club.name)} [${escapeHtml(club.tag)}]</strong><br /><span class="muted mono-text">${escapeHtml(club.clubId)}</span></td>
            <td>${escapeHtml(club.ownerName || 'No owner')}</td>
            <td class="numeric">${Number(club.level || 1).toLocaleString()}</td>
            <td class="numeric">${Number(club.memberCount || 0).toLocaleString()} / ${Number(club.memberCap || 0).toLocaleString()}</td>
            <td class="numeric">${Number(club.treasury?.coins || 0).toLocaleString()}</td>
            <td class="numeric">${Number(club.requestCount || 0).toLocaleString()}</td>
            <td class="numeric">${Number(club.eventScore || 0).toLocaleString()}</td>
            <td>${club.adminStatus?.frozenAt ? '<span class="status-pill danger-pill">Frozen</span>' : '<span class="status-pill ok-pill">Active</span>'}</td>
            <td><button type="button" class="ghost" data-open-club="${escapeHtml(club.clubId)}">Details</button></td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  output.querySelector('#selectAllClubs')?.addEventListener('change', event => {
    visibleIds.forEach(clubId => {
      if (event.currentTarget.checked) selectedClubBulkIds.add(clubId);
      else selectedClubBulkIds.delete(clubId);
    });
    renderClubResults();
  });
  output.querySelectorAll('[data-select-club]').forEach(input => {
    input.addEventListener('click', event => event.stopPropagation());
    input.addEventListener('change', event => {
      const clubId = event.currentTarget.dataset.selectClub;
      if (event.currentTarget.checked) selectedClubBulkIds.add(clubId);
      else selectedClubBulkIds.delete(clubId);
      renderClubResults();
    });
  });
  output.querySelector('#runClubBulkAction')?.addEventListener('click', runClubBulkAction);
  output.querySelectorAll('[data-open-club]').forEach(button => {
    button.addEventListener('click', event => {
      event.stopPropagation();
      loadClub(button.dataset.openClub);
    });
  });
  output.querySelectorAll('[data-club-id]').forEach(row => {
    row.addEventListener('click', event => {
      if (event.target.closest('input, button, select')) return;
      loadClub(row.dataset.clubId);
    });
    row.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        loadClub(row.dataset.clubId);
      }
    });
  });
}

async function runClubBulkAction() {
  const clubIds = [...selectedClubBulkIds];
  if (!clubIds.length) return;
  const action = document.querySelector('#clubBulkAction')?.value || 'freeze';
  const labels = {
    freeze: 'freeze',
    unfreeze: 'unfreeze',
    adjustXp: 'adjust XP for',
    announce: 'post an announcement to',
    rewardGrant: 'grant a reward to',
    rewardRevoke: 'revoke a reward from',
  };
  if (!confirm(`Bulk ${labels[action] || action} ${clubIds.length} selected club${clubIds.length === 1 ? '' : 's'}?`)) return;
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  const payload = { action, clubIds, reason };
  if (action === 'adjustXp') {
    const amount = Number(prompt('Club XP amount, e.g. 500 or -250', '500'));
    if (!Number.isFinite(amount) || amount === 0) return alert('Enter a non-zero amount.');
    payload.amount = amount;
  }
  if (action === 'announce') {
    const text = prompt('Announcement text');
    if (!text) return;
    payload.text = text;
  }
  if (action === 'rewardGrant' || action === 'rewardRevoke') {
    const rewardId = prompt('Reward id');
    if (!rewardId) return;
    payload.rewardId = rewardId;
  }
  try {
    const result = await api('/clubs/bulk', { method: 'POST', body: JSON.stringify(payload) });
    const ok = (result.results || []).filter(item => item.ok).length;
    const failed = (result.results || []).length - ok;
    status(`Bulk club action complete: ${ok} succeeded${failed ? `, ${failed} failed` : ''}.`, failed ? 'error' : 'ok');
    selectedClubBulkIds = new Set();
    await loadClubs();
    if (selectedClub) loadClub(selectedClub.clubId).catch(() => null);
  } catch (error) {
    alert(error.message);
  }
}

async function loadClub(clubId) {
  const { club } = await api(`/clubs/${encodeURIComponent(clubId)}`);
  selectedClub = club;
  renderClubDetail(club);
}

function renderClubDetail(club) {
  const node = document.querySelector('#clubDetail');
  node.classList.remove('hidden');
  node.innerHTML = `
    <h2>${escapeHtml(club.name)} [${escapeHtml(club.tag)}]</h2>
    <p class="muted">${escapeHtml(club.clubId)} - ${club.memberCount}/${club.memberCap} members - Level ${club.level}</p>
    ${club.description ? `<p>${escapeHtml(club.description)}</p>` : ''}
    <div class="statline">
      <span class="chip">XP ${Number(club.progression?.totalXp || 0).toLocaleString()}</span>
      <span class="chip">Requests ${club.joinRequests?.length || 0}</span>
      <span class="chip">Event ${club.event?.leaderboardScore || 0}</span>
      ${club.adminStatus?.frozenAt ? '<span class="chip danger-chip">Frozen</span>' : ''}
    </div>
    <div class="actions">
      <button data-club-action="identity">Edit Identity</button>
      <button data-club-action="xp">Adjust XP</button>
      <button data-club-action="announce">Admin Announcement</button>
      <button data-club-action="rewardGrant">Grant Reward</button>
      <button data-club-action="rewardRevoke">Revoke Reward</button>
      <button data-club-action="${club.adminStatus?.frozenAt ? 'unfreeze' : 'freeze'}">${club.adminStatus?.frozenAt ? 'Unfreeze' : 'Freeze'}</button>
      <button data-club-action="disband" class="danger">Emergency Disband</button>
    </div>
    <h3>Members</h3>
    <div class="list">
      ${(club.members || []).map(member => `
        <div class="card mini">
          <strong>${escapeHtml(member.displayName)} - ${escapeHtml(member.role)}</strong>
          <p class="muted">${escapeHtml(member.userId)} - ${Number(member.contributionXp || 0).toLocaleString()} contribution XP</p>
          <div class="actions-inline">
            <button data-member-role="${escapeHtml(member.userId)}">Role</button>
            <button data-member-xp="${escapeHtml(member.userId)}" class="ghost">Set XP</button>
            <button data-member-remove="${escapeHtml(member.userId)}" class="danger">Remove</button>
          </div>
        </div>
      `).join('')}
    </div>
    <h3>Requests</h3>
    <div class="list">
      ${(club.joinRequests || []).map(request => `
        <div class="card mini">
          <strong>${escapeHtml(request.displayName)}</strong>
          <p class="muted">${escapeHtml(request.message || 'No message')}</p>
        </div>
      `).join('') || '<p class="muted">No pending join requests.</p>'}
    </div>
    <h3>Announcements</h3>
    <div class="list">
      ${(club.announcements || []).slice(0, 5).map(item => `<div class="card mini"><strong>${escapeHtml(item.authorName || item.displayName || 'Club')}</strong><p>${escapeHtml(item.text)}</p></div>`).join('') || '<p class="muted">No announcements yet.</p>'}
    </div>
  `;
  node.querySelectorAll('[data-club-action]').forEach(button => button.addEventListener('click', () => runClubAction(button.dataset.clubAction)));
  node.querySelectorAll('[data-member-role]').forEach(button => button.addEventListener('click', () => updateClubMember(button.dataset.memberRole, 'role')));
  node.querySelectorAll('[data-member-xp]').forEach(button => button.addEventListener('click', () => updateClubMember(button.dataset.memberXp, 'xp')));
  node.querySelectorAll('[data-member-remove]').forEach(button => button.addEventListener('click', () => removeClubMember(button.dataset.memberRemove)));
}

async function runClubAction(action) {
  if (!selectedClub) return;
  try {
    const reason = prompt('Reason for audit log');
    if (!reason) return;
    if (action === 'identity') {
      const name = prompt('Club name', selectedClub.name);
      const tag = prompt('Club tag', selectedClub.tag);
      const motto = prompt('Club motto', selectedClub.motto || '');
      const description = prompt('Club description (up to 250 characters)', selectedClub.description || '');
      await api(`/clubs/${selectedClub.clubId}`, { method: 'PATCH', body: JSON.stringify({ reason, name, tag, motto, description, branding: selectedClub.branding }) });
    }
    if (action === 'xp') {
      const amount = Number(prompt('XP adjustment amount, e.g. 500 or -500', '500'));
      await api(`/clubs/${selectedClub.clubId}/xp/adjust`, { method: 'POST', body: JSON.stringify({ reason, amount }) });
    }
    if (action === 'announce') {
      const text = prompt('Announcement text (replaces the current announcement)');
      await api(`/clubs/${selectedClub.clubId}/announcements`, { method: 'POST', body: JSON.stringify({ reason, text }) });
    }
    if (action === 'rewardGrant' || action === 'rewardRevoke') {
      const rewardId = prompt('Reward id');
      const route = action === 'rewardGrant' ? 'grant' : 'revoke';
      await api(`/clubs/${selectedClub.clubId}/rewards/${route}`, { method: 'POST', body: JSON.stringify({ reason, rewardId }) });
    }
    if (action === 'freeze' || action === 'unfreeze') {
      await api(`/clubs/${selectedClub.clubId}/moderation`, { method: 'POST', body: JSON.stringify({ reason, action }) });
    }
    if (action === 'disband') {
      if (!confirm('Emergency disband this club? This removes every member from it.')) return;
      await api(`/clubs/${selectedClub.clubId}/moderation`, { method: 'POST', body: JSON.stringify({ reason, action: 'disband' }) });
      selectedClub = null;
      document.querySelector('#clubDetail').classList.add('hidden');
      await loadClubs();
      return;
    }
    await loadClub(selectedClub.clubId);
  } catch (error) {
    alert(error.message);
  }
}

async function updateClubMember(userId, mode) {
  if (!selectedClub) return;
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  const payload = { reason };
  if (mode === 'role') payload.role = prompt('New role: owner, officer, member, rookie', 'member');
  if (mode === 'xp') payload.contributionXp = Number(prompt('Set contribution XP', '0'));
  await api(`/clubs/${selectedClub.clubId}/members/${userId}`, { method: 'PATCH', body: JSON.stringify(payload) });
  await loadClub(selectedClub.clubId);
}

async function removeClubMember(userId) {
  if (!selectedClub || !confirm('Remove this member from the club?')) return;
  const reason = prompt('Reason for audit log');
  if (!reason) return;
  await api(`/clubs/${selectedClub.clubId}/members/${userId}?reason=${encodeURIComponent(reason)}`, { method: 'DELETE' });
  await loadClub(selectedClub.clubId);
}

let replacementTimer;
let replacementGeneration = 0;

function clearReplacement() {
  replacementGeneration++;
  clearTimeout(replacementTimer);
  const panel = document.querySelector('#ownRecovery');
  if (!panel) return;
  panel.open = false;
  const form = document.querySelector('#replaceRecoveryForm');
  form.reset();
  form.classList.remove('hidden');
  document.querySelector('#replacementStatus').textContent = '';
  document.querySelector('#replacementCodes').replaceChildren();
  document.querySelector('#replacementResult').classList.add('hidden');
}

async function replaceMyRecoveryCodes(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button');
  if (button.disabled || !form.reportValidity()) return;
  const generation = ++replacementGeneration;
  const message = document.querySelector('#replacementStatus');
  button.disabled = true;
  message.textContent = 'Saving new codes…';
  const code = form.elements.code.value;
  form.reset();
  try {
    const { recoveryCodes } = await api('/auth/mfa/recovery-codes/replace', {
      method: 'POST', body: JSON.stringify({ code, confirmed: true }),
    });
    loadAdmins();
    if (generation !== replacementGeneration || !document.querySelector('#ownRecovery').open) return;
    form.classList.add('hidden');
    message.textContent = 'Save these one-use codes separately from your phone. They disappear in two minutes or when you leave this tab.';
    document.querySelector('#replacementCodes').replaceChildren(...recoveryCodes.map(value => {
      const item = document.createElement('span');
      item.textContent = value;
      return item;
    }));
    document.querySelector('#replacementResult').classList.remove('hidden');
    replacementTimer = setTimeout(clearReplacement, 120_000);
  } catch (error) {
    if (generation === replacementGeneration) message.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function loadAdmins() {
  const output = document.querySelector('#adminAccountsOutput');
  try {
    const { admins, roles, recovery, canReplaceOwnRecoveryCodes } = await api('/admins');
    document.querySelector('#ownRecovery').classList.toggle('hidden', !canReplaceOwnRecoveryCodes);
    adminAccountsCache = admins || [];
    adminRolesCache = roles || [];
    const banner = document.querySelector('#adminRecoveryBanner');
    banner.innerHTML = `
      <span class="chip ${recovery?.enabled ? 'ok-pill' : 'danger-chip'}">Email recovery ${recovery?.enabled ? 'configured' : 'not configured'}</span>
      <span class="chip">Owner-only</span>
      <span class="chip">${adminAccountsCache.length} admin${adminAccountsCache.length === 1 ? '' : 's'}</span>
    `;
    renderAdmins();
  } catch (error) {
    output.innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  }
}

function renderAdmins() {
  const output = document.querySelector('#adminAccountsOutput');
  if (!adminAccountsCache.length) {
    output.innerHTML = '<div class="empty-state">No admin accounts loaded.</div>';
    return;
  }
  output.innerHTML = `
    <table class="admin-table admin-account-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Email</th>
          <th>Role</th>
          <th>MFA</th>
          <th>Status</th>
          <th>Last Login</th>
          <th>Created</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${adminAccountsCache.map(admin => `
          <tr data-admin-id="${escapeHtml(admin.adminId)}" class="${admin.disabledAt ? 'dim' : ''}">
            <td class="primary-cell"><strong>${escapeHtml(admin.displayName)}</strong><br /><span class="muted">${escapeHtml(admin.adminId)}</span></td>
            <td>${escapeHtml(admin.email || '-')}</td>
            <td>${escapeHtml(admin.role)}</td>
            <td>${adminMfaStatusMarkup(admin)}</td>
            <td>${adminStatusMarkup(admin)}</td>
            <td>${escapeHtml(admin.lastLoginAt ? new Date(admin.lastLoginAt).toLocaleString() : 'Never')}</td>
            <td>${escapeHtml(new Date(admin.createdAt).toLocaleString())}</td>
            <td>
              <div class="actions-inline">
                <button data-admin-action="edit" class="ghost">Edit</button>
                <button data-admin-action="password" class="ghost">Reset Password</button>
                <button data-admin-action="sessions" class="ghost">Revoke Sessions</button>
                <button data-admin-action="${admin.disabledAt ? 'enable' : 'disable'}" class="${admin.disabledAt ? 'ghost' : 'danger'}">${admin.disabledAt ? 'Enable' : 'Disable'}</button>
              </div>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  output.querySelectorAll('[data-admin-action]').forEach(button => {
    const row = button.closest('[data-admin-id]');
    button.addEventListener('click', () => runAdminAction(row.dataset.adminId, button.dataset.adminAction));
  });
}

function adminMfaStatusMarkup(admin) {
  if (!admin.mfaEnabled) return '<span class="status-pill">Off</span>';
  if (admin.authenticatorConfigured) {
    return `<span class="status-pill ok-pill">Authenticator</span><br /><span class="muted">${Number(admin.recoveryCodesRemaining || 0)} recovery codes</span>`;
  }
  if (admin.mfaMethod === 'legacy') return '<span class="status-pill danger-pill">Upgrade required</span>';
  return '<span class="status-pill danger-pill">Setup required</span>';
}

function adminStatusMarkup(admin) {
  if (admin.disabledAt) return '<span class="status-pill danger-pill">Disabled</span>';
  if (admin.lockedUntil && admin.lockedUntil > Date.now()) return '<span class="status-pill danger-pill">Locked</span>';
  return '<span class="status-pill ok-pill">Active</span>';
}

async function createAdmin(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = {
    displayName: form.elements.displayName.value,
    email: form.elements.email.value,
    role: form.elements.role.value,
    temporaryPassword: form.elements.temporaryPassword.value || undefined,
    mfaEnabled: form.elements.mfaEnabled.checked,
    reason: form.elements.reason.value,
  };
  const result = await api('/admins', { method: 'POST', body: JSON.stringify(payload) });
  showAdminActionOutput(result, 'Admin account created.');
  form.reset();
  form.elements.mfaEnabled.checked = true;
  await loadAdmins();
}

function showAdminActionOutput(result, title) {
  const node = document.querySelector('#adminActionOutput');
  node.classList.remove('hidden');
  const lines = [];
  if (result.temporaryPassword) lines.push(`<p><strong>Temporary password:</strong> <code>${escapeHtml(result.temporaryPassword)}</code></p>`);
  node.innerHTML = `
    <strong>${escapeHtml(title)}</strong>
    <p class="muted">Share any temporary credentials through a private channel. They are shown once here.</p>
    ${lines.join('') || '<p class="muted">No one-time credentials were generated.</p>'}
    ${result.admin?.mfaEnabled && !result.admin?.authenticatorConfigured ? '<p class="muted">This administrator will enroll an authenticator after signing in.</p>' : ''}
  `;
}

async function runAdminAction(adminId, action) {
  const admin = adminAccountsCache.find(item => item.adminId === adminId);
  if (!admin) return;
  try {
    if (action === 'edit') {
      const displayName = prompt('Admin name', admin.displayName);
      if (!displayName) return;
      const email = prompt('Admin email', admin.email || '');
      if (!email) return;
      const role = prompt(`Role (${adminRolesCache.map(item => item.role).join(', ')})`, admin.role);
      const mfaChoice = prompt('Require MFA? Type yes or no.', admin.mfaEnabled ? 'yes' : 'no');
      if (mfaChoice == null) return;
      const mfaEnabled = !/^no$/i.test(mfaChoice.trim());
      const resetMfa = mfaEnabled
        && admin.authenticatorConfigured
        && confirm('Reset this administrator authenticator? They will need to scan a new QR code after their next sign-in.');
      const reason = prompt('Reason for audit log');
      if (!reason) return;
      await api(`/admins/${encodeURIComponent(adminId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ displayName, email, role, mfaEnabled, resetMfa, reason }),
      });
      status('Admin account updated.', 'ok');
    }
    if (action === 'password') {
      const temporaryPassword = prompt('Temporary password, or leave blank to generate') || undefined;
      const reason = prompt('Reason for audit log');
      if (!reason) return;
      const result = await api(`/admins/${encodeURIComponent(adminId)}/password-reset`, {
        method: 'POST',
        body: JSON.stringify({ temporaryPassword, reason }),
      });
      showAdminActionOutput(result, 'Admin password reset.');
    }
    if (action === 'sessions') {
      const reason = prompt('Reason for audit log');
      if (!reason) return;
      await api(`/admins/${encodeURIComponent(adminId)}/sessions/revoke`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      status('Admin sessions revoked.', 'ok');
    }
    if (action === 'disable' || action === 'enable') {
      const reason = prompt('Reason for audit log');
      if (!reason) return;
      await api(`/admins/${encodeURIComponent(adminId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ disabled: action === 'disable', reason }),
      });
      status(`Admin account ${action === 'disable' ? 'disabled' : 'enabled'}.`, 'ok');
    }
    await loadAdmins();
  } catch (error) {
    alert(error.message);
  }
}

async function loadAudit() {
  const { audit } = await api('/audit');
  const output = document.querySelector('#auditOutput');
  output.replaceChildren(...audit.map(entry => {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <strong>${escapeHtml(entry.action)}</strong>
      <p class="muted">${escapeHtml(entry.adminName)} - ${new Date(entry.createdAt).toLocaleString()}</p>
      <pre>${escapeHtml(JSON.stringify({ target: entry.target, details: entry.details }, null, 2))}</pre>
    `;
    return card;
  }));
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;',
  }[char]));
}

function escapeCss(value) {
  return String(value || '').replace(/[;"'(){}]/g, '');
}

async function loadRecoveryConfig() {
  const statusNode = document.querySelector('#recoveryStatus');
  const toggle = document.querySelector('#toggleRecovery');
  try {
    const { enabled } = await api('/auth/recovery/config');
    statusNode.textContent = enabled
      ? 'Email recovery is configured. Use it if an admin forgets their password.'
      : 'Email recovery is not configured yet. Add SMTP settings in Railway to enable it.';
    toggle.disabled = !enabled;
    toggle.classList.toggle('dim', !enabled);
  } catch {
    statusNode.textContent = 'Could not check recovery email status.';
    toggle.disabled = true;
  }
}

function bindRecoveryControls() {
  const toggle = document.querySelector('#toggleRecovery');
  const panel = document.querySelector('#recoveryPanel');
  const message = document.querySelector('#recoveryMessage');
  toggle?.addEventListener('click', () => {
    panel.classList.toggle('hidden');
    toggle.textContent = panel.classList.contains('hidden') ? 'Open' : 'Close';
  });
  document.querySelector('#recoveryRequestForm')?.addEventListener('submit', async event => {
    event.preventDefault();
    message.textContent = '';
    try {
      const form = new FormData(event.currentTarget);
      const result = await api('/auth/recovery/request', {
        method: 'POST',
        body: JSON.stringify({ identifier: form.get('identifier') }),
      });
      message.textContent = result.message || 'If that admin account can recover by email, a code has been sent.';
    } catch (error) {
      message.textContent = error.message;
    }
  });
  document.querySelector('#recoveryCompleteForm')?.addEventListener('submit', async event => {
    event.preventDefault();
    message.textContent = '';
    const recoveryForm = event.currentTarget;
    try {
      const form = new FormData(recoveryForm);
      await api('/auth/recovery/complete', {
        method: 'POST',
        body: JSON.stringify({
          identifier: form.get('identifier'),
          code: form.get('code'),
          newPassword: form.get('newPassword'),
        }),
      });
      message.textContent = 'Password updated. Sign in with the new password.';
      recoveryForm.reset();
    } catch (error) {
      message.textContent = error.message;
    }
  });
}

async function beginMfaEnrollment() {
  const loginForm = document.querySelector('#loginForm');
  const recoveryPanel = document.querySelector('#recoveryPanel');
  const enrollmentPanel = document.querySelector('#mfaEnrollmentPanel');
  const instructions = document.querySelector('#mfaEnrollmentInstructions');
  const recoveryCodesPanel = document.querySelector('#mfaRecoveryCodesPanel');
  const errorNode = document.querySelector('#mfaEnrollmentError');
  const setup = await api('/auth/mfa/enroll/start', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  loginForm?.classList.add('hidden');
  recoveryPanel?.classList.add('hidden');
  instructions?.classList.remove('hidden');
  recoveryCodesPanel?.classList.add('hidden');
  enrollmentPanel?.classList.remove('hidden');
  errorNode.textContent = '';
  const qr = document.querySelector('#mfaEnrollmentQr');
  if (qr) {
    qr.src = setup.qrDataUrl;
    qr.alt = 'Nine Below Admin authenticator QR code';
  }
  document.querySelector('#mfaEnrollmentSecret').textContent = setup.secret;
}

document.querySelector('#mfaEnrollmentForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  const errorNode = document.querySelector('#mfaEnrollmentError');
  errorNode.textContent = '';
  try {
    const form = new FormData(event.currentTarget);
    const result = await api('/auth/mfa/enroll/confirm', {
      method: 'POST',
      body: JSON.stringify({ code: form.get('code') }),
    });
    document.querySelector('#mfaEnrollmentInstructions')?.classList.add('hidden');
    document.querySelector('#mfaRecoveryCodesPanel')?.classList.remove('hidden');
    document.querySelector('#mfaRecoveryCodeList').textContent = (result.recoveryCodes || []).join('\n');
  } catch (error) {
    errorNode.textContent = error.message;
  }
});

document.querySelector('#mfaRecoveryAcknowledged')?.addEventListener('change', event => {
  const finish = document.querySelector('#finishMfaEnrollment');
  if (finish) finish.disabled = !event.currentTarget.checked;
});

document.querySelector('#finishMfaEnrollment')?.addEventListener('click', () => {
  renderConsole();
});

document.querySelector('#loginForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const errorNode = document.querySelector('#loginError');
  errorNode.textContent = '';
  try {
    const login = await api('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        displayName: form.get('displayName'),
        password: form.get('password'),
      }),
    });
    let mfaResult = null;
    if (login.mfaRequired) {
      const code = String(form.get('mfaCode') || '').trim();
      if (!code) throw new Error('Enter your authenticator or recovery code.');
      mfaResult = await api('/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
    }
    if (login.mfaEnrollmentRequired || mfaResult?.mfaEnrollmentRequired) {
      await beginMfaEnrollment();
      return;
    }
    renderConsole();
  } catch (error) {
    errorNode.textContent = error.message;
  }
});

bindRecoveryControls();
loadRecoveryConfig();
api('/auth/me').then(renderConsole).catch(() => null);
