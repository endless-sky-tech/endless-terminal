import { t, setText } from './i18n.js';
export function createUpdateController({ rpc, root = document }) {
  const menu = root.getElementById('help-update');
  const modal = root.getElementById('terminal-update-modal');
  const current = root.getElementById('terminal-current-version');
  const latest = root.getElementById('terminal-latest-version');
  const status = root.getElementById('terminal-update-status');
  const error = root.getElementById('terminal-update-error');
  const check = root.getElementById('btn-terminal-update-check');
  const download = root.getElementById('btn-terminal-update-download');
  const install = root.getElementById('btn-terminal-update-install');
  const notice = root.getElementById('terminal-update-notice');
  const noticeText = root.getElementById('terminal-update-notice-text');
  const hour = 60 * 60 * 1000;
  let supported = false, timer, offeredVersion = '', dismissedVersion = '';
  let busy = false, available = false, downloaded = false, installing = false;
  function showNotice(version) {
    offeredVersion = version;
    notice.hidden = !supported || !version || version === dismissedVersion;
    setText(noticeText, () => version ? t('Terminal {version} is available.', { version }) : '');
  }
  function schedule(delay) {
    clearTimeout(timer);
    timer = undefined;
    if (!supported || installing) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (busy) schedule(hour);
      else void run('check');
    }, delay);
  }
  function controls() {
    check.disabled = busy || installing;
    download.disabled = busy || installing || !available || downloaded;
    download.hidden = downloaded;
    install.hidden = !downloaded;
    install.disabled = busy || installing || !downloaded;
  }
  function close() { modal.hidden = true; }
  function open() {
    modal.hidden = false;
    check.focus();
  }
  menu.addEventListener('click', () => { open(); void run('check'); });
  root.getElementById('terminal-update-view').addEventListener('click', open);
  root.getElementById('terminal-update-dismiss').addEventListener('click', () => {
    dismissedVersion = offeredVersion;
    notice.hidden = true;
  });
  modal.querySelectorAll('[data-modal-close]').forEach(button => button.addEventListener('click', close));
  root.addEventListener('keydown', event => { if (event.key === 'Escape' && !modal.hidden) close(); });
  async function run(action) {
    if (busy || installing) return;
    let nextCheck = 24 * hour;
    busy = true;
    error.hidden = true;
    controls();
    try {
      if (action === 'check') {
        available = false;
        setText(latest, () => t('正在检查…'));
        setText(status, () => t('正在检查更新…'));
        const result = await rpc.call('system.update.check');
        setText(current, () => result.currentVersion);
        setText(latest, () => result.latestVersion);
        available = result.updateAvailable;
        downloaded = result.downloaded;
        showNotice(available ? result.latestVersion : '');
        setText(status, () => downloaded ? t('新版安装包已就绪，可以重启并安装。') : available ? t('发现新版本，可以下载。') : t('当前已是最新版本，无需更新。'));
      } else if (action === 'download') {
        setText(status, () => t('正在下载并校验新版安装包…'));
        const result = await rpc.call('system.update.download', {}, { deadlineMs: 10 * 60_000 });
        setText(latest, () => result.version);
        downloaded = result.status === 'downloaded';
        available = downloaded;
        showNotice(available ? result.version : '');
        setText(status, () => downloaded ? t('下载完成，校验通过。点击“重启并安装”完成更新。') : t('当前已是最新版本，无需更新。'));
      } else {
        const result = await rpc.call('system.update.install');
        setText(status, () => result.status === 'installing' ? t('正在停止连接并安装更新，完成后将启动新版。') : t('已推迟安装，可以稍后重启并安装。'));
        if (result.status === 'installing') installing = true;
      }
    } catch (failure) {
      if (action === 'check') {
        nextCheck = hour;
        setText(latest, () => t('检查失败'));
        if (failure.code === 'FORBIDDEN' || failure.code === 'METHOD_NOT_FOUND') showNotice('');
      }
      setText(error, () => failure.message || t('更新操作失败，请重试。'));
      error.hidden = false;
      setText(status, () => t('更新操作失败，请重试。'));
    } finally {
      busy = false;
      controls();
      if (action === 'check') schedule(nextCheck);
    }
  }
  check.addEventListener('click', () => { void run('check'); });
  download.addEventListener('click', () => { void run('download'); });
  install.addEventListener('click', () => { void run('install'); });
  return {
    async refresh() {
      try {
        const capabilities = await rpc.call('system.capabilities');
        setText(current, () => capabilities.version);
        supported = ['system.update.check', 'system.update.download', 'system.update.install']
          .every(method => capabilities.methods.includes(method));
      } catch { supported = false; }
      menu.hidden = !supported;
      if (!supported) {
        clearTimeout(timer);
        timer = undefined;
        showNotice('');
      } else if (!timer && !busy && !installing) {
        void run('check');
      }
    },
  };
}
