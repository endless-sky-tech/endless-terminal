const $ = id => document.getElementById(id);
const state = { csrf: '', view: 'overview', overview: null, device: { offset: 0, limit: 50, status: 'all', q: '' } };

const el = (tag, text, className) => { const node = document.createElement(tag); node.textContent = text; if (className) node.className = className; return node; };

const VIEW_META = {
  overview: ['总览', '设备接入与审批状态一览'],
  devices: ['设备管理', '已注册设备的连接与安全状态'],
  enrollment: ['入网审批', '入网策略、凭据签发与审批队列'],
  security: ['安全封禁', '封禁名单与预先封禁'],
  settings: ['系统设置', '管理员账号与安全'],
};
const STATUS_META = { online: ['在线', 'pill online'], offline: ['离线', 'pill offline'], banned: ['已封禁', 'pill banned'] };

async function api(path, method = 'GET', body) {
  const response = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(method !== 'GET' ? { 'X-CSRF-Token': state.csrf } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function message(text) {
  const node = el('div', text, 'toast');
  $('toasts').append(node);
  setTimeout(() => node.remove(), 2800);
}

function show(s) {
  $('auth').hidden = s === 'dashboard';
  $('dashboard').hidden = s !== 'dashboard';
  $('login-panel').hidden = s !== 'login';
  $('password-panel').hidden = s !== 'password';
  $('logout').hidden = s !== 'dashboard';
}

function switchView(view) {
  state.view = view;
  for (const node of document.querySelectorAll('.nav-item[data-view]')) node.classList.toggle('active', node.dataset.view === view);
  for (const section of document.querySelectorAll('.view')) section.hidden = section.id !== `view-${view}`;
  const [title, sub] = VIEW_META[view];
  $('view-title').textContent = title;
  $('view-sub').textContent = sub;
}

const fmtAbs = value => new Date(value).toLocaleString();
function fmtRel(value) {
  const diff = Date.now() - Date.parse(value);
  if (diff < 10e3) return '刚刚';
  if (diff < 60e3) return `${Math.floor(diff / 1e3)} 秒前`;
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`;
  return new Date(value).toLocaleDateString();
}
function fmtRemain(value) {
  const left = Date.parse(value) - Date.now();
  if (left <= 0) return '已过期';
  const minutes = Math.ceil(left / 60e3);
  if (minutes < 60) return `剩余 ${minutes} 分钟`;
  return `剩余 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

const statusOf = device => device.ban ? 'banned' : device.online ? 'online' : 'offline';
const lastActiveOf = device => device.lastHeartbeat || device.lastSeen || 0;

function setBadge(node, count) { node.hidden = !count; node.textContent = count; }

function renderKpis(data) {
  $('online-count').textContent = data.onlineDevices;
  $('history-count').textContent = data.historicalDevices;
  $('channel-count').textContent = data.activeChannels;
  $('online-ratio').textContent = `/ ${data.historicalDevices} 台已注册`;
  const pct = data.historicalDevices ? Math.round(data.onlineDevices / data.historicalDevices * 100) : 0;
  $('online-meter').style.width = `${Math.min(100, pct)}%`;
  const pending = data.enrollments.length;
  $('enrollment-count').textContent = pending;
  $('kpi-enrollments').classList.toggle('alert', pending > 0);
  setBadge($('nav-enrollments'), pending);
  setBadge($('nav-bans'), data.bannedDevices);
}

function renderDonut(data) {
  const counts = { online: data.onlineDevices, offline: data.offlineDevices, banned: data.bannedDevices };
  const total = data.historicalDevices;
  $('donut-total').textContent = total;
  const svg = $('status-donut');
  svg.replaceChildren();
  svg.append(svgEl('circle', { cx: 60, cy: 60, r: 48, fill: 'none', stroke: '#1d2d45', 'stroke-width': 14 }));
  const circumference = 2 * Math.PI * 48;
  const colors = { online: '#4cc38a', offline: '#51678a', banned: '#e5646c' };
  let offset = 0;
  for (const key of ['online', 'offline', 'banned']) {
    const count = counts[key];
    if (!count || !total) continue;
    const length = Math.min(1, count / total) * circumference;
    svg.append(svgEl('circle', { cx: 60, cy: 60, r: 48, fill: 'none', stroke: colors[key], 'stroke-width': 14, 'stroke-dasharray': `${Math.max(0, length - 2)} ${circumference - length + 2}`, 'stroke-dashoffset': String(-offset), transform: 'rotate(-90 60 60)' }));
    offset += length;
  }
  const legend = $('donut-legend');
  legend.replaceChildren();
  for (const [key, label] of [['online', '在线'], ['offline', '离线'], ['banned', '已封禁']]) {
    const item = el('li', '');
    const dot = document.createElement('i');
    dot.className = `dot ${key}`;
    item.append(dot, el('span', label), el('strong', String(counts[key])));
    legend.append(item);
  }
}

const svgEl = (tag, attrs) => { const node = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value); return node; };

function renderEnrollments(container, items, preview = false) {
  container.replaceChildren();
  if (!items.length) { container.append(el('p', '暂无待审批申请', 'empty')); return; }
  for (const item of items) {
    const row = el('article', '', 'item');
    const info = el('div', '', 'item-info');
    info.append(el('strong', item.name), el('code', item.deviceId));
    info.append(el('small', `配对码 ${item.pairingCode} · ${fmtRemain(item.expiresAt)} · ${fmtAbs(item.expiresAt)} 到期`));
    const actions = el('div', '', 'item-actions');
    for (const [label, action] of [['批准', 'approve'], ['拒绝', 'reject']]) {
      const button = el('button', label, action === 'reject' ? 'secondary' : '');
      button.onclick = async () => { try { await api(`/api/admin/enrollments/${item.requestId}/${action}`, 'POST'); message(`${label}成功`); await refreshCurrent(); } catch (error) { message(error.message); } };
      actions.append(button);
    }
    row.append(info, actions);
    container.append(row);
  }
  if (preview && items.length > 3) container.append(el('p', `还有 ${items.length - 3} 条待处理，点击右上角“查看全部”`, 'hint'));
}

function deviceRowCells(tr, device) {
  const deviceCell = el('td', '');
  const name = el('strong', device.name);
  const id = el('code', device.deviceId);
  id.style.display = 'block';
  deviceCell.append(name, id);
  tr.append(deviceCell);
  const [label, pillClass] = STATUS_META[statusOf(device)];
  tr.append(el('td', label, pillClass));
  const heartbeat = el('td', device.lastHeartbeat ? fmtRel(device.lastHeartbeat) : '—', 'faint');
  if (device.lastHeartbeat) heartbeat.title = fmtAbs(device.lastHeartbeat);
  tr.append(heartbeat);
}

function renderRecent(devices) {
  const tbody = $('recent-devices');
  tbody.replaceChildren();
  if (!devices.length) { const tr = document.createElement('tr'); const td = el('td', '暂无设备注册', 'empty'); td.colSpan = 3; tr.append(td); tbody.append(tr); return; }
  for (const device of devices) {
    const tr = document.createElement('tr');
    deviceRowCells(tr, device);
    tbody.append(tr);
  }
}

function renderDevices(data) {
  const tbody = $('devices');
  tbody.replaceChildren();
  if (!data.devices.length) {
    const tr = document.createElement('tr');
    const td = el('td', state.device.q || state.device.status !== 'all' ? '没有匹配的设备' : '暂无设备注册', 'empty');
    td.colSpan = 7;
    tr.append(td);
    tbody.append(tr);
  }
  for (const device of data.devices) {
    const tr = document.createElement('tr');
    tr.append(el('td', device.deviceId));
    tr.append(el('td', device.name));
    tr.append(el('td', device.version || '—'));
    const caps = el('td', '');
    const tags = el('div', '', 'tags');
    for (const capability of device.capabilities || []) tags.append(el('span', capability, 'tag'));
    if (device.p2p) tags.append(el('span', 'P2P', 'tag p2p'));
    if (tags.children.length) caps.append(tags); else caps.append('—');
    tr.append(caps);
    const [label, pillClass] = STATUS_META[statusOf(device)];
    const statusCell = el('td', '');
    statusCell.append(el('span', label, pillClass));
    if (device.ban) statusCell.append(el('small', device.ban.reason, 'ban-reason'));
    tr.append(statusCell);
    const heartbeat = el('td', device.lastHeartbeat ? fmtRel(device.lastHeartbeat) : '—', 'faint');
    if (device.lastHeartbeat) heartbeat.title = fmtAbs(device.lastHeartbeat);
    tr.append(heartbeat);
    const actions = el('td', '');
    const button = el('button', device.ban ? '解封' : '封禁', device.ban ? 'secondary' : 'danger');
    button.onclick = async () => {
      if (device.ban) { try { await api(`/api/admin/devices/${device.deviceId}/ban`, 'DELETE'); message('已解封'); await refreshCurrent(); } catch (error) { message(error.message); } }
      else { banTarget = device.deviceId; $('ban-target').textContent = device.deviceId; $('ban-dialog').showModal(); }
    };
    actions.append(button);
    tr.append(actions);
    tbody.append(tr);
  }
  renderPager(data.total);
}

function renderPager(total) {
  const pages = Math.max(1, Math.ceil(total / state.device.limit));
  const current = Math.floor(state.device.offset / state.device.limit) + 1;
  const pager = $('device-pager');
  pager.replaceChildren();
  const previous = el('button', '上一页', 'secondary');
  previous.disabled = current <= 1;
  previous.onclick = () => { state.device.offset = (current - 2) * state.device.limit; void refreshDevices(); };
  const next = el('button', '下一页', 'secondary');
  next.disabled = current >= pages;
  next.onclick = () => { state.device.offset = current * state.device.limit; void refreshDevices(); };
  pager.append(previous, el('span', `第 ${current} / ${pages} 页 · 共 ${total} 台`, 'faint'), next);
}

function renderBans(data) {
  const tbody = $('bans');
  tbody.replaceChildren();
  if (!data.bans.length) { const tr = document.createElement('tr'); const td = el('td', '暂无封禁记录', 'empty'); td.colSpan = 5; tr.append(td); tbody.append(tr); return; }
  for (const ban of data.bans) {
    const expired = ban.expiresAt && Date.parse(ban.expiresAt) <= Date.now();
    const tr = document.createElement('tr');
    tr.append(el('td', ban.deviceId));
    tr.append(el('td', ban.reason));
    tr.append(el('td', expired ? '已到期' : '生效中', expired ? 'pill expired' : 'pill banned'));
    tr.append(el('td', ban.expiresAt ? fmtAbs(ban.expiresAt) : '永久', 'faint'));
    const actions = el('td', '');
    const button = el('button', '移除记录', 'secondary');
    button.onclick = async () => { try { await api(`/api/admin/devices/${ban.deviceId}/ban`, 'DELETE'); message('封禁记录已移除'); await refreshCurrent(); } catch (error) { message(error.message); } };
    actions.append(button);
    tr.append(actions);
    tbody.append(tr);
  }
}

function renderMode(data) {
  const radio = document.querySelector(`input[name="mode"][value="${data.enrollmentMode}"]`);
  if (radio) radio.checked = true;
}

function renderOverview(data) {
  renderKpis(data);
  renderDonut(data);
  renderEnrollments($('enrollments-preview'), data.enrollments.slice(0, 3), true);
  renderEnrollments($('enrollments'), data.enrollments);
  renderBans(data);
  renderMode(data);
  renderTraffic(data.traffic);
}

function trafficBytes(value) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']; let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
  return `${value.toFixed(index ? 2 : 0)} ${units[index]}`;
}

function renderTraffic({ period, relay, connections }) {
  $('traffic-period').textContent = `${period} UTC`;
  $('relay-bytes').textContent = trafficBytes(relay.usedBytes);
  $('relay-directions').textContent = `CLI → 设备 ${trafficBytes(relay.uploadBytes)} · 设备 → CLI ${trafficBytes(relay.downloadBytes)}`;
  $('relay-connected').textContent = String(connections.relay);
  $('relay-duration').textContent = `活动 ${connections.activeRelay} 路 · 累计 ${(connections.relayDurationMs / 60000).toFixed(1)} 分钟`;
  $('turn-connected').textContent = String(connections.turn);
  $('turn-duration').textContent = `失败 ${connections.turnFailed} · 活动 ${connections.activeTurn} 路 · 累计 ${(connections.turnDurationMs / 60000).toFixed(1)} 分钟`;
  $('p2p-success').textContent = connections.p2pSuccessRate === null ? '—' : `${(connections.p2pSuccessRate * 100).toFixed(1)}%`;
  $('p2p-connections').textContent = `成功 ${connections.p2p} · 失败 ${connections.p2pFailed} · 活动 ${connections.activeP2p} 路`;
  $('relay-rate').textContent = `${trafficBytes(relay.recentBytesPerSecond)}/s`;
  $('relay-limits').textContent = `总限速 ${relay.bytesPerSecond === null ? '未设置' : trafficBytes(relay.bytesPerSecond) + '/s'} · 月度保护 ${relay.limitBytes === null ? '未设置' : trafficBytes(relay.limitBytes)}`;
  $('traffic-status').textContent = ({ unconfigured: '当前仅监测用量，未设置总流量保护。', normal: '中继用量正常。', warning: '中继用量已达到总流量保护上限的 80%。', exceeded: '已达到总流量保护上限，新中继连接暂停；P2P 和已有连接继续运行。' })[relay.alert];
  const rows = $('connection-failures'); rows.replaceChildren();
  const labels = { INVITE_INVALID: '邀请无效', INVITE_USED: '邀请已使用', INVITE_EXPIRED: '邀请已过期', ACCESS_DENIED: '设备授权校验失败', ACCESS_NOT_FOUND: '设备授权不存在', ACCESS_REVOKED: '设备授权已撤销', ACCESS_EXPIRED: '本次协助已结束', ACCESS_UNAVAILABLE: '设备授权暂不可用', OWNER_UNAVAILABLE: '设备所属账号不可用', IDENTITY_UNAVAILABLE: '账号服务暂不可用', RATE_LIMITED: '连接过于频繁', INCOMPATIBLE_SERVER: '协议版本不匹配', AUTH_FAILED: '凭据无效', DEVICE_NOT_OWNED: '设备未绑定当前账号', RELAY_ACCOUNT_REQUIRED: '设备未绑定账号，不能使用中继', RELAY_QUOTA_EXCEEDED: '账号月度中继额度用完', CLOUD_RELAY_QUOTA_EXCEEDED: 'Cloud 总流量保护', GUEST_NOT_REGISTERED: '设备未登记为游客设备', DEVICE_GUEST_DISABLED: '设备已关闭游客接入', MEMBERSHIP_UNAVAILABLE: '账号服务不可用', DEVICE_AUTH_TIMEOUT: '设备授权校验超时', AGENT_TIMEOUT: '设备通道确认超时', DEVICE_OFFLINE: '设备离线', DEVICE_BANNED: '设备已封禁', AGENT_UNAVAILABLE: '设备未确认通道' };
  for (const [code, count] of Object.entries(connections.failureReasons).sort((a, b) => b[1] - a[1])) {
    const row = document.createElement('tr');
    for (const text of [labels[code] || code, String(count)]) { const cell = document.createElement('td'); cell.textContent = text; row.append(cell); }
    rows.append(row);
  }
  if (!rows.children.length) { const row = document.createElement('tr'), cell = document.createElement('td'); cell.colSpan = 2; cell.textContent = '本月暂无连接拒绝记录'; row.append(cell); rows.append(row); }
}

async function fetchDevices(params) {
  const search = new URLSearchParams();
  if (params.offset) search.set('offset', String(params.offset));
  search.set('limit', String(params.limit));
  if (params.status !== 'all') search.set('status', params.status);
  if (params.q) search.set('q', params.q);
  return api(`/api/admin/devices?${search}`);
}

async function refreshOverview() {
  const data = await api('/api/admin/overview');
  state.overview = data;
  renderOverview(data);
  $('refresh-time').textContent = `更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
}

async function refreshRecent() {
  const page = await fetchDevices({ offset: 0, limit: 5, status: 'all', q: '' });
  renderRecent([...page.devices].sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || Date.parse(lastActiveOf(b)) - Date.parse(lastActiveOf(a))).slice(0, 5));
}

async function refreshDevices() {
  const data = await fetchDevices(state.device);
  renderDevices(data);
}

async function refreshCurrent() {
  await refreshOverview();
  if (state.view === 'devices') await refreshDevices();
}

async function logout() {
  try { await api('/api/admin/logout', 'POST'); }
  finally {
    state.csrf = '';
    $('issued-credential').textContent = '';
    $('credential-result').hidden = true;
    $('password-form').reset();
    $('login-form').reset();
    $('username').value = 'admin';
    show('login');
    message('已退出登录');
  }
}

for (const button of document.querySelectorAll('.nav-item[data-view]')) {
  button.onclick = () => {
    switchView(button.dataset.view);
    if (state.view === 'devices') refreshDevices().catch(error => message(error.message));
  };
}
$('kpi-enrollments').onclick = () => switchView('enrollment');
$('goto-enrollment').onclick = () => switchView('enrollment');
$('refresh').onclick = () => refreshCurrent().catch(error => message(error.message));

let searchTimer;
$('device-search').oninput = event => {
  state.device.q = event.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.device.offset = 0; if (!$('dashboard').hidden) refreshDevices().catch(error => message(error.message)); }, 300);
};
for (const chip of document.querySelectorAll('#device-filters .chip')) {
  chip.onclick = () => {
    state.device.status = chip.dataset.filter;
    state.device.offset = 0;
    for (const node of document.querySelectorAll('#device-filters .chip')) node.classList.toggle('active', node === chip);
    refreshDevices().catch(error => message(error.message));
  };
}

$('login-form').onsubmit = async event => {
  event.preventDefault();
  try {
    const result = await api('/api/admin/login', 'POST', { username: $('username').value, password: $('password').value });
    state.csrf = result.csrfToken;
    $('password').value = '';
    show(result.mustChangePassword ? 'password' : 'dashboard');
    if (!result.mustChangePassword) await refreshCurrent();
    message('已登录');
  } catch (error) { message(error.message); }
};
$('password-form').onsubmit = async event => {
  event.preventDefault();
  try {
    const result = await api('/api/admin/password', 'POST', { currentPassword: $('current-password').value, newPassword: $('new-password').value });
    state.csrf = result.csrfToken;
    $('password-form').reset();
    show('dashboard');
    await refreshCurrent();
    message('密码已更新');
  } catch (error) { message(error.message); }
};
$('password-cancel').onclick = () => logout();
$('logout').onclick = () => logout();

$('mode-form').onsubmit = async event => {
  event.preventDefault();
  const mode = document.querySelector('input[name="mode"]:checked')?.value;
  try { await api('/api/admin/enrollment-mode', 'PUT', { mode }); message('入网策略已保存'); }
  catch (error) { message(error.message); }
};
$('credential-form').onsubmit = async event => {
  event.preventDefault();
  const id = $('issue-id').value.trim();
  try {
    let result;
    try { result = await api(`/api/admin/devices/${id}/credential`, 'POST', {}); }
    catch (error) { if (error.message !== 'ROTATE_REQUIRED' || !confirm('此设备已有凭据，轮换会使当前连接失效。继续？')) throw error; result = await api(`/api/admin/devices/${id}/credential`, 'POST', { rotate: true }); }
    $('issued-credential').textContent = result.credential;
    $('credential-result').hidden = false;
    message(`已签发 ${id} 的凭据`);
  } catch (error) { message(error.message); }
};
$('copy-credential').onclick = async () => { try { await navigator.clipboard.writeText($('issued-credential').textContent); message('凭据已复制'); } catch { message('复制失败，请手动选中凭据'); } };
$('settings-password-form').onsubmit = async event => {
  event.preventDefault();
  try {
    const result = await api('/api/admin/password', 'POST', { currentPassword: $('settings-current-password').value, newPassword: $('settings-new-password').value });
    state.csrf = result.csrfToken;
    $('settings-password-form').reset();
    message('密码已更新');
  } catch (error) { message(error.message); }
};

let banTarget = '';
$('ban-id-form').onsubmit = event => { event.preventDefault(); banTarget = $('ban-id').value.trim(); $('ban-target').textContent = banTarget; $('ban-dialog').showModal(); };
$('ban-cancel').onclick = () => $('ban-dialog').close();
$('ban-form').onsubmit = async event => {
  event.preventDefault();
  const expiry = $('ban-expiry').value;
  try {
    await api(`/api/admin/devices/${banTarget}/ban`, 'POST', { reason: $('ban-reason').value, expiresAt: expiry ? new Date(expiry).toISOString() : null });
    $('ban-dialog').close();
    $('ban-form').reset();
    message('设备已封禁');
    await refreshCurrent();
  } catch (error) { message(error.message); }
};

try {
  const session = await api('/api/admin/session');
  if (session.authenticated) {
    state.csrf = session.csrfToken;
    show(session.mustChangePassword ? 'password' : 'dashboard');
    if (!session.mustChangePassword) await refreshCurrent();
  } else show('login');
} catch (error) { message(error.message); show('login'); }
setInterval(() => {
  if ($('dashboard').hidden) return;
  refreshOverview().catch(error => message(error.message));
  if (state.view === 'devices') refreshDevices().catch(error => message(error.message));
  if (state.view === 'overview') refreshRecent().catch(error => message(error.message));
}, 5000);
