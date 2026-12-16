import { DeviceRpcClient } from './device-rpc.js';
import { setText, t } from './i18n.js';

const form = document.getElementById('power-form');
const modal = document.getElementById('power-modal');
const host = document.getElementById('power-host');
const port = document.getElementById('power-port');
const result = document.getElementById('power-result');
const error = document.getElementById('power-error');
const buttons = form.querySelectorAll('button[type="submit"]');
const rpc = new DeviceRpcClient();
let busy = false;

function clear() {
  setText(result, () => '');
  error.hidden = true;
}
function showStatus(status) {
  const units = { voltage: 'V', current: 'A', power: 'W', energy: 'kWh' };
  const readings = Object.entries(units).filter(([field]) => status[field] !== undefined)
    .map(([field, unit]) => `${status[field]} ${unit}`);
  setText(result, () => [t(status.state === 'on' ? 'Power is on' : 'Power is off'), ...readings].join(' · '));
}
document.getElementById('devices-power').addEventListener('click', () => {
  clear();
  modal.hidden = false;
  host.focus();
});
modal.querySelectorAll('[data-power-close]').forEach(button => button.addEventListener('click', () => {
  modal.hidden = true;
  if (!busy) rpc.close();
}));
form.addEventListener('input', clear);
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const action = event.submitter?.value ?? 'status';
  const target = { host: host.value.trim(), port: Number(port.value) };
  busy = true;
  for (const control of [host, port, ...buttons]) control.disabled = true;
  error.hidden = true;
  setText(result, () => 'Waiting for plug…');
  try {
    const status = action === 'status' ? await rpc.call('power.status', target)
      : await rpc.call('power.set', { ...target, state: action });
    showStatus(status);
  } catch (failure) {
    clear();
    if (['on', 'off'].includes(failure.data?.state)) showStatus(failure.data);
    setText(error, () => failure.message);
    error.hidden = false;
  } finally {
    busy = false;
    for (const control of [host, port, ...buttons]) control.disabled = false;
    if (modal.hidden) rpc.close();
  }
});
