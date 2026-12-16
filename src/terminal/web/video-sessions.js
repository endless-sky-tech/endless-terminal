import { createVideoController } from './video-controller.js';
import { t, setText, onLanguageChange } from './i18n.js';

/** UVC 会话管理：枚举与档案选择不采集，各会话独立持有订阅和截图。 */
export function createVideoSessions(workspace) {
  const sessions = new Map(), frameHandlers = new Map();
  const modal = document.getElementById('uvc-modal');
  const deviceSelect = document.getElementById('uvc-device-select');
  const resolution = document.getElementById('uvc-resolution');
  const connect = document.getElementById('uvc-connect');
  const error = document.getElementById('uvc-error');
  let devices = [], preferredDeviceId = '', loading = null, opening = false;
  try { preferredDeviceId = localStorage.getItem('endless-terminal.video-device.v1') || ''; } catch {}

  function renderDevices() {
    const current = deviceSelect.value || preferredDeviceId;
    deviceSelect.replaceChildren(new Option(t('Select device...'), ''));
    for (const device of devices) deviceSelect.appendChild(new Option(device.name, device.id));
    deviceSelect.value = devices.some(device => device.id === current) ? current : devices.length === 1 ? devices[0].id : '';
    connect.disabled = !deviceSelect.value || (Boolean(loading) || opening);
  }
  async function refreshDevices() {
    if (loading) return loading;
    loading = workspace.rpc.call('video.list').then(result => {
      devices = result.devices || [];
      renderDevices(); workspace.devicesChanged(devices);
      return devices;
    }).finally(() => { loading = null; connect.disabled = !deviceSelect.value || opening; });
    connect.disabled = true;
    return loading;
  }
  function selectDevice(id) {
    preferredDeviceId = id;
    deviceSelect.value = id;
    try { localStorage.setItem('endless-terminal.video-device.v1', id); } catch {}
    workspace.devicesChanged(devices);
  }
  async function openDialog() {
    modal.hidden = false; error.hidden = true;
    try { await refreshDevices(); if (!modal.hidden) deviceSelect.focus(); }
    catch (failure) { setText(error, () => failure.message); error.hidden = false; }
  }
  async function open(deviceId, streamOptions = {}, sharedSessionId) {
    const device = devices.find(device => device.id === deviceId);
    if (!device) throw new Error(t('Select a video device.'));
    const key = `uvc:${crypto.randomUUID()}`;
    const content = document.getElementById('video-session-template').content.firstElementChild.cloneNode(true);
    // 控件按会话查找，主窗口不使用重复的 DOM ID。
    const root = { getElementById: id => content.querySelector(`[data-video-control="${id}"]`), querySelector: selector => content.querySelector(selector) };
    const controller = createVideoController({
      root, rpc: workspace.rpc, desktopBridge: workspace.desktopBridge,
      sessionId: key, sharedSessionId, initialDeviceId: deviceId, streamOptions, devices,
      onSessionBound: id => workspace.bindSession(key, id),
      onFrame: handler => frameHandlers.set(key, handler),
      onConnectionChanged: connected => workspace.changed(key, connected),
      onFocusChange: () => workspace.focus(key),
      onDetachedChange: detached => content.classList.toggle('video-session-detached', detached),
    });
    sessions.set(key, controller);
    selectDevice(deviceId);
    workspace.add(key, undefined, { kind: 'uvc', deviceId, label: device.name, connected: false, content, shared: Boolean(sharedSessionId), background: Boolean(sharedSessionId), serverSessionId: sharedSessionId,
      async close() {
        workspace.dismiss?.(controller.getSessionId());
        await controller.dispose(); sessions.delete(key); frameHandlers.delete(key);
      },
    });
    try {
      await controller.init();
      if (!await controller.start()) throw new Error(root.getElementById('video-status').textContent);
    } catch (failure) {
      await controller.dispose(); sessions.delete(key); frameHandlers.delete(key); workspace.remove(key); throw failure;
    }
    return key;
  }
  document.getElementById('uvc-refresh').addEventListener('click', () => {
    error.hidden = true;
    void refreshDevices().catch(failure => { setText(error, () => failure.message); error.hidden = false; });
  });
  deviceSelect.addEventListener('change', () => { selectDevice(deviceSelect.value); connect.disabled = !deviceSelect.value || opening; });
  document.getElementById('uvc-form').addEventListener('submit', async event => {
    event.preventDefault(); if (connect.disabled || opening) return;
    opening = true;
    connect.disabled = true; error.hidden = true;
    const [width, height] = resolution.value.split('x').map(Number);
    try {
      await open(deviceSelect.value, resolution.value ? { width, height } : {});
      modal.hidden = true;
    } catch (failure) { setText(error, () => failure.message); error.hidden = false; }
    finally { opening = false; connect.disabled = !deviceSelect.value; }
  });
  onLanguageChange(renderDevices);
  return {
    init: () => refreshDevices().catch(() => []),
    openDialog, open, refreshDevices, selectDevice,
    connectionClosed: () => { for (const controller of sessions.values()) controller.connectionClosed(); },
    sourceActive: key => sessions.get(key)?.followsSource(),
    hasActiveDevice: id => [...sessions.values()].some(controller => controller.getSelectedDeviceId() === id && (controller.isLive() || controller.isDetached())),
    async remove(key) { const controller = sessions.get(key); if (controller) { await controller.dispose(); sessions.delete(key); frameHandlers.delete(key); workspace.remove(key); } },
    getSelectedDeviceId: () => sessions.get(workspace.selected())?.getSelectedDeviceId() || preferredDeviceId || deviceSelect.value,
    getDeviceLabel: id => devices.find(device => device.id === id)?.name || id,
    isLive: () => [...sessions.values()].some(controller => controller.isLive()),
    isDetached: () => [...sessions.values()].some(controller => controller.isDetached()),
    handleFrame: frame => { for (const handler of frameHandlers.values()) handler(frame); },
    pauseForExclusiveOperation: () => [...sessions.values()].map(controller => [controller, controller.pauseForExclusiveOperation()]),
    resumeAfterExclusiveOperation: states => { for (const [controller, state] of states || []) controller.resumeAfterExclusiveOperation(state); },
  };
}
