import { DeviceRpcClient } from './device-rpc.js';
import { t, setText, onLanguageChange } from './i18n.js';

const modal = document.getElementById('ssh-modal');
const fields = document.getElementById('ssh-connect-fields');
const errorBox = document.getElementById('ssh-error');
const hostInput = document.getElementById('ssh-host');
const portInput = document.getElementById('ssh-port');
const usernameInput = document.getElementById('ssh-username');
const authModeInput = document.getElementById('ssh-auth-mode');
const authValueInput = document.getElementById('ssh-auth-value');
const fingerprintInput = document.getElementById('ssh-fingerprint');
const verifiedInput = document.getElementById('ssh-verified');
const connectButton = document.getElementById('ssh-connect');
const progress = document.getElementById('ssh-progress');
const rpc = new DeviceRpcClient();
let connecting = false;

export function captureSshTarget() {
  if (!hostInput.value.trim()) return undefined;
  return { ...target(), hostKeySha256: fingerprintInput.value.trim(), authMode: authModeInput.value,
    ...(authModeInput.value === 'privateKeyPath' ? { privateKeyPath: authValueInput.value.trim() } : {}) };
}
export function captureTelnetTarget() {
  const host = document.getElementById('telnet-host').value.trim();
  if (!host) return undefined;
  const port = Number(document.getElementById('telnet-port').value || 23);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t('Enter a valid host and port.'));
  return { host, port };
}
export function applyTelnetTarget(value) {
  document.getElementById('telnet-host').value = value?.host || '';
  document.getElementById('telnet-port').value = String(value?.port || 23);
}
export function applySshTarget(value) {
  hostInput.value = value?.host || ''; portInput.value = String(value?.port || 22); usernameInput.value = value?.username || '';
  authModeInput.value = value?.authMode || 'password'; updateAuth();
  authValueInput.value = value?.authMode === 'privateKeyPath' ? value.privateKeyPath || '' : '';
  fingerprintInput.value = value?.hostKeySha256 || ''; verifiedInput.checked = false;
}
function showError(message = '') { setText(errorBox, () => message); errorBox.hidden = !message; }
function hostPort() {
  const host = hostInput.value.trim(), port = Number(portInput.value.trim() || '22');
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t('Enter a valid host and port.'));
  return { host, port };
}
function target() {
  const username = usernameInput.value.trim();
  if (!username) throw new Error(t('Enter an SSH username.'));
  return { ...hostPort(), username };
}
function updateAuth() {
  const mode = authModeInput.value;
  authValueInput.disabled = mode === 'agent'; authValueInput.type = mode === 'password' ? 'password' : 'text';
  setText(document.getElementById('ssh-auth-label'), () => t(mode === 'password' ? 'Password' : mode === 'privateKeyPath' ? 'Terminal key path' : 'Terminal SSH agent'));
  authValueInput.placeholder = mode === 'privateKeyPath' ? '/home/user/.ssh/id_ed25519' : '';
}
onLanguageChange(updateAuth);

export function createConnectionDialogs(shells) {
  const openSsh = () => { modal.hidden = false; showError(); hostInput.focus(); };
  modal.querySelectorAll('[data-ssh-close]').forEach(button => button.addEventListener('click', () => {
    if (!connecting) { modal.hidden = true; if (authModeInput.value === 'password') authValueInput.value = ''; }
  }));
  for (const input of [fingerprintInput, hostInput, portInput]) input.addEventListener('input', () => { verifiedInput.checked = false; });
  authModeInput.addEventListener('change', () => { authValueInput.value = ''; updateAuth(); });
  const scan = document.getElementById('ssh-scan');
  scan.addEventListener('click', async () => {
    showError(); scan.disabled = true;
    try {
      const connection = hostPort();
      const result = await rpc.call('ssh.hostkey.scan', connection);
      if (hostInput.value.trim() === connection.host && Number(portInput.value || 22) === connection.port) fingerprintInput.value = result.hostKeySha256;
      verifiedInput.checked = false;
    } catch (error) { showError(error.message); }
    finally { scan.disabled = false; }
  });
  fields.addEventListener('submit', async event => {
    event.preventDefault(); if (connecting) return;
    showError(); connecting = true; connectButton.disabled = true;
    try {
      const connection = target(), mode = authModeInput.value;
      const value = mode === 'password' ? authValueInput.value : authValueInput.value.trim();
      if (mode !== 'agent' && !value) throw new Error(t(mode === 'password' ? 'Enter an SSH password.' : 'Enter a key file path on the Terminal host.'));
      if (!verifiedInput.checked) throw new Error(t('Verify the host key fingerprint before connecting.'));
      progress.hidden = false;
      await shells.open('ssh', { ...connection, hostKeySha256: fingerprintInput.value.trim(), auth: mode === 'agent' ? { agent: true } : { [mode]: value } }, `${connection.username}@${connection.host}`);
      if (mode === 'password') authValueInput.value = ''; modal.hidden = true;
    } catch (error) { showError(error.message); }
    finally { connecting = false; connectButton.disabled = false; progress.hidden = true; }
  });

  const telnet = document.getElementById('telnet-modal'), form = document.getElementById('telnet-form');
  const error = document.getElementById('telnet-error'), button = document.getElementById('telnet-connect');
  const openTelnet = () => { telnet.hidden = false; error.hidden = true; document.getElementById('telnet-host').focus(); };
  telnet.querySelectorAll('[data-telnet-close]').forEach(close => close.addEventListener('click', () => { if (!button.disabled) telnet.hidden = true; }));
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (button.disabled) return;
    error.hidden = true; button.disabled = true;
    try {
      const host = document.getElementById('telnet-host').value.trim(), port = Number(document.getElementById('telnet-port').value || 23);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t('Enter a valid host and port.'));
      await shells.open('telnet', { host, port }, `${host}:${port}`); telnet.hidden = true;
    } catch (failure) { setText(error, () => failure.message); error.hidden = false; }
    finally { button.disabled = false; }
  });
  let openingLocalShell = false;
  const openLocalShell = async () => {
    if (openingLocalShell) return;
    openingLocalShell = true;
    try { await shells.open('host', {}, 'Local Shell'); }
    catch (error) { setText(document.getElementById('connection-message'), () => error.message); document.getElementById('connection-message').hidden = false; }
    finally { openingLocalShell = false; }
  };
  return { ssh: openSsh, telnet: openTelnet, 'local-shell': openLocalShell };
}
