import { t, setText } from './i18n.js';

/** 功能组件按实际端点能力选择，后续在此增加亮度、传感器等组件。 */
export function switchCapabilities(device) {
  return device.endpoints.flatMap(endpoint => {
    const cluster = endpoint.clusters.find(cluster => cluster.id === 6);
    const state = cluster?.attributes.find(attribute => attribute.id === 0);
    if (!state || !cluster.commands.some(command => command.id === 0) || !cluster.commands.some(command => command.id === 1)) return [];
    return [{ endpointId: endpoint.endpointId, value: state.value }];
  });
}

export function createMatterController({ root = document, rpc }) {
  const element = id => root.getElementById(id);
  const modal = element('matter-modal'), list = element('matter-devices');
  const pairButton = element('matter-pair'), codeInput = element('matter-pairing-code');
  const errorBox = element('matter-error'), progress = element('matter-progress');
  let generation = 0, revision = 0, busy = false, blocked = false, snapshot = { devices: [] }, retryTimer, watchingGeneration;
  const drafts = new Map();
  function error(message = '') { setText(errorBox, () => message); errorBox.hidden = !message; }
  function status(message = '') { setText(progress, () => message); progress.hidden = !message; }
  function node(tag, text, className) {
    const result = root.createElement(tag);
    if (text !== undefined) setText(result, () => text);
    if (className) result.className = className;
    return result;
  }
  function button(text, action, disabled = false) {
    const result = node('button', text); result.type = 'button'; result.disabled = disabled || busy;
    result.addEventListener('click', action);
    return result;
  }
  function apply(value, current, reset = false) {
    if (modal.hidden || current !== generation) return;
    if (!reset && value.revision < revision) return;
    snapshot = value; revision = value.revision; blocked = false; render();
  }
  function render() {
    const cards = snapshot.devices.map(device => {
      const card = node('section', undefined, 'matter-device'), header = node('div', undefined, 'matter-device-header');
      const name = node('input'); name.value = drafts.get(device.nodeId) ?? device.name; name.maxLength = 128;
      name.className = 'matter-device-name'; name.disabled = busy; name.setAttribute('aria-label', t('Device name'));
      name.addEventListener('input', () => drafts.set(device.nodeId, name.value));
      header.append(name, node('span', t(device.status === 'connected' ? 'Connected' : device.status === 'connecting' ? 'Connecting…' : 'Offline'), 'matter-device-status'));
      const info = node('p', undefined, 'settings-hint');
      info.textContent = [device.manufacturer, device.product].filter(Boolean).join(' · ');
      card.append(header, info);
      const switches = switchCapabilities(device);
      for (const [index, capability] of switches.entries()) {
        const row = node('div', undefined, 'matter-switch');
        row.append(node('span', `${t('Switch')} ${index + 1} · ${t(device.status !== 'connected' || typeof capability.value !== 'boolean' ? 'Unknown' : capability.value ? 'On' : 'Off')}`),
          button('On', () => operate('matter.command.invoke', { nodeId: device.nodeId, endpointId: capability.endpointId, clusterId: 6, commandId: 1 }), device.status !== 'connected'),
          button('Off', () => operate('matter.command.invoke', { nodeId: device.nodeId, endpointId: capability.endpointId, clusterId: 6, commandId: 0 }), device.status !== 'connected'));
        card.append(row);
      }
      if (!switches.length) card.append(node('p', 'This device has no switch controls.', 'settings-hint'));
      const actions = node('div', undefined, 'matter-device-actions');
      actions.append(button('Save name', async () => {
        if (!name.value.trim()) return error(t('Enter a device name.'));
        if (await operate('matter.device.rename', { nodeId: device.nodeId, name: name.value.trim() })) drafts.delete(device.nodeId);
      }), button('Remove device', () => {
        if (globalThis.confirm(t('Remove this device from Terminal? Apple Home will keep its own connection.'))) void operate('matter.device.remove', { nodeId: device.nodeId });
      }, device.status !== 'connected'));
      card.append(actions);
      return card;
    });
    list.replaceChildren(...(cards.length ? cards : [node('p', 'No Matter devices added.', 'settings-hint')]));
    pairButton.disabled = busy || blocked;
    element('matter-refresh').disabled = busy;
  }
  async function refresh(current = generation, reset = false) { apply(await rpc.call('matter.device.list'), current, reset); }
  async function operate(method, params) {
    if (busy) return false;
    const current = generation;
    busy = true; error(); render();
    try {
      await rpc.call(method, params, method === 'matter.device.pair' ? { deadlineMs: 120000 } : {});
      if (current !== generation || modal.hidden) return false;
      await refresh(current);
      return true;
    } catch (failure) { if (current === generation) error(failure.message); return false; }
    finally { if (current === generation) { busy = false; status(); render(); } }
  }
  async function watch(current) {
    if (watchingGeneration === current) return;
    watchingGeneration = current;
    let reset = false;
    try { while (!modal.hidden && current === generation) {
      try {
        const value = await rpc.call('matter.device.watch', { revision, timeoutMs: 30000 }, { deadlineMs: 35000 });
        apply(value, current, reset); reset = false;
      } catch (failure) {
        if (modal.hidden || current !== generation) return;
        error(failure.message);
        if (failure.code === 'FORBIDDEN') {
          blocked = true;
          snapshot = { ...snapshot, devices: snapshot.devices.map(device => ({ ...device, status: 'disconnected' })) };
          render();
        }
        if (['FORBIDDEN', 'INVALID_ARGUMENT', 'METHOD_NOT_FOUND', 'RESOURCE_BUSY'].includes(failure.code)) return;
        reset = true;
        await new Promise(resolve => { retryTimer = setTimeout(resolve, 1000); });
      }
    } } finally { if (watchingGeneration === current) watchingGeneration = undefined; }
  }
  async function open() {
    modal.hidden = false; busy = false; error(); status();
    snapshot = { devices: [] }; blocked = true; render();
    const current = ++generation;
    try { await refresh(current, true); if (current === generation && !modal.hidden) void watch(current); }
    catch (failure) { if (current === generation) error(failure.message); }
  }
  function close() { generation++; modal.hidden = true; codeInput.value = ''; clearTimeout(retryTimer); rpc.close(); }
  element('devices-matter').addEventListener('click', () => { void open(); });
  modal.querySelectorAll('[data-matter-close]').forEach(button => button.addEventListener('click', close));
  element('matter-refresh').addEventListener('click', () => { void refresh().then(() => watch(generation)).catch(failure => error(failure.message)); });
  element('matter-pair-form').addEventListener('submit', event => {
    event.preventDefault();
    const raw = codeInput.value.trim();
    const pairingCode = raw.startsWith('MT:') ? raw : raw.replace(/[\s-]/g, '');
    codeInput.value = '';
    const name = element('matter-device-name').value.trim();
    status(t('Pairing…'));
    void operate('matter.device.pair', { pairingCode, ...(name ? { name } : {}) });
  });
  return { open, close, refresh };
}
