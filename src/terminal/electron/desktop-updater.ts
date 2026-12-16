import { app, dialog } from 'electron';
import electronUpdater from 'electron-updater';
import { TerminalUpdater } from '../services/terminal-updater.js';

/** 版本目录不可变；AtomGit 附件不接受官方库默认追加的随机查询参数。 */
export class WindowsInstallerUpdater extends electronUpdater.NsisUpdater {
  get isAddNoCacheQuery(): boolean { return false; }
}

/** 安装版使用官方 NSIS 更新器；便携版继续作为手动运行的可选附件。 */
export function createDesktopUpdater(beforeInstall: () => Promise<void>, distribution: boolean): TerminalUpdater | undefined {
  if ((!distribution && !process.env.ENDLESST_RELEASE_BASE) || !app.isPackaged || process.platform !== 'win32' || process.env.PORTABLE_EXECUTABLE_DIR) return undefined;
  const updater = new WindowsInstallerUpdater();
  updater.requestHeaders = { 'Cache-Control': 'no-cache' };
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowDowngrade = false;
  updater.disableDifferentialDownload = true;
  updater.disableWebInstaller = true;
  // 沿用 Chromium 的系统代理与 PAC，查询和官方更新器使用同一个网络会话。
  const network = updater.netSession;
  network.webRequest.onBeforeRequest({ urls: ['http://*/*'] }, (_details, callback) => callback({ cancel: true }));
  let installing = false;
  updater.on('error', error => {
    if (installing) dialog.showErrorBox('Terminal 更新失败', error.message);
  });
  return new TerminalUpdater({
    version: app.getVersion(), arch: process.arch, updater,
    releaseBase: process.env.ENDLESST_RELEASE_BASE,
    fetchImpl: (url, options) => network.fetch(url instanceof Request ? url.url : String(url), options),
    async confirmInstall() {
      const result = await dialog.showMessageBox({ type: 'question', title: '安装 Terminal 更新',
        message: '立即重启并安装新版 Terminal？', detail: '当前设备连接和任务将停止。配置、设备身份和登录信息会保留。',
        buttons: ['重启并安装', '稍后'], defaultId: 1, cancelId: 1, noLink: true });
      return result.response === 0;
    },
    scheduleInstall() {
      // 先返回本机 RPC，再关闭真实业务；安装程序不得抢先终止串口、SSH 与采集清理。
      setTimeout(() => {
        installing = true;
        void beforeInstall().then(() => updater.quitAndInstall(true, true)).catch(error => {
          installing = false;
          dialog.showErrorBox('Terminal 更新失败', `停止服务失败，请重启 Terminal 后重试。\n${error instanceof Error ? error.message : error}`);
        });
      }, 300);
    },
  });
}
