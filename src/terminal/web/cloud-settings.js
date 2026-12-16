import { t, setText } from './i18n.js';

const modal = document.getElementById('platform-settings-modal');
const status = document.getElementById('cloud-status');
const error = document.getElementById('cloud-error');
const enabled = document.getElementById('cloud-enabled');
const mode = document.getElementById('cloud-mode');
const customFields = document.getElementById('cloud-custom-fields');
const cloudUrl = document.getElementById('cloud-url');
const registrationToken = document.getElementById('registration-token');
const cloudName = document.getElementById('cloud-name');
const save = document.getElementById('btn-cloud-save');

let saving = false;
let loadGeneration = 0;
let pollGeneration = 0;
/** 云平台类型在弹窗打开时读取一次；状态轮询只返回 agent 状态，沿用这里的判断。 */
let officialPlatform = true;

function renderMode() {
  customFields.hidden = mode.value !== 'custom';
}

mode.addEventListener('change', renderMode);

function describeStatus(value) {
  if (!value) return t('状态未知');
  if (!value.enabled) return t('未启用：勾选启用并保存后才会注册到云平台。');
  if (value.connected) {
    if (value.pairingStatus === 'guest') return t("Direct access is ready (Device ID: {0}). No account needed; sign in and bind this device to enable relay.", { 0: value.deviceId ?? t('未知') });
    return t("Registered (Device ID: {0})", { 0: value.deviceId ?? t('未知') });
  }
  if (value.pairingStatus === 'pending') {
    // 官方云平台是会员云：没有管理员审批入口，停在待配对只能靠本机配对码绑定账号或用免费连接。
    return officialPlatform
      ? t("Official cloud platform needs no approval: generate a device access secret under Server authentication for free access, or sign in to bind this device to your account (Device ID: {0}).", { 0: value.deviceId })
      : t("Waiting for account binding or administrator approval (Device ID: {0}, pairing code: {1})", { 0: value.deviceId, 1: value.pairingCode });
  }
  return value.lastError ? t("Disconnected: {0}", { 0: value.lastError }) : t('已启用，正在连接云平台…');
}

function renderStatus(value) {
  setText(status, () => describeStatus(value));
}

export function isCloudSaving() { return saving; }

export function clearCloudSettings() {
  loadGeneration += 1;
  pollGeneration += 1;
  registrationToken.value = '';
}

export async function loadCloudSettings() {
  const generation = ++loadGeneration;
  error.hidden = true;
  setText(status, () => t('正在读取注册状态…'));
  try {
    const response = await fetch('/api/agent/config', { cache: 'no-store' });
    if (!response.ok) throw new Error(t('请在服务端本机通过 localhost 打开界面管理云平台注册。'));
    const value = await response.json();
    if (generation !== loadGeneration || modal.hidden) return;
    officialPlatform = value.mode !== 'custom';
    enabled.checked = value.enabled === true;
    mode.value = value.mode === 'custom' ? 'custom' : 'official';
    renderMode();
    cloudUrl.value = value.cloudUrl || '';
    registrationToken.value = '';
    cloudName.value = value.name || '';
    renderStatus(value.status);
    if (value.enabled && !value.status?.connected) void pollStatus();
  } catch (err) {
    if (generation !== loadGeneration || modal.hidden) return;
    setText(error, () => err.message);
    error.hidden = false;
    setText(status, () => t('无法读取注册配置'));
  }
}

// 待审批可能持续较久；弹窗打开期间保持刷新，关闭时由 generation 取消。
async function pollStatus() {
  const generation = ++pollGeneration;
  while (!modal.hidden && generation === pollGeneration) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    if (modal.hidden || generation !== pollGeneration) return;
    try {
      const response = await fetch('/api/agent/status', { cache: 'no-store' });
      if (!response.ok) continue;
      const value = await response.json();
      if (modal.hidden || generation !== pollGeneration) return;
      renderStatus(value);
      if (value.connected || !value.enabled) return;
    } catch { /* 瞬时错误忽略，下一轮重试 */ }
  }
}

save.addEventListener('click', async () => {
  if (saving) return;
  saving = true;
  loadGeneration += 1;
  save.disabled = true;
  error.hidden = true;
  try {
    const response = await fetch('/api/agent/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: enabled.checked,
        mode: mode.value,
        ...(mode.value === 'custom' ? { cloudUrl: cloudUrl.value.trim() } : {}),
        ...(registrationToken.value.trim() ? { registrationToken: registrationToken.value.trim() } : {}),
        name: cloudName.value.trim(),
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || t('保存失败，请重试。'));
    officialPlatform = result.mode !== 'custom';
    renderStatus(result.status);
    void pollStatus();
  } catch (err) {
    setText(error, () => err.message);
    error.hidden = false;
  } finally {
    saving = false;
    save.disabled = false;
  }
});
