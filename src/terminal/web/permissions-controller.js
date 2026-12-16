import { t, setText } from './i18n.js';
import { DeviceRpcClient } from './device-rpc.js';

const modal = document.getElementById('permissions-modal');
const errorBox = document.getElementById('permissions-error');
const saveButton = document.getElementById('permissions-save');
const checkboxes = Array.from(modal.querySelectorAll('[data-permission]'));
const rpc = new DeviceRpcClient();
const hostRoots = document.getElementById('file-host-roots');
const sshRoots = document.getElementById('file-ssh-roots');
let currentPermissions;
let saving = false, generation = 0;

function showError(message) {
  setText(errorBox, () => message);
  errorBox.hidden = !message;
}

function close() {
  if (saving) return;
  generation++;
  modal.hidden = true;
  rpc.close();
}

document.getElementById('settings-permissions').addEventListener('click', async () => {
  modal.hidden = false;
  showError('');
  const current = ++generation;
  currentPermissions = undefined;
  saveButton.disabled = true;
  try {
    const [{ permissions }, { files }] = await Promise.all([rpc.call('config.permissions.get'), rpc.call('config.files.get')]);
    if (current !== generation) return;
    currentPermissions = permissions;
    hostRoots.value = files.hostRoots.join('\n');
    sshRoots.value = files.sshRoots.join('\n');
    for (const checkbox of checkboxes) checkbox.checked = permissions[checkbox.dataset.permission] !== false;
    saveButton.disabled = false;
  } catch (error) { if (current === generation) showError(error.message); }
});

modal.querySelectorAll('[data-permissions-close]').forEach(button => button.addEventListener('click', close));
saveButton.addEventListener('click', async () => {
  if (saving || !currentPermissions) return;
  saving = true;
  saveButton.disabled = true;
  setText(saveButton, () => t('Saving…'));
  showError('');
  try {
    const permissions = { ...currentPermissions, ...Object.fromEntries(checkboxes.map(checkbox => [checkbox.dataset.permission, checkbox.checked])) };
    const directories = input => input.value.split('\n').map(value => value.trim()).filter(Boolean);
    await rpc.call('config.files.set', { files: { hostRoots: directories(hostRoots), sshRoots: directories(sshRoots) } });
    await rpc.call('config.permissions.set', { permissions });
    saving = false;
    close();
  } catch (error) { showError(error.message); }
  finally { saving = false; saveButton.disabled = false; setText(saveButton, () => t('Save')); }
});
