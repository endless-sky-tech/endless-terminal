import { t, setText } from './i18n.js';
import { DeviceRpcClient } from './device-rpc.js';

const modal = document.getElementById('desktop-settings-modal');
const menu = document.getElementById('settings-desktop');
const keepRunning = document.getElementById('desktop-keep-running');
const openAtLogin = document.getElementById('desktop-open-at-login');
const save = document.getElementById('desktop-settings-save');
const error = document.getElementById('desktop-settings-error');
let saving = false, generation = 0;
const rpc = new DeviceRpcClient();
function showError(failure) { setText(error, () => failure.message); error.hidden = false; }
function close() { if (saving) return; generation++; modal.hidden = true; }
function fill(value) {
  keepRunning.checked = value.keepRunning; openAtLogin.checked = value.openAtLogin;
  openAtLogin.disabled = !value.canStartAtLogin;
  setText(document.getElementById('desktop-startup-hint'), () => value.canStartAtLogin
    ? t('登录电脑后自动启动 Terminal。') : t('开机启动需要使用 Windows 或 macOS 正式桌面应用。'));
}
menu.addEventListener('click', async () => {
  const current = ++generation;
  modal.hidden = false; error.hidden = true; save.disabled = true;
  try { const value = await rpc.call('system.desktop.get'); if (current !== generation) return; fill(value); save.disabled = false; }
  catch (failure) { if (current === generation) showError(failure); }
});
modal.querySelectorAll('[data-modal-close]').forEach(button => button.addEventListener('click', close));
document.getElementById('desktop-settings-form').addEventListener('submit', async event => {
  event.preventDefault(); if (saving || save.disabled) return;
  saving = true; save.disabled = true; setText(save, () => t('正在保存…')); error.hidden = true;
  try { fill(await rpc.call('system.desktop.set', { keepRunning: keepRunning.checked, openAtLogin: openAtLogin.checked })); modal.hidden = true; }
  catch (failure) { showError(failure); }
  finally { saving = false; save.disabled = false; setText(save, () => t('保存')); }
});
void rpc.call('system.capabilities').then(value => { menu.hidden = !value.methods.includes('system.desktop.get'); }).catch(() => {});
