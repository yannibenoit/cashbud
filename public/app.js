const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const CAT_COLORS = {
  Groceries: '#34d399', Dining: '#f59e0b', Transport: '#60a5fa', Shopping: '#a78bfa',
  Housing: '#f472b6', Utilities: '#22d3ee', Subscriptions: '#fb7185', Health: '#4ade80',
  Income: '#2dd4bf', Transfers: '#94a3b8', Entertainment: '#e879f9', Uncategorized: '#6b7280',
};
const colorFor = (c) => CAT_COLORS[c] || '#' + (Math.abs(hash(c)) % 0xffffff).toString(16).padStart(6, '0');
function hash(s) { let h = 0; for (const ch of s) h = (h << 5) - h + ch.charCodeAt(0) | 0; return h; }

const fmt = (n) => new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(n || 0);
const fmtMonth = (m) => m === 'all' ? 'All time'
  : new Date(m + '-01').toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

let state = { month: 'all', categories: [] };
let charts = {};
let currentUser = null;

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

// ---------- Auth flow ----------
function showAuthOverlay(view) {
  $('#appRoot').classList.add('hidden');
  $('#authOverlay').classList.remove('hidden');
  $('#setupView').classList.toggle('hidden', view !== 'setup');
  $('#loginView').classList.toggle('hidden', view !== 'login');
}

async function checkAuth() {
  const data = await fetch('/api/me').then((r) => r.json());
  if (data.needsSetup) { showAuthOverlay('setup'); return; }
  if (!data.authenticated) { showAuthOverlay('login'); return; }
  currentUser = data.user;
  $('#authOverlay').classList.add('hidden');
  $('#appRoot').classList.remove('hidden');
  applyRoleUI();
  await bootApp();
}

function applyRoleUI() {
  $('#meLabel').innerHTML = `${currentUser.email} <span class="role-badge">${currentUser.role}</span>`;
  $('#usersTab').hidden = currentUser.role !== 'admin';
  $('.tab[data-view="import"]').hidden = currentUser.role === 'viewer';
  $('#ruleFormPanel').classList.toggle('hidden', currentUser.role === 'viewer');
}

$('#setupBtn').addEventListener('click', async () => {
  const email = $('#setupEmail').value.trim();
  const password = $('#setupPassword').value;
  const confirm = $('#setupPasswordConfirm').value;
  const err = $('#setupError');
  err.classList.add('hidden');
  if (!email || !password) { err.textContent = 'Email and password are required.'; err.classList.remove('hidden'); return; }
  if (password !== confirm) { err.textContent = 'Passwords do not match.'; err.classList.remove('hidden'); return; }
  const res = await fetch('/api/auth/setup', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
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

// ---------- Navigation ----------
function switchView(view) {
  if (view === 'import' && currentUser.role === 'viewer') view = 'dashboard';
  if (view === 'users' && currentUser.role !== 'admin') view = 'dashboard';
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  if (view === 'transactions') loadTransactions();
  if (view === 'rules') loadRules();
  if (view === 'users') loadUsers();
}
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-view]');
  if (el) { e.preventDefault(); switchView(el.dataset.view); }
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
      plugins: { legend: { position: 'right', labels: { color: '#e6e9ef', boxWidth: 12, padding: 10 } },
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
        { label: 'Income', data: trend.map((t) => t.income), backgroundColor: '#34d399' },
        { label: 'Expenses', data: trend.map((t) => t.expenses), backgroundColor: '#f87171' },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { labels: { color: '#e6e9ef' } },
        tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.raw)}` } } },
      scales: {
        x: { ticks: { color: '#8b93a3' }, grid: { display: false } },
        y: { ticks: { color: '#8b93a3', callback: (v) => fmt(v) }, grid: { color: '#2a2f3a' } },
      },
    },
  });
}

function renderCategoryTable(byCat, totalExp) {
  $('#categoryTable').querySelector('tbody').innerHTML = byCat.map((c) => {
    const pct = totalExp ? Math.round((c.total / totalExp) * 100) : 0;
    return `<tr>
      <td><span class="cat-dot" style="background:${colorFor(c.category)}"></span>${c.category}</td>
      <td class="muted">${pct}%</td>
      <td>${fmt(c.total)}</td></tr>`;
  }).join('') || '<tr><td class="muted">No expenses</td></tr>';
}

function renderMerchantTable(merchants) {
  $('#merchantTable').querySelector('tbody').innerHTML = merchants.map((m) => `
    <tr><td title="${m.description}">${trunc(m.description, 32)}</td>
    <td class="muted">${m.count}×</td><td>${fmt(m.total)}</td></tr>`).join('')
    || '<tr><td class="muted">No expenses</td></tr>';
}
const trunc = (s, n) => s.length > n ? s.slice(0, n) + '…' : s;

// ---------- Transactions ----------
async function loadTransactions() {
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
      <td class="muted">${t.date}</td>
      <td title="${t.description}">${trunc(t.description, 48)}</td>
      <td>${canEdit ? `<select class="cat-select">${opts(t.category)}</select>` : t.category}</td>
      <td class="right ${t.amount < 0 ? 'amt-neg' : 'amt-pos'}">${fmt(t.amount)}</td>
      <td class="right">${canEdit ? '<button class="del-btn" title="Delete">×</button>' : ''}</td>
    </tr>`).join('') || `<tr><td colspan="5" class="muted" style="padding:24px;text-align:center">No transactions</td></tr>`;
}
$('#txSearch').addEventListener('input', debounce(loadTransactions, 250));
$('#txCategory').addEventListener('change', loadTransactions);
$('#txBody').addEventListener('change', async (e) => {
  if (!e.target.classList.contains('cat-select')) return;
  const id = e.target.closest('tr').dataset.id;
  await api(`/api/transactions/${id}`, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category: e.target.value }) });
  loadDashboard();
});
$('#txBody').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('del-btn')) return;
  const tr = e.target.closest('tr');
  await api(`/api/transactions/${tr.dataset.id}`, { method: 'DELETE' });
  tr.remove();
  loadDashboard(); loadMonths();
});

// ---------- Import ----------
const dz = $('#dropzone');
$('#browseBtn').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', (e) => e.target.files[0] && uploadFile(e.target.files[0]));
['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
dz.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) uploadFile(f); });

async function uploadFile(file) {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('account', $('#accountInput').value.trim());
  const box = $('#importResult');
  box.innerHTML = '<p class="muted">Importing…</p>';
  try {
    const res = await api('/api/import', { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    box.innerHTML = `<p class="ok">✓ Imported ${data.imported} transactions
      (${data.skipped} duplicates skipped${data.failed ? `, ${data.failed} unparsed` : ''}).</p>
      <p class="muted">Detected columns → date: <b>${data.mapping.dateCol}</b>,
      description: <b>${data.mapping.descCol || 'n/a'}</b>,
      amount: <b>${data.mapping.amountCol || `${data.mapping.debitCol}/${data.mapping.creditCol}`}</b></p>`;
    await loadMonths(); await loadDashboard();
  } catch (err) {
    box.innerHTML = `<p class="err">✗ ${err.message}</p>`;
  }
}

// ---------- Rules ----------
async function loadRules() {
  const rules = await api('/api/rules').then((r) => r.json());
  const canEdit = currentUser.role !== 'viewer';
  $('#rulesTable').querySelector('tbody').innerHTML = rules.map((r) => `
    <tr data-id="${r.id}"><td><b>${r.keyword}</b></td>
    <td><span class="cat-dot" style="background:${colorFor(r.category)}"></span>${r.category}</td>
    <td class="right">${canEdit ? '<button class="del-btn del-rule">×</button>' : ''}</td></tr>`).join('')
    || '<tr><td class="muted">No custom rules yet.</td></tr>';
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
});
$('#rulesTable').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('del-rule')) return;
  const tr = e.target.closest('tr');
  await api(`/api/rules/${tr.dataset.id}`, { method: 'DELETE' });
  tr.remove();
});

// ---------- Users (admin only) ----------
async function loadUsers() {
  const res = await api('/api/users');
  const users = await res.json();
  $('#usersTable').querySelector('tbody').innerHTML = users.map((u) => `
    <tr data-id="${u.id}">
      <td>${u.email}${u.id === currentUser.id ? ' <span class="muted">(you)</span>' : ''}</td>
      <td>
        <select class="role-select" ${u.id === currentUser.id ? 'disabled' : ''}>
          ${['viewer', 'editor', 'admin'].map((r) => `<option value="${r}" ${r === u.role ? 'selected' : ''}>${r}</option>`).join('')}
        </select>
      </td>
      <td class="right">
        <button class="link reset-pw">Reset password</button>
        ${u.id === currentUser.id ? '' : '<button class="del-btn del-user" title="Delete">×</button>'}
      </td>
    </tr>`).join('') || '<tr><td class="muted">No users yet.</td></tr>';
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
});

$('#usersTable').addEventListener('change', async (e) => {
  if (!e.target.classList.contains('role-select')) return;
  const tr = e.target.closest('tr');
  const err = $('#usersError');
  err.classList.add('hidden');
  const res = await api(`/api/users/${tr.dataset.id}`, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: e.target.value }) });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Could not change role.'; err.classList.remove('hidden'); loadUsers(); }
});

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
    if (!res.ok) { err.textContent = data.error || 'Could not reset password.'; err.classList.remove('hidden'); }
    return;
  }

  if (e.target.classList.contains('del-user')) {
    const res = await api(`/api/users/${tr.dataset.id}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) { err.textContent = data.error || 'Could not delete user.'; err.classList.remove('hidden'); return; }
    tr.remove();
  }
});

// ---------- Utils ----------
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// ---------- Init ----------
async function bootApp() {
  state.categories = await api('/api/categories').then((r) => r.json());
  const catOpts = state.categories.map((c) => `<option>${c}</option>`).join('');
  $('#txCategory').innerHTML = '<option value="all">All categories</option>' + catOpts;
  $('#ruleCategory').innerHTML = catOpts;
  await loadMonths();
  await loadDashboard();
}
checkAuth();
