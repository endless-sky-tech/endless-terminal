import {
  createTerminal,
  removeTerminal,
  fitAll,
  writeToTerminal,
  clearTerminal,
  getTerminalPorts,
  getTerminalSelection,
  writeClipboardText,
} from './terminal.js';
import { createVideoSessions } from './video-sessions.js';
import { DeviceRpcClient, decodeDeviceFrame } from './device-rpc.js';
import { createUpdateController } from './update-controller.js';
import { createAccountController } from './account-controller.js';
import { createDeviceAccessController } from './device-access-controller.js';
import { createTargetsController } from './targets-controller.js';
import { captureSshTarget, applySshTarget, captureTelnetTarget, applyTelnetTarget, createConnectionDialogs } from './ssh-controller.js';
import { createSessionSync } from './session-sync.js';
import { createSessionMenu } from './session-menu.js';
import { createShellController } from './shell-controller.js';
import { createSplitWorkspace } from './split-workspace.js';
import { t, setText, onLanguageChange } from './i18n.js';

const container        = document.getElementById('terminal-container');
const mainArea         = document.getElementById('main-area');
const tabsEl           = document.getElementById('tabs');
const workspaceRoot = document.getElementById('terminal-workspace');
const linkStatus       = document.getElementById('link-status');
const linkLabel        = document.getElementById('link-label');
const serialModal      = document.getElementById('serial-modal');
const serialError      = document.getElementById('serial-error');
const portSel          = document.getElementById('serial-port');
const baudSel          = document.getElementById('serial-baud');
const baudCustom       = document.getElementById('serial-baud-custom');
const btnConn          = document.getElementById('serial-connect');
const welcome          = document.getElementById('terminal-welcome');
const welcomeHint      = document.getElementById('welcome-hint');
const connectionMessage = document.getElementById('connection-message');
const viewCommandSidebarToggle = document.getElementById('view-command-sidebar-toggle');
const toolbarSidebarToggle = document.getElementById('toolbar-sidebar-toggle');
const sidebarShell = document.getElementById('sidebar-shell');
const sidebarTopbar = sidebarShell.querySelector('.sidebar-topbar');
const sidebarFooter = sidebarShell.querySelector('.sidebar-footer');
const sidebarMenu = sidebarFooter.querySelector('.application-menu');
const workspaceSidebarActions = document.getElementById('workspace-sidebar-actions');
const sidebarShortcutLabel = /Mac/.test(globalThis.navigator?.platform || '') ? '⌘+Shift+B' : 'Ctrl+Shift+B';
const viewSplitSessionsToggle = document.getElementById('view-split-sessions-toggle');
const devicesHidSettings = document.getElementById('devices-hid-settings');
const btnRefresh       = document.getElementById('serial-refresh');
const copyStatus       = document.getElementById('copy-status');
const contextMenu      = document.getElementById('terminal-context-menu');
const macroStatus      = document.getElementById('macro-status');
const macroNameInput   = document.getElementById('macro-name-input');
const macroCommandList = document.getElementById('macro-command-list');
const btnMacroRecord   = document.getElementById('btn-macro-record');
const btnMacroStop     = document.getElementById('btn-macro-stop');
const btnMacroSave     = document.getElementById('btn-macro-save');
const macroContextMenu = document.getElementById('macro-context-menu');
const macroEditModal   = document.getElementById('macro-edit-modal');
const macroEditName    = document.getElementById('macro-edit-name');
const macroEditSteps   = document.getElementById('macro-edit-steps');
const macroEditError   = document.getElementById('macro-edit-error');
const btnMacroEditSave = document.getElementById('btn-macro-edit-save');
const hidSettingsModal = document.getElementById('hid-settings-modal');
const hidKeyboardPort  = document.getElementById('hid-keyboard-port');
const hidKeyboardBaud  = document.getElementById('hid-keyboard-baud');
const hidMousePort     = document.getElementById('hid-mouse-port');
const hidMouseBaud     = document.getElementById('hid-mouse-baud');
const hidMouseAbsoluteWidth = document.getElementById('hid-mouse-absolute-width');
const hidMouseAbsoluteHeight = document.getElementById('hid-mouse-absolute-height');
const hidCalibrationStatus = document.getElementById('hid-calibration-status');
const hidCalibrationDetail = document.getElementById('hid-calibration-detail');
const hidCalibrationVideoDevice = document.getElementById('hid-calibration-video-device');
const hidSettingsError = document.getElementById('hid-settings-error');
const btnHidRefresh    = document.getElementById('btn-hid-refresh');
const btnHidSave       = document.getElementById('btn-hid-save');
const btnHidCalibrate  = document.getElementById('btn-hid-calibrate');
const windowControls   = document.getElementById('window-controls');
const desktopBridge    = globalThis.endlessDesktop || null;

const SIDEBAR_STORAGE_KEY = 'endless-terminal.sidebar-collapsed.v1';
const SPLIT_VIEW_STORAGE_KEY = 'endless-terminal.split-view.v1';
const MAX_MACRO_DELAY_MS = 10000;
// 串口日志优先实时显示；限制 xterm 未消费的窗口，慢渲染时由服务端丢弃旧数据。
const SERIAL_STREAM_CREDITS = 8;

let activePort        = null;
let connectingPort    = '';
let portsLoaded       = false;
let savedConnection;
try { savedConnection = JSON.parse(localStorage.getItem('endless-terminal.last-serial') || 'null'); } catch {}
if (Number.isInteger(savedConnection?.baudRate) && savedConnection.baudRate > 0) setBaudRate(savedConnection.baudRate);
let editingMacroId    = null;
let ws                = null;
const sessionIds      = new Map();
const streamIds       = new Map();
const streamCursors   = new Map();
const serialWrites    = new Map();
const openingStreamPorts = new Set();
const pendingStreamPorts = new Map();
const pendingSerialFrames = new Map();
const dismissedSessions = new Set();
// 标题栏右侧显示本窗口与 Terminal 服务的连接状态。
function setLinkState(state, detail) {
  linkStatus.dataset.state = state;
  setText(linkLabel, () => t(state === 'ok' ? 'Connected' : 'Disconnected'));
  linkStatus.title = detail || t(state === 'ok' ? 'Connected' : 'Disconnected');
}
const rpc = new DeviceRpcClient({
  onOverflow: (event) => {
    setLinkState('ok', t("Stream overflow: {0} bytes lost", { 0: event.totalDroppedBytes }));
  },
  onEvent: (event) => {
    const port = pendingStreamPorts.get(event.streamId);
    if (port) pendingSerialFrames.set(event.payloadId, { port, sessionId: sessionIds.get(port), cursor: event.cursor });
  },
  onClosed: (event) => {
    const port = pendingStreamPorts.get(event.streamId);
    if (!port) return;
    pendingStreamPorts.delete(event.streamId);
    if (streamIds.get(port) !== event.streamId) return;
    streamIds.delete(port);
    for (const [id, pending] of pendingSerialFrames) if (pending.port === port) pendingSerialFrames.delete(id);
    updateSessionConnection(port, false);
    void sessionSync.refresh();
  },
  onBinary: (data) => {
    try {
      const frame = decodeDeviceFrame(data);
      const port = pendingStreamPorts.get(frame.streamId);
      if (port) {
        const received = pendingSerialFrames.get(frame.payloadId);
        pendingSerialFrames.delete(frame.payloadId);
        const consumed = () => {
          // xterm 处理完才推进游标和补充额度；旧订阅的迟到回调不能影响重连后的流。
          if (streamIds.get(port) !== frame.streamId) return;
          if (received?.sessionId === sessionIds.get(port)) {
            streamCursors.set(port, { sessionId: received.sessionId, cursor: received.cursor });
          }
          rpc.notify('stream.credit', { streamId: frame.streamId, credits: 1 });
        };
        // 原始字节交给 xterm 持续解码，保留跨帧的 UTF-8 字符。
        if (frame.direction === 'rx') writeToTerminal(port, frame.payload, consumed);
        else consumed();
      } else videos.handleFrame(frame);
    } catch {}
  },
  onClose: () => {
    for (const port of streamIds.keys()) updateSessionConnection(port, false);
    streamIds.clear();
    videos.connectionClosed();
    pendingStreamPorts.clear();
    pendingSerialFrames.clear();
    setLinkState('error');
    setTimeout(connectWs, 2000);
  },
});
const updateController = createUpdateController({ rpc });
const accountController = createAccountController({ rpc });
createDeviceAccessController({ rpc });
let selectedMacroCommandId  = null;
let playingMacro      = false;
let copyStatusTimer   = null;
let contextMenuPort    = null;
let commandLibrary    = [];
let targetCommandIds = null;
let macroRecorder     = createEmptyMacroRecorder();
let availablePorts    = [];
let videoDevices      = [];
let hidCalibrationBusy = false;
const connectedPorts = new Set();
const workspaceSessions = new Map();
function updateSessionConnection(port, connected) {
  const session = workspaceSessions.get(port);
  if (!session) return;
  session.connected = connected;
  workspaceRoot.querySelector(`.tab[data-port="${CSS.escape(port)}"]`)?.classList.toggle('connected', connected);
  const close = workspaceRoot.querySelector(`.tab[data-port="${CSS.escape(port)}"] .tab-close`);
  if (close) close.disabled = false;
  renderSessionList(); updateMacroControls();
}
const shells = createShellController({ add: addSession, remove: removeSession, message: showConnectionMessage,
  changed: updateSessionConnection, bindSession: bindServerSession,
  dismiss: id => sessionSync.dismiss(id),
});
const splitWorkspace = createSplitWorkspace({ container, tabs: tabsEl, fit: fitAll, t, focus: doSwitchTab,
  enable: () => applySplitViewState(true, { persist: true }),
});

const videos = createVideoSessions({
  rpc, desktopBridge, bindSession: bindServerSession, dismiss: id => sessionSync.dismiss(id),
  add: addSession, remove: removeSession, changed: updateSessionConnection,
  focus: doSwitchTab,
  selected: () => activePort,
  message: showConnectionMessage,
  devicesChanged(devices) { videoDevices = devices; renderHidCalibrationVideoOptions(); },
});
function bindServerSession(key, id) {
  const session = workspaceSessions.get(key);
  if (!session || !id) return;
  session.serverSessionId = id;
  const pane = getPane(key);
  if (pane && session.kind !== 'serial') {
    pane.dataset.layoutKey = `session:${id}`;
    applyLayout();
  }
}
function setSessionDetail(key, detail) {
  const session = workspaceSessions.get(key);
  if (!session || !detail) return;
  session.detail = String(detail);
  for (const element of document.querySelectorAll(`[data-port="${CSS.escape(key)}"] .session-detail`)) element.textContent = session.detail;
  renderSessionList();
}
const sessionSync = createSessionSync({
  add: addSession, remove: removeSession, changed: updateSessionConnection, detail: setSessionDetail, message: showConnectionMessage, sendFailed: showSendFailure, videos,
  hasSession(entry) {
    // 本端正在打开的串口由 session.open 的结果建立标签；目录通知先到时不能把它当成共享会话。
    if (entry.kind === 'serial' && entry.port === connectingPort) return true;
    return [...workspaceSessions.values()].some(session => session.serverSessionId === entry.sessionId ||
      (entry.mine && !session.shared && !session.serverSessionId && session.kind === entry.kind));
  },
  async reconcileOwnSessions(ids, entries) {
    for (const [port, id] of sessionIds) if (!ids.has(id)) {
      sessionIds.delete(port); streamIds.delete(port); streamCursors.delete(port);
      pendingStreamPorts.forEach((value, key) => { if (value === port) pendingStreamPorts.delete(key); });
      removeSession(port);
    }
    for (const [key, session] of workspaceSessions) if (session.kind === 'uvc' && !session.shared && session.serverSessionId && !ids.has(session.serverSessionId) && videos.sourceActive(key)) void videos.remove(key);
    // 其他客户端重开物理串口后 sessionId 可以不变，但旧 stream 已销毁；本端必须重建订阅。
    for (const entry of entries) if (entry.kind === 'serial' && entry.status === 'connected' &&
      sessionIds.get(entry.port) === entry.sessionId && !streamIds.has(entry.port)) await openPortStream(entry.port);
  },
});
createSessionMenu({ ...createConnectionDialogs(shells), serial: openSerialConnection, uvc: videos.openDialog });

function initDesktopShell() {
  if (!desktopBridge?.isDesktop || !windowControls) return;

  document.body.classList.add('desktop-shell');
  document.body.classList.toggle('native-window-controls', !!desktopBridge.usesNativeWindowControls);
  document.body.classList.toggle('custom-window-controls', !desktopBridge.usesNativeWindowControls);
  if (desktopBridge.usesNativeWindowControls) return;

  windowControls.addEventListener('click', (event) => {
    const action = event.target.closest('[data-window-action]')?.dataset.windowAction;
    if (!action) return;

    if (action === 'minimize') desktopBridge.minimize();
    if (action === 'toggle-maximize') desktopBridge.toggleMaximize();
    if (action === 'close') desktopBridge.close();
  });
}

// Sidebar toggle
function isSidebarCollapsed() {
  return document.body.classList.contains('sidebar-collapsed');
}

function syncViewMenuState() {
  const visible = !isSidebarCollapsed();
  viewCommandSidebarToggle.setAttribute('aria-checked', String(visible));
  const shortcut = /Mac/.test(globalThis.navigator?.platform || '') ? 'Meta+Shift+B' : 'Control+Shift+B';
  viewCommandSidebarToggle.setAttribute('aria-keyshortcuts', shortcut);
  toolbarSidebarToggle.setAttribute('aria-keyshortcuts', shortcut);
  toolbarSidebarToggle.setAttribute('aria-expanded', String(visible));
  const label = t(visible ? 'Hide sidebar' : 'Show sidebar');
  toolbarSidebarToggle.setAttribute('aria-label', label);
  toolbarSidebarToggle.title = `${label} (${sidebarShortcutLabel})`;
  document.getElementById('sidebar-shortcut-label').textContent = sidebarShortcutLabel;
  viewSplitSessionsToggle.setAttribute('aria-checked', String(isSplitView()));
}

function applySidebarState(collapsed) {
  const focused = document.activeElement;
  const moveFocus = collapsed && sidebarShell.contains(focused);
  const keepFocus = focused === toolbarSidebarToggle || sidebarMenu.contains(focused);
  if (collapsed) workspaceSidebarActions.append(toolbarSidebarToggle, sidebarMenu);
  else { sidebarTopbar.prepend(toolbarSidebarToggle); sidebarFooter.prepend(sidebarMenu); }
  workspaceSidebarActions.hidden = !collapsed;
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  if (moveFocus) toolbarSidebarToggle.focus({ preventScroll: true });
  else if (keepFocus) focused.focus({ preventScroll: true });
  syncViewMenuState();
  setTimeout(fitAll, 10);
}

function setSidebarCollapsed(collapsed, options = {}) {
  applySidebarState(collapsed);
  if (options.persist) {
    try { localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0'); } catch {}
  }
}

const initialSidebarCollapsed = (() => {
  try { return localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1'; } catch { return false; }
})();
setSidebarCollapsed(initialSidebarCollapsed);

function toggleSidebar() {
  setSidebarCollapsed(!isSidebarCollapsed(), { persist: true });
}
viewCommandSidebarToggle.addEventListener('click', toggleSidebar);
toolbarSidebarToggle.addEventListener('click', toggleSidebar);
// 在 xterm 处理按键之前消费界面快捷键，避免向设备发送控制字符。
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.altKey || !event.shiftKey ||
      event.ctrlKey === event.metaKey || (event.code !== 'KeyB' && event.key.toLowerCase() !== 'b')) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) toggleSidebar();
}, true);

viewSplitSessionsToggle.addEventListener('click', () => {
  applySplitViewState(!isSplitView(), { persist: true });
  syncViewMenuState();
});

function isSplitView() {
  return document.body.classList.contains('split-view');
}

function applySplitViewState(enabled, options = {}) {
  document.body.classList.toggle('split-view', enabled);
  if (options.persist) {
    try { localStorage.setItem(SPLIT_VIEW_STORAGE_KEY, enabled ? '1' : '0'); } catch {}
  }
  applyLayout();
  syncViewMenuState();
  setTimeout(fitAll, 10);
}

const initialSplitView = (() => {
  try { return localStorage.getItem(SPLIT_VIEW_STORAGE_KEY) === '1'; } catch { return false; }
})();
applySplitViewState(initialSplitView);

function getPane(port) {
  return container.querySelector(`.terminal-pane[data-port="${CSS.escape(port)}"]`);
}

function applyLayout() {
  splitWorkspace.sync(Array.from(container.querySelectorAll('.terminal-pane')), activePort, isSplitView());
}

function setSingleTabView(options = {}) {
  applySplitViewState(false, { persist: options.persist !== false });
}

function startSplitDrag(event, port) { splitWorkspace.startDrag(event, port); }
function endSplitDrag() { splitWorkspace.endDrag(); }

// Port list
async function refreshPorts() {
  try {
    const body = await rpc.call('port.list');
    availablePorts = Array.isArray(body?.ports) ? body.ports : [];
    const cur   = portSel.value;
    portSel.replaceChildren(new Option(t('Select port...'), ''));
    for (const p of availablePorts) {
      const opened = workspaceSessions.get(p.path)?.kind === 'serial';
      portSel.appendChild(new Option(opened ? `${portOptionLabel(p)} · ${t('Connected')}` : portOptionLabel(p), p.path));
    }
    const preferred = cur || savedConnection?.port;
    portSel.value = availablePorts.some(port => port.path === preferred) ? preferred : availablePorts.length === 1 ? availablePorts[0].path : '';
    portsLoaded = true;
    renderHidPortOptions();
  } catch { showConnectionMessage(t('无法读取设备列表，请检查 Terminal 是否运行，再刷新重试。')); }
  finally { updateSerialControls(); }
  return availablePorts;
}

function portOptionLabel(portInfo) {
  const desc = portInfo.manufacturer ? portInfo.manufacturer.replace(/\s*\([^)]*\)\s*$/, '') : '';
  return desc ? `${portInfo.path} (${desc})` : portInfo.path;
}

function renderHidPortOptions() {
  if (!hidKeyboardPort || !hidMousePort) return;
  renderHidPortSelect(hidKeyboardPort, hidKeyboardPort.value);
  renderHidPortSelect(hidMousePort, hidMousePort.value);
}

function renderHidPortSelect(select, selectedPort = '') {
  const selected = selectedPort || '';
  select.replaceChildren(new Option(t('Not configured'), ''));

  for (const port of availablePorts) {
    const option = document.createElement('option');
    option.value = port.path;
    option.textContent = portOptionLabel(port);
    select.appendChild(option);
  }

  if (selected && !availablePorts.some((port) => port.path === selected)) {
    const option = document.createElement('option');
    option.value = selected;
    option.textContent = t("{0} (not found)", { 0: selected });
    select.appendChild(option);
  }

  select.value = selected;
}

function normalizeHidSettings(value) {
  const hid = value?.hid || {};
  return {
    keyboard: normalizeHidDeviceSettings(hid.keyboard),
    mouse: normalizeHidDeviceSettings(hid.mouse),
  };
}

function normalizeHidDeviceSettings(value) {
  const baudRate = Number(value?.baudRate);
  const absoluteWidth = normalizeOptionalHidAbsoluteDimension(value?.absoluteWidth);
  const absoluteHeight = normalizeOptionalHidAbsoluteDimension(value?.absoluteHeight);
  return {
    port: typeof value?.port === 'string' ? value.port : '',
    baudRate: Number.isFinite(baudRate) && baudRate > 0 ? Math.floor(baudRate) : 9600,
    driver: 'ch9329',
    ...(absoluteWidth === undefined ? {} : { absoluteWidth }),
    ...(absoluteHeight === undefined ? {} : { absoluteHeight }),
  };
}

function normalizeOptionalHidAbsoluteDimension(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const numberValue = Number(value);
  return Number.isFinite(numberValue) && numberValue > 0 && numberValue <= 4096
    ? Math.floor(numberValue)
    : undefined;
}

function showHidSettingsError(message) {
  if (!message) {
    hidSettingsError.hidden = true;
    setText(hidSettingsError, () => '');
    return;
  }
  hidSettingsError.hidden = false;
  setText(hidSettingsError, () => message);
}

async function loadHidSettings() {
  try {
    return normalizeHidSettings(await rpc.call('hid.config.get'));
  } catch {
    return normalizeHidSettings({});
  }
}

function applyHidSettingsToForm(hid) {
  renderHidPortSelect(hidKeyboardPort, hid.keyboard.port);
  renderHidPortSelect(hidMousePort, hid.mouse.port);
  hidKeyboardBaud.value = String(hid.keyboard.baudRate);
  hidMouseBaud.value = String(hid.mouse.baudRate);
  hidMouseAbsoluteWidth.value = hid.mouse.absoluteWidth ? String(hid.mouse.absoluteWidth) : '';
  hidMouseAbsoluteHeight.value = hid.mouse.absoluteHeight ? String(hid.mouse.absoluteHeight) : '';
}

async function openHidSettings() {
  showHidSettingsError(null);
  hidSettingsModal.hidden = false;
  await Promise.all([
    refreshPorts(),
    videos.refreshDevices({ silent: true }),
  ]);
  const hid = await loadHidSettings();
  applyHidSettingsToForm(hid);
  renderHidCalibrationStatus({ status: 'unknown' });
  void loadHidCalibrationStatus();
  setTimeout(() => hidKeyboardPort.focus(), 0);
}

function updateHidCalibrationControls() {
  btnHidCalibrate.disabled = hidCalibrationBusy || videoDevices.length === 0 || !hidCalibrationVideoDevice.value;
  btnHidSave.disabled = hidCalibrationBusy;
  btnHidRefresh.disabled = hidCalibrationBusy;
  hidCalibrationVideoDevice.disabled = hidCalibrationBusy || videoDevices.length === 0;
}

function renderHidCalibrationStatus(value = {}) {
  const status = typeof value.status === 'string' ? value.status : 'unknown';
  const hidMouse = value.hidMouse || {};
  const profile = value.profile || {};
  const absoluteWidth = profile.absoluteWidth ?? hidMouse.absoluteWidth;
  const absoluteHeight = profile.absoluteHeight ?? hidMouse.absoluteHeight;
  const details = [];

  hidCalibrationStatus.dataset.status = status;
  if (status === 'calibrated') {
    setText(hidCalibrationStatus, () => absoluteWidth && absoluteHeight
      ? t("Calibrated {0} x {1}", { 0: absoluteWidth, 1: absoluteHeight })
      : t('Calibrated'));
    if (Number.isFinite(profile.maxErrorPx)) details.push(t("Max error {0}", { 0: formatPixels(profile.maxErrorPx) }));
    if (profile.videoDeviceId) details.push(t("Source {0}", { 0: videoDeviceLabel(profile.videoDeviceId) }));
    if (profile.updatedAt) details.push(t("Updated {0}", { 0: formatDateTime(profile.updatedAt) }));
  } else if (status === 'configured') {
    setText(hidCalibrationStatus, () => absoluteWidth && absoluteHeight
      ? t("Configured {0} x {1}", { 0: absoluteWidth, 1: absoluteHeight })
      : t('Configured'));
    details.push(t('Manual HID dimensions'));
  } else if (status === 'failed') {
    setText(hidCalibrationStatus, () => t('Calibration failed'));
    if (profile.message) details.push(profile.message);
    if (profile.updatedAt) details.push(t("Updated {0}", { 0: formatDateTime(profile.updatedAt) }));
  } else if (status === 'calibrating') {
    setText(hidCalibrationStatus, () => t('Calibrating'));
    details.push(t('Moving pointer and reading video frames'));
  } else {
    setText(hidCalibrationStatus, () => t('Not calibrated'));
    details.push(profile.message || t('No saved calibration profile'));
  }

  setText(hidCalibrationDetail, () => details.filter(Boolean).join(' | '));
}

async function loadHidCalibrationStatus() {
  try {
    const body = await rpc.call('hid.calibration.get');
    renderHidCalibrationStatus(body);
    if (!hidCalibrationVideoDevice.value && body.profile?.videoDeviceId) {
      renderHidCalibrationVideoOptions(body.profile.videoDeviceId);
    }
  } catch (err) {
    renderHidCalibrationStatus({
      status: 'unknown',
      profile: { message: err instanceof Error ? err.message : String(err) },
    });
  }
}

async function runHidCalibration() {
  if (hidCalibrationBusy) return;
  hidCalibrationBusy = true;
  const videoResumeState = videos.pauseForExclusiveOperation();
  showHidSettingsError(null);
  renderHidCalibrationStatus({ status: 'calibrating' });
  updateHidCalibrationControls();

  try {
    const videoDeviceId = hidCalibrationVideoDevice.value || '';
    if (!videoDeviceId) {
      throw new Error(t('Select a video source before recalibrating.'));
    }
    const payload = { videoDeviceId };
    const body = await rpc.call('hid.calibration.run', payload);

    renderHidCalibrationStatus(body);
    applyHidSettingsToForm(await loadHidSettings());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    showHidSettingsError(message);
    renderHidCalibrationStatus({ status: 'failed', profile: { message } });
  } finally {
    hidCalibrationBusy = false;
    updateHidCalibrationControls();
    videos.resumeAfterExclusiveOperation(videoResumeState);
  }
}

function formatPixels(value) {
  return `${Number(value).toFixed(1)} px`;
}

function videoDeviceLabel(deviceId) {
  return videos.getDeviceLabel(deviceId);
}

function formatDateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

function closeHidSettings() {
  hidSettingsModal.hidden = true;
  showHidSettingsError(null);
}

async function saveHidSettings() {
  const keyboardBaudRate = parseInt(hidKeyboardBaud.value.trim(), 10);
  const mouseBaudRate = parseInt(hidMouseBaud.value.trim(), 10);
  const mouseAbsoluteWidth = parseOptionalHidAbsoluteInput(hidMouseAbsoluteWidth.value.trim(), t('Mouse absolute width'));
  if (!mouseAbsoluteWidth.ok) {
    showHidSettingsError(mouseAbsoluteWidth.error);
    return;
  }
  const mouseAbsoluteHeight = parseOptionalHidAbsoluteInput(hidMouseAbsoluteHeight.value.trim(), t('Mouse absolute height'));
  if (!mouseAbsoluteHeight.ok) {
    showHidSettingsError(mouseAbsoluteHeight.error);
    return;
  }
  if (!Number.isFinite(keyboardBaudRate) || keyboardBaudRate <= 0) {
    showHidSettingsError(t('Keyboard baud must be a positive number.'));
    return;
  }
  if (!Number.isFinite(mouseBaudRate) || mouseBaudRate <= 0) {
    showHidSettingsError(t('Mouse baud must be a positive number.'));
    return;
  }

  try {
    await rpc.call('hid.config.set', { hid: {
      keyboard: { port: hidKeyboardPort.value, baudRate: keyboardBaudRate, driver: 'ch9329' },
      mouse: { port: hidMousePort.value, baudRate: mouseBaudRate, driver: 'ch9329',
        ...(mouseAbsoluteWidth.value === undefined ? {} : { absoluteWidth: mouseAbsoluteWidth.value }),
        ...(mouseAbsoluteHeight.value === undefined ? {} : { absoluteHeight: mouseAbsoluteHeight.value }) },
    } });
    closeHidSettings();
  } catch (err) {
    showHidSettingsError(err instanceof Error ? err.message : String(err));
  }
}

function parseOptionalHidAbsoluteInput(value, label) {
  if (!value) return { ok: true, value: undefined };
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue <= 0 || numberValue > 4096) {
    return { ok: false, error: t("{0} must be a positive number up to 4096.", { 0: label }) };
  }
  return { ok: true, value: Math.floor(numberValue) };
}

btnRefresh.addEventListener('click', refreshPorts);
devicesHidSettings.addEventListener('click', openHidSettings);
btnHidRefresh.addEventListener('click', async () => { await refreshPorts(); });
btnHidSave.addEventListener('click', saveHidSettings);
btnHidCalibrate.addEventListener('click', runHidCalibration);
hidCalibrationVideoDevice.addEventListener('change', () => {
  showHidSettingsError(null);
  updateHidCalibrationControls();
});
hidSettingsModal.querySelectorAll('[data-modal-close]').forEach((el) => {
  el.addEventListener('click', closeHidSettings);
});
portSel.addEventListener('change', updateSerialControls);

// 常用波特率直接选；其他值选“自定义”后在旁边填写。
function setBaudRate(value) {
  const text = String(value), standard = [...baudSel.options].some(option => option.value === text);
  baudSel.value = standard ? text : 'custom';
  baudCustom.value = standard ? '' : text;
  baudCustom.hidden = standard;
}

function selectedBaudRate() {
  return Number(baudSel.value === 'custom' ? baudCustom.value.trim() : baudSel.value);
}

baudSel.addEventListener('change', () => {
  baudCustom.hidden = baudSel.value !== 'custom';
  if (!baudCustom.hidden) baudCustom.focus();
});

// Connect / disconnect
function showConnectionMessage(message = '') {
  setText(connectionMessage, () => message);
  connectionMessage.hidden = !message;
}

function showSerialError(message = '') {
  setText(serialError, () => message);
  serialError.hidden = !message;
}

function updateSerialControls() {
  setText(btnConn, () => connectingPort ? t('Connecting…') : t('Connect'));
  btnConn.disabled = !portSel.value || Boolean(connectingPort);
  welcome.hidden = connectedPorts.size > 0;
  setText(welcomeHint, () => !portsLoaded ? t('正在查找串口设备…') : !availablePorts.length
    ? t('未发现串口设备。插入设备后刷新，或通过 SSH 连接。')
    : t("Serial devices found: {0}. Choose one to connect.", { 0: availablePorts.length }));
}

document.getElementById('welcome-refresh').addEventListener('click', () => { showConnectionMessage(); void refreshPorts(); });

document.getElementById('serial-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const port = portSel.value;
  if (!port || connectingPort) return;
  showConnectionMessage();
  showSerialError();
  // 已打开的串口直接切到它的标签，不重复建立会话。
  if (workspaceSessions.get(port)?.kind === 'serial' && workspaceSessions.get(port).connected) {
    serialModal.hidden = true; doSwitchTab(port); return;
  }
  const baudRate = selectedBaudRate();
  if (!Number.isInteger(baudRate) || baudRate <= 0) {
    showSerialError(t('请输入有效的波特率，然后重新连接。'));
    baudCustom.focus();
    return;
  }
  connectingPort = port;
  updateSerialControls();
  try {
    const previous = workspaceSessions.get(port);
    if (previous?.shared) { await previous.close(); removeSession(port); }
    const session = await rpc.call('session.open', { port, baudRate });
    dismissedSessions.delete(session.sessionId);
    sessionIds.set(port, session.sessionId);
    addSession(port, session.sessionId, { detail: String(session.baudRate ?? baudRate) });
    await openPortStream(port);
    savedConnection = { port, baudRate };
    try { localStorage.setItem('endless-terminal.last-serial', JSON.stringify(savedConnection)); } catch {}
    serialModal.hidden = true;
  } catch (error) {
    showSerialError(t("Unable to connect to {0}. Check the cable and whether the port is busy, then retry.{1}", { 0: port, 1: error?.message ? `（${error.message}）` : '' }));
  } finally {
    connectingPort = ''; updateSerialControls();
    // 打开期间跳过的目录条目在这里补齐，例如本端打开失败而该串口已被其他端打开。
    void sessionSync.refresh();
  }
});
serialModal.querySelectorAll('[data-serial-close]').forEach((el) => {
  el.addEventListener('click', () => { if (!connectingPort) serialModal.hidden = true; });
});

async function doDisconnect(port) {
  const workspaceSession = workspaceSessions.get(port);
  if (workspaceSession?.close) {
    try { await workspaceSession.close(); removeSession(port); }
    catch (error) { showConnectionMessage(error.message); }
    return;
  }
  const sessionId = sessionIds.get(port);
  if (sessionId) {
    try {
      await rpc.call('session.close', { sessionId });
    } catch (error) {
      if (error?.code !== 'SESSION_NOT_FOUND') {
        showConnectionMessage(t("Unable to disconnect {0}. Try again.", { 0: port }));
        return;
      }
    }
  }
  if (sessionId) { dismissedSessions.add(sessionId); sessionSync.dismiss(sessionId); }
  sessionIds.delete(port);
  streamCursors.delete(port);
  streamIds.delete(port);
  pendingStreamPorts.forEach((value, key) => { if (value === port) pendingStreamPorts.delete(key); });
  removeSession(port);
}

// Session and tab management
function openSerialConnection() {
  showSerialError();
  serialModal.hidden = false;
  void refreshPorts();
  // 等待会话选择窗口关闭后再聚焦，避免弹窗的焦点恢复覆盖这里的选择。
  // 已有记住的串口时落在“连接”上，回车即可按上次参数连接。
  queueMicrotask(() => (portSel.value ? btnConn : portSel).focus());
}

function addSession(port, sessionId = sessionIds.get(port), options = {}) {
  if (getPane(port)) return;
  const session = { kind: 'serial', label: port, connected: true, serverSessionId: sessionId, ...options };
  workspaceSessions.set(port, session);

  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  pane.dataset.port = port;
  pane.dataset.layoutKey = session.kind !== 'serial' && session.serverSessionId ? `session:${session.serverSessionId}` : port;
  pane.innerHTML = `
    <div class="pane-header">
      <div class="pane-title">
        <span class="pane-header-dot"></span>
        <span class="pane-label"></span>
        <span class="session-detail"></span>
      </div>
    </div>
    <div class="pane-term"></div>`;
  container.appendChild(pane);
  pane.dataset.kind = session.kind;
  pane.querySelector('.pane-label').textContent = session.kind === 'host' ? t('Local Shell') : session.label;
  pane.querySelector('.session-detail').textContent = session.detail || '';
  const paneHeader = pane.querySelector('.pane-header');
  paneHeader.draggable = true;
  paneHeader.title = t('Drag a tab or pane title to an edge to split. Drop in the center to merge tabs.');
  paneHeader.addEventListener('dragstart', (e) => startSplitDrag(e, port));
  paneHeader.addEventListener('dragend', endSplitDrag);

  let term;
  if (session.kind === 'uvc') {
    pane.classList.add('video-pane');
    pane.querySelector('.pane-term').replaceWith(session.content);
  } else {
    term = createTerminal(port, pane.querySelector('.pane-term'), session.kind === 'serial' ? { scrollback: 500 } : undefined);
    term.onData((data) => { void writeSerialData(port, data); });
    if (session.resize) term.onResize(session.resize);
  }
  pane.addEventListener('pointerdown', () => {
    if (activePort !== port) doSwitchTab(port);
  });
  pane.addEventListener('contextmenu', (e) => {
    if (session.kind === 'uvc') return;
    e.preventDefault();
    if (activePort !== port) doSwitchTab(port);
    openTerminalContextMenu(port, e.clientX, e.clientY);
  });

  const tab = document.createElement('div');
  tab.className = 'tab connected';
  tab.classList.toggle('connected', session.connected);
  tab.dataset.kind = session.kind;
  tab.setAttribute('role', 'tab'); tab.tabIndex = 0;
  tab.dataset.port = port;
  tab.draggable = true;
  tab.innerHTML = `
    <span class="tab-dot"></span>
    <span class="tab-protocol"></span><span class="tab-label"></span><span class="session-detail"></span>
    <button type="button" class="tab-close"></button>`;
  setText(tab.querySelector('.tab-protocol'), () => session.kind === 'host' ? '>_' : session.kind.toUpperCase());
  tab.querySelector('.tab-label').textContent = session.kind === 'host' ? t('Local Shell') : session.label;
  tab.querySelector('.session-detail').textContent = session.detail || '';
  tab.querySelector('.tab-close').title = t('Disconnect');
  tab.querySelector('.tab-close').setAttribute('aria-label', `${t('Close')} ${session.label}`);

  tab.querySelector('.tab-close').innerHTML = '&times;';
  tab.querySelector('.tab-close').draggable = false;
  tab.querySelector('.tab-close').disabled = session.kind !== 'uvc' && !session.connected;
  tab.querySelector('.tab-close').addEventListener('click', (e) => {
    e.stopPropagation();
    doDisconnect(port);
  });
  tab.addEventListener('dragstart', (e) => startSplitDrag(e, port));
  tab.addEventListener('dragend', endSplitDrag);
  tab.addEventListener('click', () => doSwitchTab(port));
  tab.addEventListener('keydown', event => {
    if (event.target !== tab) return;
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); doSwitchTab(port); }
    if (event.key === 'Delete') { event.preventDefault(); void doDisconnect(port); }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault(); const tabs = [...tab.parentElement.querySelectorAll('.tab')];
      const next = tabs[(tabs.indexOf(tab) + (event.key === 'ArrowLeft' ? tabs.length - 1 : 1)) % tabs.length];
      doSwitchTab(next.dataset.port); next.focus();
    }
  });
  tabsEl.appendChild(tab);

  connectedPorts.add(port);
  if (sessionId) void openPortStream(port);
  applyLayout();
  if (!session.background || !activePort) doSwitchTab(port);
  updateSerialControls();
  renderSessionList();
  return term;
}

function removeSession(port) {
  const preferredNext = splitWorkspace.remove(port);
  getPane(port)?.remove();
  workspaceRoot.querySelector(`.tab[data-port="${CSS.escape(port)}"]`)?.remove();
  removeTerminal(port);
  connectedPorts.delete(port);
  workspaceSessions.delete(port);

  if (activePort === port) {
    activePort = preferredNext || workspaceRoot.querySelector('.tab')?.dataset.port || null;
    if (activePort) doSwitchTab(activePort);
  }
  applyLayout();
  updateMacroControls();
  updateSerialControls();
  setTimeout(fitAll, 0);
  renderSessionList();
}

function doSwitchTab(port) {
  activePort = port;
  workspaceRoot.querySelectorAll('.tab').forEach(tab => {
    tab.classList.toggle('active', tab.dataset.port === port);
    tab.setAttribute('aria-selected', String(tab.dataset.port === port));
  });
  updateSerialControls();
  applyLayout();
  setTimeout(fitAll, 10);
  updateMacroControls();
  renderSessionList();
}

function renderSessionList() {
  const list = document.getElementById('session-list');
  list.replaceChildren();
  document.getElementById('session-list-empty').hidden = workspaceSessions.size > 0;
  setText(document.getElementById('session-count'), () => String(workspaceSessions.size));
  for (const [key, session] of workspaceSessions) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'session-item';
    button.classList.toggle('active', key === activePort); button.dataset.kind = session.kind;
    const protocol = document.createElement('span'); protocol.className = 'session-protocol'; protocol.textContent = session.kind === 'host' ? '>_' : session.kind.toUpperCase();
    const name = document.createElement('span'); name.className = 'session-name'; name.textContent = session.kind === 'host' ? t('Local Shell') : session.label;
    const dot = document.createElement('span'); dot.className = `session-dot${session.connected ? ' connected' : ''}`;
    button.title = [name.textContent, session.detail, t(session.connected ? 'Connected' : 'Disconnected')].filter(Boolean).join(' · ');
    button.append(protocol, name, dot); button.addEventListener('click', () => doSwitchTab(key)); list.append(button);
  }
}

function setCopyStatus(message, detail = '', duration = 1600) {
  setText(copyStatus, () => message);
  copyStatus.title = detail;
  if (copyStatusTimer) {
    clearTimeout(copyStatusTimer);
    copyStatusTimer = null;
  }
  if (message) copyStatusTimer = setTimeout(() => setCopyStatus(''), duration);
}

// 直接终端输入失败时沿用工作区提示；失败的数据不会自动重放。
function showSendFailure(error) {
  setCopyStatus(t('发送未完成'), [t('发送未完成，请检查设备连接后重试。'), error?.message].filter(Boolean).join('\n'), 4000);
}

async function copySelectedText(port) {
  if (!port) return false;

  const selectedText = getTerminalSelection(port);
  if (!selectedText) {
    setCopyStatus(t('No selection'));
    return false;
  }

  try {
    const copied = await writeClipboardText(selectedText);
    setCopyStatus(copied ? t("Copied {0}", { 0: port }) : t('Copy failed'));
    return copied;
  } catch {
    setCopyStatus(t('Copy failed'));
    return false;
  }
}

function openTerminalContextMenu(port, x, y) {
  contextMenuPort = port;
  contextMenu.hidden = false;

  const copyButton = contextMenu.querySelector('[data-terminal-action="copy"]');
  if (copyButton) copyButton.disabled = !getTerminalSelection(port);
  const singleViewButton = contextMenu.querySelector('[data-terminal-action="single-view"]');
  if (singleViewButton) singleViewButton.disabled = !isSplitView();

  const margin = 8;
  const rect = contextMenu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - margin);
  const top = Math.min(y, window.innerHeight - rect.height - margin);
  contextMenu.style.left = `${Math.max(margin, left)}px`;
  contextMenu.style.top = `${Math.max(margin, top)}px`;
}

function closeTerminalContextMenu() {
  contextMenu.hidden = true;
  contextMenuPort = null;
}

async function runTerminalContextAction(action) {
  if (!contextMenuPort) return;
  const port = contextMenuPort;
  closeTerminalContextMenu();

  if (action === 'copy') {
    await copySelectedText(port);
    return;
  }

  if (action === 'clear') clearTerminal(port);
  if (action === 'single-view') setSingleTabView({ persist: true });
}

// Saved macro library
function createCommandId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizeMacroStep(candidate) {
  if (!candidate || typeof candidate !== 'object' || typeof candidate.data !== 'string') return null;
  const delay = Number(candidate.delay);
  return {
    data: candidate.data,
    delay: Number.isFinite(delay) ? Math.max(0, Math.min(delay, MAX_MACRO_DELAY_MS)) : 0,
  };
}

function normalizeCommand(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  if (candidate.type !== 'macro') return null;

  const name = typeof candidate.name === 'string' ? repairCommandName(candidate.name).trim() : '';
  if (!name) return null;

  const id = typeof candidate.id === 'string' && candidate.id ? candidate.id : createCommandId();
  const steps = Array.isArray(candidate.steps)
    ? candidate.steps.map(normalizeMacroStep).filter(Boolean)
    : [];
  if (steps.length === 0) return null;
  return { id, name, type: 'macro', steps };
}

function repairCommandName(name) {
  return name
    .replaceAll('鍐呯', '内窥')
    .replaceAll('鏄惧井', '显微')
    .replaceAll('閸愬懐顎?', '内窥-')
    .replaceAll('閺勬儳浜?', '显微-');
}

function normalizeCommandArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map(normalizeCommand)
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function loadCommandLibrary() {
  try {
    const body = await rpc.call('config.commands.get');
    commandLibrary = normalizeCommandArray(body.commands);
  } catch {
    commandLibrary = [];
  }

  renderCommandLibrary();
}

async function saveCommandLibrary(options = {}) {
  try {
    await rpc.call('config.commands.set', { commands: commandLibrary });
    return true;
  } catch {
    if (!options.silent) alert(t('Unable to save commands to the global config file.'));
    return false;
  }
}

function getSelectedMacroCommand() {
  return commandLibrary.find(
    (command) => command.id === selectedMacroCommandId && command.type === 'macro',
  ) || null;
}

function renderCommandLibrary() {
  renderMacroCommandList();
  updateMacroControls();
}

function renderMacroCommandList() {
  const macros = commandLibrary.filter((command) => command.type === 'macro' && (!targetCommandIds || targetCommandIds.has(command.id)));
  if (!macros.some((command) => command.id === selectedMacroCommandId)) {
    selectedMacroCommandId = null;
  }

  macroCommandList.innerHTML = '';

  if (macros.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'command-empty';
    setText(empty, () => t('Saved macros appear here.'));
    macroCommandList.appendChild(empty);
    return;
  }

  for (const command of macros) {
    const item = createCommandListItem(command, command.id === selectedMacroCommandId);
    item.addEventListener('click', () => {
      selectedMacroCommandId = command.id;
      renderCommandLibrary();
    });
    item.addEventListener('dblclick', () => runSelectedMacro());
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openMacroContextMenu(command.id, e.clientX, e.clientY);
    });
    macroCommandList.appendChild(item);
  }
}

function createCommandListItem(command, active) {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'command-item';
  item.classList.toggle('active', active);
  item.dataset.commandId = command.id;
  item.title = t("{0}: {1} recorded step{2}", { 0: command.name, 1: command.steps.length, 2: command.steps.length === 1 ? '' : 's' });

  const name = document.createElement('span');
  name.className = 'command-name';
  name.textContent = command.name;

  const meta = document.createElement('span');
  meta.className = 'command-meta';
  meta.textContent = t("{0} step{1}", { 0: command.steps.length, 1: command.steps.length === 1 ? '' : 's' });

  item.append(name, meta);
  return item;
}

// Macro recording
function createEmptyMacroRecorder() {
  return {
    recording: false,
    startedAt: 0,
    lastAt: 0,
    steps: [],
  };
}

function startMacroRecording() {
  if (!activePort) {
    alert(t('Connect a serial session before recording a macro.'));
    return;
  }

  if (!macroNameInput.value.trim()) macroNameInput.value = defaultMacroName();

  const now = Date.now();
  macroRecorder = {
    recording: true,
    startedAt: now,
    lastAt: now,
    steps: [],
  };
  updateMacroControls();
}

function stopMacroRecording() {
  if (!macroRecorder.recording) return;
  macroRecorder.recording = false;
  updateMacroControls();
}

function recordMacroStep(data) {
  if (!macroRecorder.recording || !data) return;

  const now = Date.now();
  const delay = Math.max(0, Math.min(now - macroRecorder.lastAt, MAX_MACRO_DELAY_MS));
  macroRecorder.steps.push({ data, delay });
  macroRecorder.lastAt = now;
  updateMacroControls();
}

async function saveRecordedMacro() {
  if (macroRecorder.recording) stopMacroRecording();
  if (macroRecorder.steps.length === 0) {
    alert(t('No macro input has been recorded.'));
    return;
  }

  const trimmedName = (macroNameInput.value.trim() || defaultMacroName());
  if (!trimmedName) {
    alert(t('Macro name is required.'));
    return;
  }

  const existingIndex = commandLibrary.findIndex(
    (command) => command.name.toLowerCase() === trimmedName.toLowerCase(),
  );
  const command = {
    id: existingIndex >= 0 ? commandLibrary[existingIndex].id : createCommandId(),
    name: trimmedName,
    type: 'macro',
    steps: macroRecorder.steps.map((step) => ({ ...step })),
  };

  if (existingIndex >= 0) {
    commandLibrary[existingIndex] = command;
  } else {
    commandLibrary.push(command);
  }

  commandLibrary.sort((a, b) => a.name.localeCompare(b.name));
  if (!await saveCommandLibrary()) return;

  selectedMacroCommandId = command.id;
  macroRecorder = createEmptyMacroRecorder();
  macroNameInput.value = '';
  renderCommandLibrary();
  updateMacroControls();
  setText(macroStatus, () => t("Saved \"{0}\"", { 0: trimmedName }));
}

function defaultMacroName() {
  return t("Macro {0}", { 0: new Date().toLocaleTimeString() });
}

async function runSelectedMacro() {
  const command = getSelectedMacroCommand();
  if (!command) return;
  await playMacroCommand(command);
}

async function deleteSelectedMacro() {
  const command = getSelectedMacroCommand();
  if (!command) return;
  if (!confirm(t("Delete \"{0}\"?", { 0: command.name }))) return;

  commandLibrary = commandLibrary.filter((item) => item.id !== command.id);
  selectedMacroCommandId = null;
  if (await saveCommandLibrary()) renderCommandLibrary();
}

function createDuplicateCommandName(name) {
  const baseName = `${name} Copy`;
  const existingNames = new Set(commandLibrary.map((item) => item.name.toLowerCase()));
  if (!existingNames.has(baseName.toLowerCase())) return baseName;

  for (let i = 2; ; i++) {
    const candidate = `${baseName} ${i}`;
    if (!existingNames.has(candidate.toLowerCase())) return candidate;
  }
}

async function duplicateMacroCommand(command) {
  const duplicate = {
    ...command,
    id: createCommandId(),
    name: createDuplicateCommandName(command.name),
    steps: command.steps.map((step) => ({ ...step })),
  };

  commandLibrary.push(duplicate);
  commandLibrary.sort((a, b) => a.name.localeCompare(b.name));
  selectedMacroCommandId = duplicate.id;
  if (!await saveCommandLibrary()) return;

  renderCommandLibrary();
  setText(macroStatus, () => t("Duplicated \"{0}\"", { 0: command.name }));
}

// Macro edit modal
function openMacroEditor() {
  const command = getSelectedMacroCommand();
  if (!command) return;

  editingMacroId = command.id;
  macroEditName.value = command.name;
  macroEditSteps.value = JSON.stringify(command.steps, null, 2);
  showMacroEditError(null);
  macroEditModal.hidden = false;
  setTimeout(() => macroEditName.focus(), 0);
}

function closeMacroEditor() {
  macroEditModal.hidden = true;
  editingMacroId = null;
  showMacroEditError(null);
}

function showMacroEditError(message) {
  if (!message) {
    macroEditError.hidden = true;
    setText(macroEditError, () => '');
    return;
  }
  macroEditError.hidden = false;
  setText(macroEditError, () => message);
}

async function saveMacroEditor() {
  if (!editingMacroId) return;
  const index = commandLibrary.findIndex((item) => item.id === editingMacroId);
  if (index < 0) {
    showMacroEditError(t('This macro no longer exists.'));
    return;
  }

  const trimmedName = macroEditName.value.trim();
  if (!trimmedName) {
    showMacroEditError(t('Macro name is required.'));
    return;
  }

  let parsedSteps;
  try {
    parsedSteps = JSON.parse(macroEditSteps.value);
  } catch (err) {
    showMacroEditError(t("Steps must be valid JSON. {0}", { 0: err.message }));
    return;
  }
  if (!Array.isArray(parsedSteps)) {
    showMacroEditError(t('Steps must be a JSON array.'));
    return;
  }

  const normalizedSteps = parsedSteps.map(normalizeMacroStep).filter(Boolean);
  if (normalizedSteps.length === 0) {
    showMacroEditError('At least one step with a string "data" field is required.');
    return;
  }

  const duplicate = commandLibrary.find(
    (item) => item.id !== editingMacroId &&
              item.name.toLowerCase() === trimmedName.toLowerCase(),
  );
  if (duplicate) {
    showMacroEditError(t("Another command named \"{0}\" already exists.", { 0: duplicate.name }));
    return;
  }

  commandLibrary[index] = {
    ...commandLibrary[index],
    name: trimmedName,
    type: 'macro',
    steps: normalizedSteps,
  };
  commandLibrary.sort((a, b) => a.name.localeCompare(b.name));
  if (!await saveCommandLibrary()) return;

  selectedMacroCommandId = editingMacroId;
  closeMacroEditor();
  renderCommandLibrary();
}

btnMacroEditSave.addEventListener('click', saveMacroEditor);
macroEditModal.querySelectorAll('[data-modal-close]').forEach((el) => {
  el.addEventListener('click', closeMacroEditor);
});
document.addEventListener('keydown', (e) => {
  if (!macroEditModal.hidden && e.key === 'Escape') closeMacroEditor();
  if (!hidSettingsModal.hidden && e.key === 'Escape') closeHidSettings();
  if (e.key === 'Escape' && !contextMenu.hidden) closeTerminalContextMenu();
  if (e.key === 'Escape' && !macroContextMenu.hidden) closeMacroContextMenu();
  if (isTerminalCopyShortcut(e) && activePort && !isEditableTarget(e.target)) {
    e.preventDefault();
    copySelectedText(activePort);
  }
});

async function playMacroCommand(command) {
  if (!activePort || workspaceSessions.get(activePort)?.kind === 'uvc' || playingMacro) return;
  const port = activePort;

  playingMacro = true;
  updateMacroControls();
  try {
    for (const step of command.steps) {
      if (step.delay > 0) await wait(step.delay);
      if (!await writeSerialData(port, step.data, { record: false })) break;
    }
  } finally {
    playingMacro = false;
    updateMacroControls();
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function updateMacroControls() {
  const count = macroRecorder.steps.length;

  if (playingMacro) {
    setText(macroStatus, () => t('Playing macro'));
  } else if (macroRecorder.recording) {
    setText(macroStatus, () => t("Recording - {0} step{1}", { 0: count, 1: count === 1 ? '' : 's' }));
  } else if (count > 0) {
    setText(macroStatus, () => t("Stopped - {0} step{1} ready to save", { 0: count, 1: count === 1 ? '' : 's' }));
  } else {
    setText(macroStatus, () => t('Idle'));
  }

  macroStatus.classList.toggle('recording', macroRecorder.recording);
  btnMacroRecord.disabled = !workspaceSessions.get(activePort)?.connected || workspaceSessions.get(activePort)?.kind === 'uvc' || macroRecorder.recording || playingMacro;
  btnMacroStop.disabled = !macroRecorder.recording;
  btnMacroSave.disabled = count === 0 || playingMacro;
}

btnMacroRecord.addEventListener('click', startMacroRecording);
btnMacroStop.addEventListener('click', stopMacroRecording);
btnMacroSave.addEventListener('click', saveRecordedMacro);
macroNameInput.addEventListener('input', updateMacroControls);

function renderHidCalibrationVideoOptions(selectedDeviceId = hidCalibrationVideoDevice.value || videos.getSelectedDeviceId() || '') {
  const selected = selectedDeviceId || '';
  hidCalibrationVideoDevice.innerHTML = '';

  const placeholder = document.createElement('option');
  placeholder.value = '';
  setText(placeholder, () => videoDevices.length === 0 ? t('No video source') : t('Select source...'));
  hidCalibrationVideoDevice.appendChild(placeholder);

  for (const device of videoDevices) {
    const option = document.createElement('option');
    option.value = device.id;
    option.textContent = device.name;
    hidCalibrationVideoDevice.appendChild(option);
  }

  if (selected && !videoDevices.some((device) => device.id === selected)) {
    const option = document.createElement('option');
    option.value = selected;
    option.textContent = t("{0} (not found)", { 0: selected });
    hidCalibrationVideoDevice.appendChild(option);
  }

  if (selected) {
    hidCalibrationVideoDevice.value = selected;
  } else if (videoDevices.length === 1) {
    hidCalibrationVideoDevice.value = videoDevices[0].id;
  } else {
    hidCalibrationVideoDevice.value = '';
  }
  updateHidCalibrationControls();
}

// Macro command context menu
let contextMenuCommandId = null;

function openMacroContextMenu(commandId, x, y) {
  contextMenuCommandId = commandId;
  selectedMacroCommandId = commandId;
  renderCommandLibrary();

  macroContextMenu.hidden = false;

  const margin = 8;
  const rect = macroContextMenu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - margin);
  const top = Math.min(y, window.innerHeight - rect.height - margin);
  macroContextMenu.style.left = `${Math.max(margin, left)}px`;
  macroContextMenu.style.top = `${Math.max(margin, top)}px`;
}

function closeMacroContextMenu() {
  macroContextMenu.hidden = true;
  contextMenuCommandId = null;
}

async function runMacroContextAction(action) {
  const commandId = contextMenuCommandId;
  closeMacroContextMenu();
  if (!commandId) return;

  const command = commandLibrary.find((c) => c.id === commandId);
  if (!command) return;

  if (action === 'run') {
    selectedMacroCommandId = command.id;
    await playMacroCommand(command);
  } else if (action === 'duplicate') {
    await duplicateMacroCommand(command);
  } else if (action === 'edit') {
    selectedMacroCommandId = command.id;
    openMacroEditor();
  } else if (action === 'delete') {
    selectedMacroCommandId = command.id;
    await deleteSelectedMacro();
  }
}

macroContextMenu.addEventListener('click', (e) => {
  const action = e.target.closest('[data-macro-action]')?.dataset.macroAction;
  if (action) runMacroContextAction(action);
});

// 交互终端输入
async function writeSerialData(port, data, options = {}) {
  if (!port || !data) return false;
  const workspaceSession = workspaceSessions.get(port);
  if (workspaceSession?.write) {
    if (!workspaceSession.connected) return false;
    if (options.record !== false) recordMacroStep(data);
    return workspaceSession.write(data);
  }
  const sessionId = sessionIds.get(port);
  if (!sessionId || !workspaceSession?.connected) return false;
  const streamId = streamIds.get(port);
  // 按输入时刻录制，避免停止录制时遗漏仍在等待确认的最后一步。
  if (options.record !== false) recordMacroStep(data);
  // 同一物理串口的写入互斥，并发请求会被拒绝为 RESOURCE_BUSY；连续输入在这里排队。
  const queued = (serialWrites.get(port) ?? Promise.resolve()).then(async () => {
    if (sessionIds.get(port) !== sessionId || streamIds.get(port) !== streamId || !workspaceSessions.get(port)?.connected) return false;
    try {
      await rpc.call('serial.write', { sessionId, data, encoding: 'utf8' });
      return true;
    } catch (error) {
      showSendFailure(error);
      return false;
    }
  });
  serialWrites.set(port, queued);
  void queued.then(() => { if (serialWrites.get(port) === queued) serialWrites.delete(port); });
  return queued;
}

contextMenu.addEventListener('click', (e) => {
  const action = e.target.closest('[data-terminal-action]')?.dataset.terminalAction;
  if (action) runTerminalContextAction(action);
});

document.addEventListener('pointerdown', (e) => {
  if (!contextMenu.hidden && !contextMenu.contains(e.target)) closeTerminalContextMenu();
  if (!macroContextMenu.hidden && !macroContextMenu.contains(e.target)) closeMacroContextMenu();
});

function isTerminalCopyShortcut(event) {
  return event.key.toLowerCase() === 'c' && event.shiftKey && (event.ctrlKey || event.metaKey);
}

function isEditableTarget(target) {
  return target instanceof HTMLInputElement ||
         target instanceof HTMLTextAreaElement ||
         target instanceof HTMLSelectElement ||
         target?.isContentEditable === true;
}

// WebSocket RPC
async function openPortStream(port) {
  const sessionId = sessionIds.get(port);
  if (!sessionId || streamIds.has(port) || openingStreamPorts.has(port)) return;
  openingStreamPorts.add(port);
  try {
    let cursor = streamCursors.get(port)?.sessionId === sessionId ? streamCursors.get(port).cursor : undefined;
    if (!cursor) {
      const evidence = await rpc.call('serial.read', { sessionId, source: 'rx', lines: 1 });
      cursor = evidence.oldestCursor;
    }
    let result;
    try {
      result = await rpc.call('stream.open', { sessionId, source: 'rx', cursor, credits: SERIAL_STREAM_CREDITS });
    } catch (error) {
      if (error?.code !== 'INVALID_CURSOR') throw error;
      streamCursors.delete(port);
      const evidence = await rpc.call('serial.read', { sessionId, source: 'rx', lines: 1 });
      result = await rpc.call('stream.open', { sessionId, source: 'rx', cursor: evidence.oldestCursor, credits: SERIAL_STREAM_CREDITS });
    }
    if (sessionIds.get(port) !== sessionId) {
      await rpc.call('stream.close', { streamId: result.streamId });
      return;
    }
    streamIds.set(port, result.streamId);
    pendingStreamPorts.set(result.streamId, port);
    updateSessionConnection(port, true);
  } catch {} finally {
    openingStreamPorts.delete(port);
  }
}

async function connectWs() {
  try {
    await rpc.connect();
    setLinkState('ok');
    void updateController.refresh();
    void accountController.refresh();
    for (const port of getTerminalPorts()) void openPortStream(port);
  } catch {
    setLinkState('error');
    setTimeout(connectWs, 2000);
  }
}

// Init
createTargetsController({
  rpc,
  async capture() {
    const baudRate = selectedBaudRate();
    if (portSel.value && (!Number.isInteger(baudRate) || baudRate < 1 || baudRate > 4000000)) throw new Error(t('请先填写有效的串口波特率。'));
    const { ports } = await rpc.call('port.list');
    const bind = device => {
      const port = ports.find(value => value.path === device.port);
      return { ...device, ...Object.fromEntries(['serialNumber', 'vendorId', 'productId']
        .filter(key => port?.[key]).map(key => [key, port[key]])) };
    };
    const serial = portSel.value ? bind({ port: portSel.value, baudRate }) : undefined;
    const deviceId = videos.getSelectedDeviceId();
    const { hid } = await rpc.call('hid.config.get');
    return { serial, video: deviceId ? { deviceId, name: videos.getDeviceLabel(deviceId) } : undefined,
      hid: { keyboard: bind(hid.keyboard), mouse: bind(hid.mouse) }, ssh: captureSshTarget(), telnet: captureTelnetTarget(), commandIds: commandLibrary.filter(command => !targetCommandIds || targetCommandIds.has(command.id)).map(command => command.id) };
  },
  async apply(target) {
    const ensureIdle = () => {
      if (connectedPorts.size || connectingPort || playingMacro || macroRecorder.recording || hidCalibrationBusy || shells.isBusy() || videos.isLive() || videos.isDetached()) {
        throw new Error(t('请先断开串口、SSH，并停止视频预览或录制，再切换调试档案。'));
      }
    };
    ensureIdle();
    await Promise.all([refreshPorts(), videos.refreshDevices({ silent: true })]);
    const health = await rpc.call('system.health');
    if (health.sessions?.some(session => session.status === 'connected')) throw new Error(t('串口仍被其他连接使用，请断开后再切换档案。'));
    let selectedPort = target.serial?.port || '';
    if (target.serial?.serialNumber) {
      const matches = availablePorts.filter(port => port.serialNumber === target.serial.serialNumber &&
        (!target.serial.vendorId || port.vendorId === target.serial.vendorId) && (!target.serial.productId || port.productId === target.serial.productId));
      if (matches.length !== 1) throw new Error(t('无法唯一识别档案中的串口设备，请接入原设备后重试。'));
      selectedPort = matches[0].path;
    }
    for (const path of [selectedPort, target.hid?.keyboard.port, target.hid?.mouse.port].filter(Boolean)) {
      if (!availablePorts.some(port => port.path === path)) throw new Error(t("{0} not found. Connect the device and retry.", { 0: path }));
    }
    let selectedVideo = target.video?.deviceId || '';
    if (selectedVideo && !videoDevices.some(device => device.id === selectedVideo)) {
      const matches = videoDevices.filter(device => device.name === target.video.name);
      if (matches.length !== 1) throw new Error(t('未发现档案中的视频设备，请接入设备后重试。'));
      selectedVideo = matches[0].id;
    }
    ensureIdle();
    if (target.hid) {
      const connection = ({ serialNumber, vendorId, productId, ...device }) => {
        if (serialNumber) {
          const matches = availablePorts.filter(p => p.serialNumber === serialNumber &&
            (!vendorId || p.vendorId === vendorId) && (!productId || p.productId === productId));
          if (matches.length !== 1 || matches[0].path !== device.port)
            throw new Error(t('无法唯一识别档案中的串口设备，请接入原设备后重试。'));
        }
        return device;
      };
      await rpc.call('hid.config.set', { hid: { keyboard: connection(target.hid.keyboard), mouse: connection(target.hid.mouse) } });
    }
    portSel.value = selectedPort;
    if (target.serial) {
      setBaudRate(target.serial.baudRate);
      savedConnection = { port: selectedPort, baudRate: target.serial.baudRate };
      try { localStorage.setItem('endless-terminal.last-serial', JSON.stringify(savedConnection)); } catch {}
    }
    if (selectedVideo) videos.selectDevice(selectedVideo);
    applySshTarget(target.ssh);
    applyTelnetTarget(target.telnet);
    targetCommandIds = target.commandIds ? new Set(target.commandIds) : null;
    document.getElementById('target-commands-reset').hidden = !targetCommandIds;
    renderCommandLibrary(); updateSerialControls();
    const missing = target.commandIds?.filter(id => !commandLibrary.some(command => command.id === id)).length || 0;
    showConnectionMessage(t("Applied “{0}”. New sessions start with its saved settings.{1}", { 0: target.name, 1: missing ? t(" {0} linked actions were deleted. Choose replacements from all actions.", { 0: missing }) : '' }));
  },
});
document.getElementById('target-commands-reset').addEventListener('click', event => {
  targetCommandIds = null; event.currentTarget.hidden = true; renderCommandLibrary();
});

initDesktopShell();
void loadCommandLibrary();
void videos.init();
refreshPorts();
setInterval(() => { void refreshPorts(); }, 10000);
connectWs();
sessionSync.start();
updateMacroControls();
window.addEventListener('resize', fitAll);
onLanguageChange(() => {
  updateSerialControls(); updateMacroControls(); renderSessionList(); syncViewMenuState(); renderCommandLibrary();
  splitWorkspace.refreshLabels();
  if (portSel.options[0]) portSel.options[0].textContent = t('Select port...');
  renderHidPortOptions(); renderHidCalibrationVideoOptions();
  for (const element of document.querySelectorAll('[data-kind="host"] .tab-label, [data-kind="host"] .pane-label')) setText(element, () => t('Local Shell'));
  setTimeout(fitAll, 0);
});
