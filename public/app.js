const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const CAT_COLORS = {
  Groceries: '#34d399', Dining: '#f59e0b', Transport: '#60a5fa', Shopping: '#a78bfa',
  Housing: '#f472b6', Utilities: '#22d3ee', Subscriptions: '#fb7185', Health: '#4ade80',
  Income: '#2dd4bf', Transfers: '#94a3b8', Entertainment: '#e879f9', Uncategorized: '#6b7280',
};
const colorFor = (c) => CAT_COLORS[c] || '#' + (Math.abs(hash(c)) % 0xffffff).toString(16).padStart(6, '0');
function hash(s) { let h = 0; for (const ch of s) h = (h << 5) - h + ch.charCodeAt(0) | 0; return h; }

// Filenames, Drive file names and CSV cell values all end up inside template-literal
// HTML, so anything originating outside the app goes through here first.
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmt = (n) => new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(n || 0);
const fmtMonth = (m) => m === 'all' ? 'All time'
  : new Date(m + '-01').toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

let state = { month: 'all', categories: [], purchaseCategories: [] };
let charts = {};
let currentUser = null;
let emailAlertsEnabled = false;

// ---------- Auth-aware fetch ----------
// Wraps fetch for API calls made after login; if the session has expired
// (e.g. server restarted or session revoked) it bounces back to the login screen.
async function api(url, opts) {
  const res = await fetch(url, opts);
  if (res.status === 401) {
    currentUser = null;
    showAuthOverlay('login');
    throw new Error('Session expired');
  }
  return res;
}

// ---------- Confirm dialog & toasts ----------
function confirmAction(message) {
  return new Promise((resolve) => {
    const overlay = $('#confirmOverlay');
    $('#confirmMessage').textContent = message;
    overlay.classList.remove('hidden');
    const cleanup = (result) => {
      overlay.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onOverlay);
      resolve(result);
    };
    const okBtn = $('#confirmOk');
    const cancelBtn = $('#confirmCancel');
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onOverlay = (e) => { if (e.target === overlay) cleanup(false); };
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onOverlay);
  });
}

function showToast(message, type = 'success') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('#toastContainer').appendChild(el);
  setTimeout(() => {
    el.classList.add('fade-out');
    setTimeout(() => el.remove(), 200);
  }, 3200);
}

// ---------- Auth flow ----------
function showAuthOverlay(view) {
  $('#appRoot').classList.add('hidden');
  $('#authOverlay').classList.remove('hidden');
  $('#setupView').classList.toggle('hidden', view !== 'setup');
  $('#loginView').classList.toggle('hidden', view !== 'login');
}

function avatarContent(user) {
  if (user.avatar && user.avatar.startsWith('data:')) return `<img src="${user.avatar}" alt="" />`;
  return user.avatar || '🙂';
}
function avatarHtml(user, size = '') {
  return `<span class="avatar${size ? ' ' + size : ''}">${avatarContent(user)}</span>`;
}

async function checkAuth() {
  const data = await fetch('/api/me').then((r) => r.json());
  emailAlertsEnabled = !!data.emailAlertsEnabled;

  for (const id of ['setupGoogleBtn', 'loginGoogleBtn', 'setupDivider', 'loginDivider']) {
    $(`#${id}`).classList.toggle('hidden', !data.googleEnabled);
  }
  const urlError = new URLSearchParams(location.search).get('error');
  if (urlError) {
    for (const id of ['authQueryError', 'authQueryError2']) {
      $(`#${id}`).textContent = urlError;
      $(`#${id}`).classList.remove('hidden');
    }
    history.replaceState({}, '', location.pathname);
  }

  if (data.needsSetup) { showAuthOverlay('setup'); return; }
  if (!data.authenticated) { showAuthOverlay('login'); return; }
  currentUser = data.user;
  $('#authOverlay').classList.add('hidden');
  $('#appRoot').classList.remove('hidden');
  applyRoleUI();

  // The Drive OAuth callback bounces back here with its outcome in the query string,
  // mirroring how Google sign-in reports errors above.
  const driveParams = new URLSearchParams(location.search);
  if (driveParams.get('drive') === 'connected' || driveParams.get('drive_error')) {
    const driveErr = driveParams.get('drive_error');
    showToast(driveErr || 'Google Drive connected.', driveErr ? 'error' : 'success');
    history.replaceState({}, '', location.pathname);
    await bootApp();
    switchView('import');
    return;
  }

  await bootApp();
}

function applyRoleUI() {
  const displayName = [currentUser.first_name, currentUser.last_name].filter(Boolean).join(' ') || currentUser.email;
  $('#meLabel').innerHTML = `${displayName} <span class="role-badge ${currentUser.role}">${currentUser.role}</span>`;
  $('#profileAvatarBtn').innerHTML = avatarContent(currentUser);
  $('#usersTab').hidden = currentUser.role !== 'admin';
  $('.tab[data-view="import"]').hidden = currentUser.role === 'viewer';
  $('#ruleFormPanel').classList.toggle('hidden', currentUser.role === 'viewer');
  $('#receiptUploadPanel').classList.toggle('hidden', currentUser.role === 'viewer');
}

$('#setupBtn').addEventListener('click', async () => {
  const email = $('#setupEmail').value.trim();
  const password = $('#setupPassword').value;
  const confirm = $('#setupPasswordConfirm').value;
  const first_name = $('#setupFirstName').value.trim();
  const last_name = $('#setupLastName').value.trim();
  const err = $('#setupError');
  err.classList.add('hidden');
  if (!email || !password) { err.textContent = 'Email and password are required.'; err.classList.remove('hidden'); return; }
  if (password !== confirm) { err.textContent = 'Passwords do not match.'; err.classList.remove('hidden'); return; }
  const res = await fetch('/api/auth/setup', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password, first_name, last_name }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Setup failed.'; err.classList.remove('hidden'); return; }
  currentUser = data.user;
  $('#authOverlay').classList.add('hidden');
  $('#appRoot').classList.remove('hidden');
  applyRoleUI();
  await bootApp();
});

$('#loginBtn').addEventListener('click', async () => {
  const email = $('#loginEmail').value.trim();
  const password = $('#loginPassword').value;
  const err = $('#loginError');
  err.classList.add('hidden');
  const res = await fetch('/api/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Login failed.'; err.classList.remove('hidden'); return; }
  currentUser = data.user;
  $('#authOverlay').classList.add('hidden');
  $('#appRoot').classList.remove('hidden');
  applyRoleUI();
  await bootApp();
});

$('#logoutBtn').addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  location.reload();
});

// ---------- Profile modal ----------
function openProfileModal() {
  $('#profileFirstName').value = currentUser.first_name || '';
  $('#profileLastName').value = currentUser.last_name || '';
  $('#profilePassword').value = '';
  $('#profileAvatarFile').value = '';
  $('#profileAvatarPreview').innerHTML = avatarContent(currentUser);
  $('#profileNotifyEmail').checked = !!currentUser.notify_email;
  $('#profileNotifyEmail').disabled = !emailAlertsEnabled;
  $('#notifyEmailDisabledNote').classList.toggle('hidden', emailAlertsEnabled);
  $('#profileError').classList.add('hidden');
  $('#profileOverlay').classList.remove('hidden');
}
$('#profileAvatarBtn').addEventListener('click', openProfileModal);
$('#profileCancel').addEventListener('click', () => $('#profileOverlay').classList.add('hidden'));
$('#profileOverlay').addEventListener('click', (e) => {
  if (e.target.id === 'profileOverlay') $('#profileOverlay').classList.add('hidden');
});

$('#profileAvatarFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const err = $('#profileError');
  err.classList.add('hidden');
  const fd = new FormData();
  fd.append('avatar', file);
  const res = await api('/api/me/avatar', { method: 'POST', body: fd });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Could not upload image.'; err.classList.remove('hidden'); return; }
  currentUser.avatar = data.avatar;
  $('#profileAvatarPreview').innerHTML = avatarContent(currentUser);
  applyRoleUI();
  showToast('Profile picture updated.');
});

$('#profileAvatarReset').addEventListener('click', async () => {
  const res = await api('/api/me/avatar', { method: 'DELETE' });
  const data = await res.json();
  currentUser.avatar = data.avatar;
  $('#profileAvatarPreview').innerHTML = avatarContent(currentUser);
  applyRoleUI();
  showToast('Avatar reset.');
});

$('#profileSave').addEventListener('click', async () => {
  const err = $('#profileError');
  err.classList.add('hidden');
  const first_name = $('#profileFirstName').value.trim();
  const last_name = $('#profileLastName').value.trim();
  const password = $('#profilePassword').value;
  const notify_email = $('#profileNotifyEmail').checked;

  const res = await api('/api/me', { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ first_name, last_name, notify_email }) });
  if (!res.ok) { const d = await res.json(); err.textContent = d.error || 'Could not save profile.'; err.classList.remove('hidden'); return; }
  currentUser.first_name = first_name;
  currentUser.last_name = last_name;
  currentUser.notify_email = notify_email;

  if (password) {
    const pRes = await api('/api/me/password', { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const pData = await pRes.json();
    if (!pRes.ok) { err.textContent = pData.error || 'Could not update password.'; err.classList.remove('hidden'); return; }
  }

  applyRoleUI();
  $('#profileOverlay').classList.add('hidden');
  showToast('Profile saved.');
});

// ---------- Navigation ----------
function switchView(view) {
  if (view === 'import' && currentUser.role === 'viewer') view = 'dashboard';
  if (view === 'users' && currentUser.role !== 'admin') view = 'dashboard';
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  if (view === 'transactions') loadTransactions();
  if (view === 'import') { loadAccounts(); loadDriveStatus(); switchImportSub('bank'); }
  if (view === 'imports') loadImportsPage();
  if (view === 'rules') loadRules();
  if (view === 'purchases') loadPurchases();
  if (view === 'budgets') loadBudgets();
  if (view === 'users') loadUsers();
}
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-view]');
  if (el) {
    e.preventDefault();
    switchView(el.dataset.view);
    if (el.dataset.importSub) switchImportSub(el.dataset.importSub);
  }
});

// ---------- Import sub-menu (bank statement vs. purchase receipt) ----------
function switchImportSub(sub) {
  $$('#importSubnav .tab').forEach((t) => t.classList.toggle('active', t.dataset.importSub === sub));
  $('#importSub-bank').classList.toggle('hidden', sub !== 'bank');
  $('#importSub-receipt').classList.toggle('hidden', sub !== 'receipt');
}
$('#importSubnav').addEventListener('click', (e) => {
  const el = e.target.closest('[data-import-sub]');
  if (el) switchImportSub(el.dataset.importSub);
});

// ---------- Month picker ----------
async function loadMonths() {
  const months = await api('/api/months').then((r) => r.json());
  const sel = $('#monthSelect');
  sel.innerHTML = '<option value="all">All time</option>' +
    months.map((m) => `<option value="${m.month}">${fmtMonth(m.month)} (${m.count})</option>`).join('');
  sel.value = state.month;
}
$('#monthSelect').addEventListener('change', (e) => {
  state.month = e.target.value;
  loadDashboard();
  if ($('#view-transactions').classList.contains('active')) loadTransactions();
});

// ---------- Dashboard ----------
async function loadDashboard() {
  const data = await api(`/api/summary?month=${state.month}`).then((r) => r.json());
  const empty = data.count === 0;
  $('#emptyState').classList.toggle('hidden', !empty);
  $('.cards').classList.toggle('hidden', empty);
  $('.grid').classList.toggle('hidden', empty);
  if (empty) return;

  $('#statIncome').textContent = fmt(data.income);
  $('#statExpenses').textContent = fmt(data.expenses);
  const net = $('#statNet');
  net.textContent = fmt(data.net);
  net.style.color = data.net >= 0 ? 'var(--green)' : 'var(--red)';
  $('#statCount').textContent = data.count;

  renderCategoryChart(data.byCategory);
  renderTrendChart(data.trend);
  renderCategoryTable(data.byCategory, data.expenses);
  renderMerchantTable(data.topMerchants);
}

function renderCategoryChart(byCat) {
  charts.category?.destroy();
  const ctx = $('#categoryChart');
  if (!byCat.length) { return; }
  charts.category = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: byCat.map((c) => c.category),
      datasets: [{ data: byCat.map((c) => c.total), backgroundColor: byCat.map((c) => colorFor(c.category)), borderWidth: 0 }],
    },
    options: {
      responsive: true, maintainAspectRatio: false, cutout: '62%',
      plugins: { legend: { position: 'right', labels: { color: cssVar('--text'), boxWidth: 12, padding: 10 } },
        tooltip: { callbacks: { label: (c) => `${c.label}: ${fmt(c.raw)}` } } },
    },
  });
}

function renderTrendChart(trend) {
  charts.trend?.destroy();
  const ctx = $('#trendChart');
  charts.trend = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: trend.map((t) => t.month),
      datasets: [
        { label: 'Income', data: trend.map((t) => t.income), backgroundColor: cssVar('--green') },
        { label: 'Expenses', data: trend.map((t) => t.expenses), backgroundColor: cssVar('--red') },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { labels: { color: cssVar('--text') } },
        tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.raw)}` } } },
      scales: {
        x: { ticks: { color: cssVar('--muted') }, grid: { display: false } },
        y: { ticks: { color: cssVar('--muted'), callback: (v) => fmt(v) }, grid: { color: cssVar('--border') } },
      },
    },
  });
}

function renderCategoryTable(byCat, totalExp) {
  $('#categoryTable').querySelector('tbody').innerHTML = byCat.map((c) => {
    const pct = totalExp ? Math.round((c.total / totalExp) * 100) : 0;
    return `<tr>
      <td data-label="Category"><span class="cat-dot" style="background:${colorFor(c.category)}"></span>${c.category}</td>
      <td class="muted" data-label="Share">${pct}%</td>
      <td data-label="Total">${fmt(c.total)}</td></tr>`;
  }).join('') || '<tr><td class="table-empty" colspan="3">No expenses</td></tr>';
}

function renderMerchantTable(merchants) {
  $('#merchantTable').querySelector('tbody').innerHTML = merchants.map((m) => `
    <tr><td data-label="Merchant" title="${m.description}">${trunc(m.description, 32)}</td>
    <td class="muted" data-label="Count">${m.count}×</td><td data-label="Total">${fmt(m.total)}</td></tr>`).join('')
    || '<tr><td class="table-empty" colspan="3">No expenses</td></tr>';
}
const trunc = (s, n) => s.length > n ? s.slice(0, n) + '…' : s;

function tableLoading(sel, colspan = 3) {
  const tbody = $(sel).querySelector('tbody');
  if (tbody) tbody.innerHTML = `<tr><td class="loading-row" colspan="${colspan}"><span class="spinner"></span>Loading…</td></tr>`;
}

// ---------- Transactions ----------
async function loadTransactions() {
  tableLoading('.tx-table', 6);
  const params = new URLSearchParams({ month: state.month });
  const search = $('#txSearch').value.trim();
  const cat = $('#txCategory').value;
  if (search) params.set('search', search);
  if (cat && cat !== 'all') params.set('category', cat);
  const rows = await api(`/api/transactions?${params}`).then((r) => r.json());
  const canEdit = currentUser.role !== 'viewer';
  const opts = (sel) => state.categories.map((c) => `<option ${c === sel ? 'selected' : ''}>${c}</option>`).join('');
  $('#txBody').innerHTML = rows.map((t) => `
    <tr data-id="${t.id}">
      <td class="muted" data-label="Account">${t.account || ''}</td>
      <td class="muted" data-label="Date">${t.date}</td>
      <td data-label="Description" title="${t.description}">${trunc(t.description, 48)}</td>
      <td data-label="Category">${canEdit ? `<select class="cat-select">${opts(t.category)}</select>` : t.category}</td>
      <td class="right ${t.amount < 0 ? 'amt-neg' : 'amt-pos'}" data-label="Amount">${fmt(t.amount)}</td>
      <td class="right" data-label="">${canEdit ? '<button class="del-btn" title="Delete">×</button>' : ''}</td>
    </tr>`).join('') || `<tr><td colspan="6" class="table-empty">No transactions</td></tr>`;
}
$('#txSearch').addEventListener('input', debounce(loadTransactions, 250));
$('#txCategory').addEventListener('change', loadTransactions);
$('#txBody').addEventListener('change', async (e) => {
  if (!e.target.classList.contains('cat-select')) return;
  const id = e.target.closest('tr').dataset.id;
  await api(`/api/transactions/${id}`, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category: e.target.value }) });
  loadDashboard();
  showToast('Category updated.');
});
$('#txBody').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('del-btn')) return;
  if (!await confirmAction('Delete this transaction? This cannot be undone.')) return;
  const tr = e.target.closest('tr');
  await api(`/api/transactions/${tr.dataset.id}`, { method: 'DELETE' });
  tr.remove();
  loadDashboard(); loadMonths();
  showToast('Transaction deleted.');
});

// ---------- Import ----------
const dz = $('#dropzone');
$('#browseBtn').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', (e) => e.target.files[0] && previewFile(e.target.files[0]));
['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
dz.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) previewFile(f); });

// The file currently in the mapping wizard, whatever its origin:
//   { source: 'local',       file,   filename, headers, rows, suggested }
//   { source: 'gdrive',      fileId, filename, ... }
//   { source: 'gdrive_link', url,    filename, ... }
// Like the server, this stays stateless between the two wizard steps — confirming
// re-sends the file (or re-fetches it from Drive) rather than caching a parse.
let importState = null;

function colOptionsHtml(headers, selected, allowNone) {
  const opts = headers.map((h) =>
    `<option value="${escapeHtml(h)}" ${h === selected ? 'selected' : ''}>${escapeHtml(h)}</option>`);
  if (allowNone) opts.unshift(`<option value="" ${!selected ? 'selected' : ''}>(none)</option>`);
  return opts.join('');
}

function renderMappingPreview() {
  const { headers, rows } = importState;
  $('#mapPreviewTable').querySelector('thead').innerHTML =
    `<tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr>`;
  $('#mapPreviewTable').querySelector('tbody').innerHTML = rows.map((row) =>
    `<tr>${headers.map((h) => `<td>${escapeHtml(row[h] ?? '')}</td>`).join('')}</tr>`).join('');
}

function previewFile(file) {
  return runPreview('/api/import/preview', (() => {
    const fd = new FormData();
    fd.append('file', file);
    return { method: 'POST', body: fd };
  })(), { source: 'local', file, filename: file.name });
}

// Wizard step 1 for every source: fetch the preview, then populate the same mapping
// panel. `origin` carries whatever step 2 will need to re-send the file; `onError`
// lets each source report failures next to its own controls.
async function runPreview(url, opts, origin, onError) {
  const box = $('#importResult');
  box.innerHTML = '';
  $('#mappingPanel').classList.add('hidden');
  box.innerHTML = '<p class="muted">Reading file…</p>';
  try {
    const res = await api(url, opts);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    box.innerHTML = '';
    importState = { ...origin, filename: data.filename || origin.filename,
                    headers: data.headers, rows: data.rows, suggested: data.suggested };

    // allowNone=true for required columns too: when nothing was auto-detected we must
    // NOT silently default the <select> to the first CSV column (that previously caused
    // e.g. a date column to get imported as the amount column). Force an explicit choice.
    $('#mapDateCol').innerHTML = '<option value="">(choose a column)</option>' + colOptionsHtml(data.headers, data.suggested.dateCol, false);
    $('#mapDateCol').value = data.suggested.dateCol || '';
    $('#mapDescCol').innerHTML = '<option value="">(none)</option>' + colOptionsHtml(data.headers, data.suggested.descCol, false);
    $('#mapDescCol').value = data.suggested.descCol || '';
    $('#mapAmountCol').innerHTML = '<option value="">(choose a column)</option>' + colOptionsHtml(data.headers, data.suggested.amountCol, false);
    $('#mapAmountCol').value = data.suggested.amountCol || '';

    renderMappingPreview();
    $('#mappingError').classList.add('hidden');
    $('#mappingPanel').classList.remove('hidden');
  } catch (err) {
    box.innerHTML = '';
    if (onError) onError(err.message);
    else box.innerHTML = `<p class="err">✗ ${escapeHtml(err.message)}</p>`;
  } finally {
    $('#fileInput').value = '';
  }
}

$('#mappingCancelBtn').addEventListener('click', () => {
  importState = null;
  $('#mappingPanel').classList.add('hidden');
  $('#importResult').innerHTML = '';
});

$('#mappingConfirmBtn').addEventListener('click', async () => {
  const err = $('#mappingError');
  err.classList.add('hidden');
  if (!$('#mapDateCol').value) { err.textContent = 'Choose a date column.'; err.classList.remove('hidden'); return; }
  if (!$('#mapAmountCol').value) { err.textContent = 'Choose an amount column.'; err.classList.remove('hidden'); return; }

  const mapping = {
    account_id: $('#accountSelect').value || '',
    date_col: $('#mapDateCol').value,
    desc_col: $('#mapDescCol').value,
    amount_col: $('#mapAmountCol').value,
  };

  // Local uploads re-send the file itself; Drive sources re-send the reference and let
  // the server fetch it again.
  let request;
  if (importState.source === 'local') {
    const fd = new FormData();
    fd.append('file', importState.file);
    for (const [k, v] of Object.entries(mapping)) if (v) fd.append(k, v);
    request = ['/api/import', { method: 'POST', body: fd }];
  } else {
    const body = { ...mapping };
    if (importState.source === 'gdrive') body.file_id = importState.fileId;
    else body.url = importState.url;
    request = ['/api/drive/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }];
  }

  const box = $('#importResult');
  box.innerHTML = '<p class="muted">Importing…</p>';
  try {
    const res = await api(...request);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    box.innerHTML = `<p class="ok">✓ Imported ${data.imported} transactions
      (${data.skipped} duplicates skipped${data.failed ? `, ${data.failed} unparsed` : ''}).
      <a href="#" class="link" data-view="imports">View in Imports</a></p>`;
    $('#mappingPanel').classList.add('hidden');
    importState = null;
    await loadMonths(); await loadDashboard();
  } catch (e) {
    box.innerHTML = '';
    err.textContent = e.message;
    err.classList.remove('hidden');
  }
});

// ---------- Google Drive source ----------
let driveStatus = { enabled: false, connected: false };

async function loadDriveStatus() {
  try {
    driveStatus = await api('/api/drive/status').then((r) => r.json());
  } catch { return; }
  // The paste-a-link box needs no server config, so it stays visible either way.
  $('#driveConnectBox').classList.toggle('hidden', !driveStatus.enabled || driveStatus.connected);
  $('#driveBrowseBox').classList.toggle('hidden', !driveStatus.connected);
  $('#driveLinkHint').textContent = driveStatus.connected
    ? 'Or paste a share link to a file that isn’t in your own Drive.'
    : 'Paste a Google Drive share link to a CSV file. The file must be shared as “Anyone with the link”.';
  if (driveStatus.connected) {
    $('#driveEmail').textContent = driveStatus.email || 'your Google account';
    loadDriveFiles();
  }
}

async function loadDriveFiles() {
  const tbody = $('#driveFilesTable').querySelector('tbody');
  tbody.innerHTML = `<tr><td class="loading-row" colspan="3"><span class="spinner"></span>Loading…</td></tr>`;
  const q = $('#driveSearch').value.trim();
  const res = await api('/api/drive/files' + (q ? `?q=${encodeURIComponent(q)}` : ''));
  const data = await res.json();
  if (!res.ok) {
    tbody.innerHTML = '';
    driveError(data.error || 'Could not list your Drive files.');
    return;
  }
  tbody.innerHTML = data.map((f) => `
    <tr>
      <td data-label="Name">${escapeHtml(f.name)}</td>
      <td class="muted" data-label="Modified">${new Date(f.modifiedTime).toLocaleDateString()}</td>
      <td class="right"><button class="link drive-pick" data-id="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name)}">Use this file</button></td>
    </tr>`).join('') || `<tr><td colspan="3" class="table-empty">No CSV files found in your Drive</td></tr>`;
}

function driveError(msg) {
  const el = $('#driveError');
  el.textContent = msg;
  el.classList.toggle('hidden', !msg);
}

function previewDrive(origin, body) {
  driveError('');
  return runPreview('/api/drive/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, origin, driveError);
}

$('#driveConnectBtn').addEventListener('click', () => { window.location.href = '/api/drive/connect'; });

$('#driveDisconnectBtn').addEventListener('click', async () => {
  if (!await confirmAction('Disconnect Google Drive from cashbud?')) return;
  await api('/api/drive/connection', { method: 'DELETE' });
  showToast('Google Drive disconnected.');
  loadDriveStatus();
});

$('#driveRefreshBtn').addEventListener('click', () => loadDriveFiles());
$('#driveSearch').addEventListener('input', debounce(() => loadDriveFiles(), 350));

$('#driveFilesTable').addEventListener('click', (e) => {
  const btn = e.target.closest('.drive-pick');
  if (!btn) return;
  previewDrive({ source: 'gdrive', fileId: btn.dataset.id, filename: btn.dataset.name },
    { file_id: btn.dataset.id });
});

$('#driveLinkBtn').addEventListener('click', () => {
  const url = $('#driveLinkInput').value.trim();
  if (!url) { driveError('Paste a Google Drive link first.'); return; }
  previewDrive({ source: 'gdrive_link', url, filename: 'Drive file' }, { url });
});

// ---------- Imports log ----------
const SOURCE_LABELS = { local: '💻 Local', gdrive: '☁️ Drive', gdrive_link: '🔗 Drive link' };
const KIND_LABELS = { statement: 'Bank statement', receipt: 'Receipt' };

async function loadImportsPage() {
  const tbody = $('#importLogTable').querySelector('tbody');
  tbody.innerHTML = `<tr><td class="loading-row" colspan="11"><span class="spinner"></span>Loading…</td></tr>`;
  const params = new URLSearchParams({
    kind: $('#importLogKind').value,
    source: $('#importLogSource').value,
    status: $('#importLogStatus').value,
  });
  if ($('#importLogSearch').value.trim()) params.set('q', $('#importLogSearch').value.trim());

  const rows = await api(`/api/imports?${params}`).then((r) => r.json());
  tbody.innerHTML = rows.map((r) => `
    <tr class="import-row" data-id="${r.id}" title="Click for details">
      <td class="muted" data-label="When">${r.created_at}</td>
      <td data-label="File">${escapeHtml(r.filename) || '(unknown)'}</td>
      <td data-label="Source"><span class="source-badge">${SOURCE_LABELS[r.source] || r.source}</span></td>
      <td data-label="Type">${KIND_LABELS[r.kind] || r.kind}</td>
      <td data-label="Account">${escapeHtml(r.account)}</td>
      <td class="right" data-label="Records">${r.total}</td>
      <td class="right" data-label="Imported">${r.imported}</td>
      <td class="right" data-label="Skipped">${r.skipped}</td>
      <td class="right" data-label="Failed">${r.failed}</td>
      <td data-label="Status"><span class="status-badge status-${r.status}">${r.status}</span></td>
      <td class="muted" data-label="By">${escapeHtml(r.user_email) || '—'}</td>
    </tr>`).join('') || `<tr><td colspan="11" class="table-empty">No imports yet</td></tr>`;
}

['#importLogKind', '#importLogSource', '#importLogStatus'].forEach((sel) =>
  $(sel).addEventListener('change', () => loadImportsPage()));
$('#importLogSearch').addEventListener('input', debounce(() => loadImportsPage(), 300));

// Clicking a row toggles a detail row underneath it with the mapping used and the
// per-row rejections the server recorded.
$('#importLogTable').addEventListener('click', async (e) => {
  const tr = e.target.closest('.import-row');
  if (!tr) return;
  const existing = tr.nextElementSibling;
  if (existing && existing.classList.contains('import-detail')) { existing.remove(); return; }
  $$('.import-detail').forEach((el) => el.remove());

  const detail = document.createElement('tr');
  detail.className = 'import-detail';
  detail.innerHTML = `<td colspan="11"><span class="spinner"></span>Loading details…</td>`;
  tr.after(detail);

  const res = await api(`/api/imports/${tr.dataset.id}`);
  const d = await res.json();
  if (!res.ok) { detail.innerHTML = `<td colspan="11" class="err">${d.error}</td>`; return; }

  const parts = [];
  if (d.mapping) {
    const m = JSON.parse(d.mapping);
    parts.push(`<p><strong>Columns used</strong> — date: <code>${escapeHtml(m.dateCol)}</code>,
      description: <code>${escapeHtml(m.descCol) || '(none)'}</code>,
      amount: <code>${escapeHtml(m.amountCol)}</code></p>`);
  }
  if (d.source_ref) parts.push(`<p class="muted">Source: ${escapeHtml(d.source_ref)}</p>`);
  if (d.duration_ms != null) parts.push(`<p class="muted">Took ${(d.duration_ms / 1000).toFixed(2)}s</p>`);
  if (d.error) parts.push(`<p class="err">✗ ${escapeHtml(d.error)}</p>`);

  if (d.errors.length) {
    parts.push(`<table class="mini-table"><thead><tr><th>Row</th><th>Why it was skipped</th></tr></thead>
      <tbody>${d.errors.map((x) => `<tr>
        <td>${x.row_num ?? ''}</td><td>${escapeHtml(x.reason)}</td>
      </tr>`).join('')}</tbody></table>`);
    if (d.failed > d.errors.length) {
      parts.push(`<p class="muted">Showing the first ${d.errors.length} of ${d.failed} skipped rows.</p>`);
    }
  } else if (!d.error) {
    parts.push('<p class="muted">No errors recorded for this import.</p>');
  }

  detail.innerHTML = `<td colspan="11"><div class="import-detail-body">${parts.join('')}</div></td>`;
});

// ---------- Accounts ----------
async function loadBanks() {
  state.banks = await api('/api/banks').then((r) => r.json());
  $('#newAccountBank').innerHTML = '<option value="">Bank (optional)</option>' +
    state.banks.map((b) => `<option>${b}</option>`).join('');
}

async function loadAccounts() {
  tableLoading('#accountsTable', 3);
  const accounts = await api('/api/accounts').then((r) => r.json());
  const sel = $('#accountSelect');
  const prev = sel.value;
  sel.innerHTML = '<option value="">No account</option>' +
    accounts.map((a) => `<option value="${a.id}">${a.name}${a.bank ? ` — ${a.bank}` : ''}</option>`).join('');
  sel.value = accounts.some((a) => String(a.id) === prev) ? prev : '';

  const canEdit = currentUser.role !== 'viewer';
  $('#accountsTable').querySelector('tbody').innerHTML = accounts.map((a) => `
    <tr data-id="${a.id}">
      <td data-label="Name"><b>${a.name}</b></td>
      <td class="muted" data-label="Bank">${a.bank || '—'}</td>
      <td class="right" data-label="">${canEdit ? '<button class="del-btn del-account">×</button>' : ''}</td>
    </tr>`).join('') || '<tr><td class="table-empty" colspan="3">No accounts yet.</td></tr>';
}
$('#addAccountBtn').addEventListener('click', async () => {
  const name = $('#newAccountName').value.trim();
  const bank = $('#newAccountBank').value;
  const identifier = $('#newAccountIdentifier').value.trim();
  const err = $('#accountsError');
  err.classList.add('hidden');
  if (!name) return;
  const res = await api('/api/accounts', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, bank, identifier }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Could not add account.'; err.classList.remove('hidden'); return; }
  $('#newAccountName').value = '';
  $('#newAccountBank').value = '';
  $('#newAccountIdentifier').value = '';
  loadAccounts();
  showToast('Account added.');
});
$('#accountsTable').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('del-account')) return;
  if (!await confirmAction('Delete this account? Past transactions keep their account label.')) return;
  const tr = e.target.closest('tr');
  await api(`/api/accounts/${tr.dataset.id}`, { method: 'DELETE' });
  loadAccounts();
  showToast('Account deleted.');
});

// ---------- Rules ----------
async function loadRules() {
  tableLoading('#rulesTable', 3);
  const rules = await api('/api/rules').then((r) => r.json());
  const canEdit = currentUser.role !== 'viewer';
  $('#rulesTable').querySelector('tbody').innerHTML = rules.map((r) => `
    <tr data-id="${r.id}"><td data-label="Keyword"><b>${r.keyword}</b></td>
    <td data-label="Category"><span class="cat-dot" style="background:${colorFor(r.category)}"></span>${r.category}</td>
    <td class="right" data-label="">${canEdit ? '<button class="del-btn del-rule">×</button>' : ''}</td></tr>`).join('')
    || '<tr><td class="table-empty" colspan="3">No custom rules yet.</td></tr>';
}
$('#addRuleBtn').addEventListener('click', async () => {
  const keyword = $('#ruleKeyword').value.trim();
  const category = $('#ruleCategory').value;
  const apply = $('#ruleApply').checked;
  if (!keyword) return;
  const res = await api('/api/rules', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword, category, apply }) });
  const data = await res.json();
  $('#ruleKeyword').value = '';
  loadRules();
  if (data.updated) { loadDashboard(); }
  showToast(data.updated ? `Rule added, ${data.updated} transaction${data.updated === 1 ? '' : 's'} updated.` : 'Rule added.');
});
$('#rulesTable').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('del-rule')) return;
  if (!await confirmAction('Delete this rule?')) return;
  const tr = e.target.closest('tr');
  await api(`/api/rules/${tr.dataset.id}`, { method: 'DELETE' });
  tr.remove();
  showToast('Rule deleted.');
});

// ---------- Budgets ----------
const PERIOD_LABELS = { weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly' };

async function loadBudgets() {
  tableLoading('#budgetsTable', 5);
  const budgets = await api('/api/budgets').then((r) => r.json());
  $('#budgetsTable').querySelector('tbody').innerHTML = budgets.map((b) => {
    const barClass = b.pct >= 1 ? 'over' : b.pct >= 0.8 ? 'warn' : '';
    const limitLabel = b.amount_type === 'percent_income' ? `${b.amount}% of income` : fmt(b.amount);
    return `<tr data-id="${b.id}">
      <td data-label="Category"><span class="cat-dot" style="background:${colorFor(b.category)}"></span>${b.category}</td>
      <td data-label="Period">${PERIOD_LABELS[b.period]}</td>
      <td data-label="Limit">${limitLabel}</td>
      <td data-label="Spent">${fmt(b.spend)} / ${fmt(b.effective_amount)}
        <div class="budget-bar"><div class="budget-bar-fill ${barClass}" style="width:${Math.min(b.pct * 100, 100)}%"></div></div>
      </td>
      <td class="right" data-label=""><button class="del-btn del-budget">×</button></td>
    </tr>`;
  }).join('') || '<tr><td class="table-empty" colspan="5">No budgets yet.</td></tr>';
}
$('#addBudgetBtn').addEventListener('click', async () => {
  const err = $('#budgetsError');
  err.classList.add('hidden');
  const category = $('#budgetCategory').value;
  const period = $('#budgetPeriod').value;
  const amount_type = $('#budgetAmountType').value;
  const amount = parseFloat($('#budgetAmount').value);
  if (!Number.isFinite(amount) || amount <= 0) {
    err.textContent = 'Enter a valid amount.'; err.classList.remove('hidden'); return;
  }
  const res = await api('/api/budgets', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category, period, amount_type, amount }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Could not add budget.'; err.classList.remove('hidden'); return; }
  $('#budgetAmount').value = '';
  loadBudgets();
  showToast('Budget added.');
});
$('#budgetsTable').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('del-budget')) return;
  if (!await confirmAction('Delete this budget?')) return;
  const tr = e.target.closest('tr');
  await api(`/api/budgets/${tr.dataset.id}`, { method: 'DELETE' });
  tr.remove();
  showToast('Budget deleted.');
});

// ---------- Purchases ----------
let reviewState = null; // { items, rawText, sourceType } for the extraction currently under review

function itemRowHtml(item, idx) {
  const catOpts = state.purchaseCategories.map((c) => `<option ${c === item.category ? 'selected' : ''}>${c}</option>`).join('');
  return `<tr data-idx="${idx}">
    <td data-label="Description"><input type="text" class="item-desc" value="${(item.description || '').replace(/"/g, '&quot;')}" /></td>
    <td data-label="Category"><select class="item-cat">${catOpts}</select></td>
    <td class="right" data-label="Qty"><input type="number" step="1" min="1" class="item-qty" value="${item.quantity || 1}" style="width:56px;text-align:right" /></td>
    <td class="right" data-label="Price"><input type="number" step="0.01" class="item-price" value="${item.price}" style="width:80px;text-align:right" /></td>
    <td class="right" data-label=""><button class="del-btn del-item">×</button></td>
  </tr>`;
}
function renderReviewItems() {
  $('#reviewItemsTable').querySelector('tbody').innerHTML =
    reviewState.items.map((it, idx) => itemRowHtml(it, idx)).join('') ||
    '<tr><td class="table-empty" colspan="5">No items detected — add them manually.</td></tr>';
}
function syncReviewItemsFromDom() {
  // Reads the review table's live DOM state back into reviewState.items so
  // in-progress edits survive re-rendering when a row is added or removed.
  $$('#reviewItemsTable tbody tr[data-idx]').forEach((tr) => {
    const idx = Number(tr.dataset.idx);
    reviewState.items[idx] = {
      description: tr.querySelector('.item-desc').value,
      category: tr.querySelector('.item-cat').value,
      price: parseFloat(tr.querySelector('.item-price').value) || 0,
      quantity: parseInt(tr.querySelector('.item-qty').value, 10) || 1,
    };
  });
}

const receiptDz = $('#receiptDropzone');
$('#receiptBrowseBtn').addEventListener('click', () => $('#receiptFileInput').click());
$('#receiptFileInput').addEventListener('change', (e) => { enqueueReceipts(e.target.files); e.target.value = ''; });
['dragover', 'dragenter'].forEach((ev) => receiptDz.addEventListener(ev, (e) => { e.preventDefault(); receiptDz.classList.add('drag'); }));
['dragleave', 'drop'].forEach((ev) => receiptDz.addEventListener(ev, (e) => { e.preventDefault(); receiptDz.classList.remove('drag'); }));
receiptDz.addEventListener('drop', (e) => enqueueReceipts(e.dataTransfer.files));

// Multiple receipts can be dropped/selected at once. They're OCR'd and
// reviewed one at a time — receiptQueue holds files not yet started.
// receiptBusy guards against two overlapping runReceiptQueue() loops (one
// already running, or one paused waiting on the review panel); dropping
// more files while a batch is mid-flight just appends to the queue.
let receiptQueue = [];
let receiptQueueTotal = 0;
let receiptBusy = false;

function enqueueReceipts(files) {
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return;
  if (!receiptQueue.length && !receiptBusy) receiptQueueTotal = 0; // starting a fresh batch
  receiptQueue.push(...list);
  receiptQueueTotal += list.length;
  runReceiptQueue();
}

// Advances through receiptQueue, extracting each file in turn. Stops (but
// leaves receiptBusy true) once a file successfully reaches the review
// panel, since that needs the user's input before continuing; a failed
// extraction is skipped automatically. Called again by advanceReceiptQueue()
// once the current review is saved or discarded.
async function runReceiptQueue() {
  if (receiptBusy) return;
  receiptBusy = true;
  while (receiptQueue.length) {
    const ok = await extractReceipt(receiptQueue.shift());
    if (ok) return;
  }
  receiptBusy = false;
  receiptQueueTotal = 0;
}
function advanceReceiptQueue() {
  receiptBusy = false;
  runReceiptQueue();
}

async function extractReceipt(file) {
  const position = receiptQueueTotal - receiptQueue.length;
  const err = $('#receiptError');
  err.classList.add('hidden');
  $('#receiptExtractingLabel').textContent = receiptQueueTotal > 1
    ? `Reading receipt ${position} of ${receiptQueueTotal} (${file.name})… this can take up to a minute for photos.`
    : 'Reading receipt… this can take up to a minute for photos.';
  $('#receiptExtracting').classList.remove('hidden');
  $('#receiptReviewPanel').classList.add('hidden');
  const fd = new FormData();
  fd.append('file', file);
  try {
    const res = await api('/api/purchases/extract', { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    reviewState = { items: data.items, rawText: data.rawText, sourceType: data.sourceType, filename: file.name };
    $('#reviewShopName').value = data.shopName || '';
    $('#reviewDate').value = data.date || '';
    $('#reviewTotal').value = data.total ?? '';
    $('#receiptQueueProgress').textContent = `Receipt ${position} of ${receiptQueueTotal}`;
    $('#receiptQueueProgress').classList.toggle('hidden', receiptQueueTotal <= 1);
    $('#receiptSourceNote').textContent = data.sourceType === 'pdf-text'
      ? 'Read directly from the PDF’s text layer.' : 'Read using OCR — double-check the numbers below.';
    renderReviewItems();
    $('#reviewRawText').textContent = data.rawText || '';
    $('#reviewRawTextDetails').classList.toggle('hidden', !data.rawText);
    $('#receiptReviewPanel').classList.remove('hidden');
    return true;
  } catch (e) {
    err.textContent = receiptQueueTotal > 1 ? `${file.name}: ${e.message}` : e.message;
    err.classList.remove('hidden');
    if (receiptQueueTotal > 1) showToast(`${file.name}: ${e.message}`, 'error');
    return false;
  } finally {
    $('#receiptExtracting').classList.add('hidden');
  }
}

$('#reviewAddItemBtn').addEventListener('click', () => {
  syncReviewItemsFromDom();
  reviewState.items.push({ description: '', category: 'Uncategorized', price: 0, quantity: 1 });
  renderReviewItems();
});
$('#reviewItemsTable').addEventListener('click', (e) => {
  if (!e.target.classList.contains('del-item')) return;
  syncReviewItemsFromDom();
  const idx = Number(e.target.closest('tr').dataset.idx);
  reviewState.items.splice(idx, 1);
  renderReviewItems();
});
$('#reviewCancelBtn').addEventListener('click', () => {
  reviewState = null;
  $('#receiptReviewPanel').classList.add('hidden');
  advanceReceiptQueue();
});
$('#reviewSaveBtn').addEventListener('click', async () => {
  syncReviewItemsFromDom();
  const err = $('#reviewError');
  err.classList.add('hidden');
  const shop_name = $('#reviewShopName').value.trim();
  if (!shop_name) { err.textContent = 'Shop name is required.'; err.classList.remove('hidden'); return; }
  if (!reviewState.items.length) { err.textContent = 'Add at least one item.'; err.classList.remove('hidden'); return; }
  const body = {
    shop_name,
    date: $('#reviewDate').value || null,
    total: $('#reviewTotal').value ? parseFloat($('#reviewTotal').value) : null,
    items: reviewState.items,
    raw_text: reviewState.rawText,
    source_type: reviewState.sourceType,
    filename: reviewState.filename,
  };
  const res = await api('/api/purchases', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Could not save purchase.'; err.classList.remove('hidden'); return; }
  reviewState = null;
  $('#receiptReviewPanel').classList.add('hidden');
  loadPurchases();
  showToast('Purchase saved.');
  advanceReceiptQueue();
});

async function loadPurchases() {
  tableLoading('#purchasesTable', 4);
  const purchases = await api('/api/purchases').then((r) => r.json());
  const canEdit = currentUser.role !== 'viewer';
  $('#purchasesTable').querySelector('tbody').innerHTML = purchases.map((p) => `
    <tr data-id="${p.id}">
      <td data-label="Shop"><b>${p.shop_name || '(unnamed)'}</b></td>
      <td class="muted" data-label="Date">${p.date || '—'}</td>
      <td data-label="Total">${fmt(p.computed_total)}</td>
      <td class="right" data-label="">
        <button class="link view-purchase">${p.item_count} item${p.item_count === 1 ? '' : 's'}</button>
        ${canEdit ? '<button class="del-btn del-purchase" title="Delete">×</button>' : ''}
      </td>
    </tr>`).join('') || '<tr><td class="table-empty" colspan="4">No purchases yet.</td></tr>';
}

$('#purchasesTable').addEventListener('click', async (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  if (e.target.classList.contains('view-purchase')) return openPurchaseDetail(tr.dataset.id);
  if (e.target.classList.contains('del-purchase')) {
    if (!await confirmAction('Delete this purchase and all its items?')) return;
    await api(`/api/purchases/${tr.dataset.id}`, { method: 'DELETE' });
    tr.remove();
    showToast('Purchase deleted.');
  }
});

let detailPurchaseId = null;
async function openPurchaseDetail(id) {
  detailPurchaseId = id;
  const purchase = await api(`/api/purchases/${id}`).then((r) => r.json());
  $('#detailShopName').value = purchase.shop_name || '';
  $('#detailDate').value = purchase.date || '';
  renderDetailItems(purchase.items);
  $('#detailError').classList.add('hidden');
  $('#purchaseDetailOverlay').classList.remove('hidden');
}
function renderDetailItems(items) {
  const canEdit = currentUser.role !== 'viewer';
  const catOpts = (sel) => state.purchaseCategories.map((c) => `<option ${c === sel ? 'selected' : ''}>${c}</option>`).join('');
  $('#detailItemsTable').querySelector('tbody').innerHTML = items.map((it) => `
    <tr data-id="${it.id}">
      <td data-label="Description">${it.description}</td>
      <td data-label="Category">${canEdit ? `<select class="detail-cat-select">${catOpts(it.category)}</select>` : it.category}</td>
      <td class="right" data-label="Qty">${canEdit
        ? `<input type="number" step="1" min="1" class="detail-qty-input" value="${it.quantity}" style="width:56px;text-align:right" />`
        : it.quantity}</td>
      <td class="right" data-label="Price">${fmt(it.price)}</td>
      <td class="right" data-label="Total">${fmt(it.price * it.quantity)}</td>
      <td class="right" data-label="">${canEdit ? '<button class="del-btn del-detail-item">×</button>' : ''}</td>
    </tr>`).join('') || '<tr><td class="table-empty" colspan="6">No items.</td></tr>';
}
$('#detailItemsTable').addEventListener('change', async (e) => {
  const tr = e.target.closest('tr');
  if (e.target.classList.contains('detail-cat-select')) {
    await api(`/api/purchases/${detailPurchaseId}/items/${tr.dataset.id}`, { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category: e.target.value }) });
    showToast('Item category updated.');
  } else if (e.target.classList.contains('detail-qty-input')) {
    const quantity = Math.max(1, parseInt(e.target.value, 10) || 1);
    e.target.value = quantity;
    await api(`/api/purchases/${detailPurchaseId}/items/${tr.dataset.id}`, { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ quantity }) });
    const purchase = await api(`/api/purchases/${detailPurchaseId}`).then((r) => r.json());
    renderDetailItems(purchase.items);
    showToast('Item quantity updated.');
  }
});
$('#detailItemsTable').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('del-detail-item')) return;
  const tr = e.target.closest('tr');
  await api(`/api/purchases/${detailPurchaseId}/items/${tr.dataset.id}`, { method: 'DELETE' });
  tr.remove();
});
$('#detailAddItemBtn').addEventListener('click', async () => {
  const description = $('#detailNewItemDesc').value.trim();
  const price = parseFloat($('#detailNewItemPrice').value) || 0;
  const err = $('#detailError');
  err.classList.add('hidden');
  if (!description) return;
  const res = await api(`/api/purchases/${detailPurchaseId}/items`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ description, price, category: 'Uncategorized' }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Could not add item.'; err.classList.remove('hidden'); return; }
  $('#detailNewItemDesc').value = '';
  $('#detailNewItemPrice').value = '';
  const purchase = await api(`/api/purchases/${detailPurchaseId}`).then((r) => r.json());
  renderDetailItems(purchase.items);
});
$('#detailShopName').addEventListener('blur', async () => {
  if (!detailPurchaseId) return;
  await api(`/api/purchases/${detailPurchaseId}`, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shop_name: $('#detailShopName').value.trim() }) });
});
$('#detailDate').addEventListener('change', async () => {
  if (!detailPurchaseId) return;
  await api(`/api/purchases/${detailPurchaseId}`, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: $('#detailDate').value || null }) });
});
$('#detailCloseBtn').addEventListener('click', () => {
  $('#purchaseDetailOverlay').classList.add('hidden');
  loadPurchases();
});

// ---------- Users (admin only) ----------
async function loadUsers() {
  tableLoading('#usersTable', 3);
  const res = await api('/api/users');
  const users = await res.json();
  $('#usersTable').querySelector('tbody').innerHTML = users.map((u) => `
    <tr data-id="${u.id}">
      <td data-label="User">
        <div class="avatar-row">
          ${avatarHtml(u, 'sm')}
          <div>
            <input type="text" class="name-input" value="${[u.first_name, u.last_name].filter(Boolean).join(' ')}" placeholder="Name" />
            <div class="muted" style="font-size:12px">${u.email}${u.id === currentUser.id ? ' (you)' : ''}</div>
          </div>
        </div>
      </td>
      <td data-label="Role">
        <select class="role-select" ${u.id === currentUser.id ? 'disabled' : ''}>
          ${['viewer', 'editor', 'admin'].map((r) => `<option value="${r}" ${r === u.role ? 'selected' : ''}>${r}</option>`).join('')}
        </select>
      </td>
      <td class="right" data-label="">
        <button class="link reset-pw">Reset password</button>
        ${u.id === currentUser.id ? '' : '<button class="del-btn del-user" title="Delete">×</button>'}
      </td>
    </tr>`).join('') || '<tr><td class="table-empty" colspan="3">No users yet.</td></tr>';
}

$('#addUserBtn').addEventListener('click', async () => {
  const email = $('#newUserEmail').value.trim();
  const password = $('#newUserPassword').value;
  const role = $('#newUserRole').value;
  const err = $('#usersError');
  err.classList.add('hidden');
  if (!email || !password) return;
  const res = await api('/api/users', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password, role }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Could not add user.'; err.classList.remove('hidden'); return; }
  $('#newUserEmail').value = '';
  $('#newUserPassword').value = '';
  loadUsers();
  showToast('User added.');
});

$('#usersTable').addEventListener('change', async (e) => {
  if (!e.target.classList.contains('role-select')) return;
  const tr = e.target.closest('tr');
  const err = $('#usersError');
  err.classList.add('hidden');
  const res = await api(`/api/users/${tr.dataset.id}`, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: e.target.value }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Could not change role.'; err.classList.remove('hidden'); loadUsers(); return; }
  showToast('Role updated.');
});

$('#usersTable').addEventListener('blur', async (e) => {
  if (!e.target.classList.contains('name-input')) return;
  const tr = e.target.closest('tr');
  const [first_name, ...rest] = e.target.value.trim().split(/\s+/);
  const last_name = rest.join(' ');
  await api(`/api/users/${tr.dataset.id}`, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ first_name: first_name || '', last_name }) });
  showToast('Name updated.');
}, true);

$('#usersTable').addEventListener('click', async (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  const err = $('#usersError');
  err.classList.add('hidden');

  if (e.target.classList.contains('reset-pw')) {
    const password = prompt('New password (min 8 characters):');
    if (!password) return;
    const res = await api(`/api/users/${tr.dataset.id}`, { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const data = await res.json();
    if (!res.ok) { err.textContent = data.error || 'Could not reset password.'; err.classList.remove('hidden'); return; }
    showToast('Password reset.');
    return;
  }

  if (e.target.classList.contains('del-user')) {
    if (!await confirmAction('Delete this user? They will lose access immediately.')) return;
    const res = await api(`/api/users/${tr.dataset.id}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) { err.textContent = data.error || 'Could not delete user.'; err.classList.remove('hidden'); return; }
    tr.remove();
    showToast('User deleted.');
  }
});

// ---------- Privacy mode ----------
// cashbud's core identity is confidentiality, so privacy defaults ON for
// first-time visitors (an explicit choice persists either way), and amounts
// auto-blur whenever the tab isn't in front of the user — e.g. switching
// apps or windows — regardless of the manual toggle, restoring on return.
function applyPrivacyMode(on) {
  document.body.classList.toggle('privacy', on);
  const btn = $('#privacyToggle');
  btn.textContent = on ? '🔒' : '🔓';
  btn.classList.toggle('active', on);
  btn.title = on ? 'Privacy mode on — click to show amounts' : 'Privacy mode off — click to blur amounts';
}
$('#privacyToggle').addEventListener('click', () => {
  const on = !document.body.classList.contains('privacy');
  localStorage.setItem('cashbud_privacy', on ? '1' : '0');
  applyPrivacyMode(on);
});
const privacyStored = localStorage.getItem('cashbud_privacy');
applyPrivacyMode(privacyStored === null ? true : privacyStored === '1');

document.addEventListener('visibilitychange', () => {
  if (document.hidden) document.body.classList.add('privacy');
  else applyPrivacyMode(localStorage.getItem('cashbud_privacy') !== '0');
});
window.addEventListener('blur', () => document.body.classList.add('privacy'));
window.addEventListener('focus', () => applyPrivacyMode(localStorage.getItem('cashbud_privacy') !== '0'));

// ---------- Utils ----------
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// ---------- Init ----------
async function bootApp() {
  state.categories = await api('/api/categories').then((r) => r.json());
  state.purchaseCategories = await api('/api/purchase-categories').then((r) => r.json());
  const catOpts = state.categories.map((c) => `<option>${c}</option>`).join('');
  $('#txCategory').innerHTML = '<option value="all">All categories</option>' + catOpts;
  $('#ruleCategory').innerHTML = catOpts;
  $('#budgetCategory').innerHTML = '<option value="All">All categories</option>' + catOpts;
  await loadBanks();
  await loadMonths();
  await loadDashboard();
}
checkAuth();
