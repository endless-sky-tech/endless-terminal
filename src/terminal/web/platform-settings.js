import { clearAuthSettings, isAuthSaving, loadAuthSettings } from './auth-settings.js';
import { clearCloudSettings, isCloudSaving, loadCloudSettings } from './cloud-settings.js';

const modal = document.getElementById('platform-settings-modal');
const menuButton = document.getElementById('platform-connection-settings');
const cloudTab = document.getElementById('platform-cloud-tab');
const authTab = document.getElementById('platform-auth-tab');
const tabs = [cloudTab, authTab];
const authFeedback = document.getElementById('platform-auth-feedback');
let authLoaded = false;

function selectTab(tab) {
  const showCloud = tab === cloudTab;
  for (const item of tabs) {
    const selected = item === tab;
    document.getElementById(item.getAttribute('aria-controls')).hidden = !selected;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
  }
  authFeedback.hidden = showCloud;
  if (!showCloud && !authLoaded) {
    authLoaded = true;
    void loadAuthSettings();
  }
}

function open(tab, returnFocus) {
  modal.dataset.returnFocus = returnFocus;
  modal.hidden = false;
  authLoaded = false;
  selectTab(tab);
  void loadCloudSettings();
  tab.focus();
}

menuButton.addEventListener('click', () => open(cloudTab, 'settings-menu-button'));
for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = tabs.indexOf(tab);
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1)
      : tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    selectTab(next);
    next.focus();
  });
}

function close() {
  if (isAuthSaving() || isCloudSaving()) return false;
  modal.hidden = true;
  authLoaded = false;
  clearAuthSettings();
  clearCloudSettings();
  return true;
}

modal.querySelectorAll('[data-modal-close]').forEach(button => button.addEventListener('click', close));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !modal.hidden) close();
});
