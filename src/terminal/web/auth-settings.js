import { t, setText } from './i18n.js';
const modal = document.getElementById('platform-settings-modal');
const status = document.getElementById('auth-status');
const error = document.getElementById('auth-error');
const output = document.getElementById('auth-token-result');
const tokenField = document.getElementById('auth-token');
const generate = document.getElementById('btn-auth-generate');
const copy = document.getElementById('btn-auth-copy');
const identity = document.getElementById('auth-identity-result');
const deviceIdField = document.getElementById('auth-device-id');
const copyDeviceId = document.getElementById('btn-auth-copy-device-id');
const rotateConfirm = document.getElementById('auth-rotate-confirm');
const confirmRotation = document.getElementById('btn-auth-rotate-confirm');

let saving = false;
let loadGeneration = 0;

export function clearAuthSettings() {
  loadGeneration += 1;
  tokenField.value = '';
  deviceIdField.value = '';
  identity.hidden = true;
  output.hidden = true;
  generate.disabled = false;
  rotateConfirm.hidden = true;
  generate.hidden = false;
  document.getElementById('auth-key-settings').open = false;
}

export function isAuthSaving() { return saving; }

async function copyText(text, button, field) {
  if (!text) return;
  try { await navigator.clipboard.writeText(text); setText(button, () => t('已复制')); }
  catch {
    field.focus();
    field.select();
    setText(error, () => t('请按 Ctrl+C（macOS 为 ⌘C）复制已选中的内容。'));
    error.hidden = false;
  }
}

export async function loadAuthSettings() {
  const generation = ++loadGeneration;
  error.hidden = true;
  output.hidden = true;
  identity.hidden = true;
  tokenField.value = '';
  deviceIdField.value = '';
  setText(status, () => t('正在读取鉴权状态…'));
  generate.disabled = true;
  try {
    const response = await fetch('/api/auth/status', { cache: 'no-store' });
    if (!response.ok) throw new Error(t('请在服务端本机通过 localhost 打开界面管理秘钥。'));
    const value = await response.json();
    if (generation !== loadGeneration || modal.hidden) return;
    if (value.deviceId) {
      deviceIdField.value = value.deviceId;
      identity.hidden = false;
    }
    if (value.token) {
      tokenField.value = value.token;
      output.hidden = false;
    }
    setText(status, () => value.mode === 'none'
      ? t('当前为免密模式：经云平台访问设备无需设备秘钥（重启时使用 --no-auth 保持）')
      : t('已启用远程秘钥鉴权'));
    setText(copy, () => t('复制秘钥'));
    setText(copyDeviceId, () => t('复制 Device ID'));
    generate.disabled = false;
  } catch (err) {
    if (generation !== loadGeneration || modal.hidden) return;
    setText(error, () => err.message);
    error.hidden = false;
    setText(status, () => t('无法读取鉴权状态'));
  }
}
generate.addEventListener('click', () => {
  rotateConfirm.hidden = false;
  generate.hidden = true;
  document.getElementById('btn-auth-rotate-cancel').focus();
});
document.getElementById('btn-auth-rotate-cancel').addEventListener('click', () => {
  if (saving) return;
  rotateConfirm.hidden = true;
  generate.hidden = false;
  generate.focus();
});
confirmRotation.addEventListener('click', async () => {
  if (saving) return;
  saving = true;
  generate.disabled = true;
  confirmRotation.disabled = true;
  error.hidden = true;
  try {
    const response = await fetch('/api/auth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || t('生成失败，请重试。'));
    tokenField.value = result.token;
    output.hidden = false;
    setText(status, () => t('新秘钥已保存并生效'));
    setText(copy, () => t('复制秘钥'));
    tokenField.focus();
    tokenField.select();
  } catch (err) {
    setText(error, () => err.message);
    error.hidden = false;
  } finally {
    saving = false; generate.disabled = false; confirmRotation.disabled = false;
    rotateConfirm.hidden = true; generate.hidden = false;
  }
});
copy.addEventListener('click', () => copyText(tokenField.value, copy, tokenField));
copyDeviceId.addEventListener('click', () => copyText(deviceIdField.value, copyDeviceId, deviceIdField));
