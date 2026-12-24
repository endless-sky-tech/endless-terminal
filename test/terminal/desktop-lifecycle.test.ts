import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ dir: '', primary: true, packaged: false, app: null as any, windows: [] as any[], trays: [] as any[], options: null as any, serverClose: vi.fn(), startServer: vi.fn(), shutdown: vi.fn() }));
vi.mock('../../src/terminal/server.js', () => ({ startServer: state.startServer }));
vi.mock('../../src/common/cloud/p2p.js', () => ({ shutdownP2PRuntime: state.shutdown }));
vi.mock('../../src/terminal/electron/desktop-updater.js', () => ({ createDesktopUpdater: () => ({}) }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  const app = new EventEmitter() as any; state.app = app;
  Object.defineProperty(app, 'isPackaged', { get: () => state.packaged });
  Object.assign(app, { requestSingleInstanceLock: () => state.primary, whenReady: async () => {}, getPath: () => state.dir, setPath: vi.fn(), getAppPath: () => state.dir, getLocale: () => 'zh-CN',
    getLoginItemSettings: () => ({ openAtLogin: false }), setLoginItemSettings: vi.fn(),
    quit: vi.fn(() => { app.emit('before-quit', { preventDefault() {} }); }) });
  class BrowserWindow extends EventEmitter {
    visible = true; destroyed = false; webContents = { setWindowOpenHandler() {}, send() {} };
    constructor({ show }: { show: boolean }) { super(); this.visible = show; state.windows.push(this); }
    setMenu() {} async loadURL() {} isDestroyed() { return this.destroyed; } isMinimized() { return false; }
    isVisible() { return this.visible; } hide() { this.visible = false; } show() { this.visible = true; } restore() {}
    focus = vi.fn();
    showInactive = vi.fn(() => { this.visible = true; });
    close() {
      let prevented = false; this.emit('close', { preventDefault() { prevented = true; } });
      if (prevented) return;
      this.destroyed = true; this.emit('closed'); app.emit('window-all-closed');
    }
  }
  class Tray extends EventEmitter {
    destroyed = false; menu: any; constructor() { super(); state.trays.push(this); } setToolTip() {} setContextMenu(menu: any) { this.menu = menu; } destroy() { this.destroyed = true; }
  }
  return { app, BrowserWindow, Tray, nativeImage: { createFromPath: () => ({ resize: () => ({}) }) }, dialog: { showErrorBox: vi.fn() },
    ipcMain: Object.assign(new EventEmitter(), { handle() {} }), Menu: { setApplicationMenu() {}, buildFromTemplate: (items: unknown) => items }, shell: { openExternal() {} } };
});

beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks(); state.app?.removeAllListeners(); state.windows = []; state.trays = []; state.primary = true; state.packaged = false; state.options = null;
  state.dir = await mkdtemp(join(process.cwd(), 'test/.tmp-desktop-life-'));
  await writeFile(join(state.dir, 'svr-config.json'), JSON.stringify({ agent: { enabled: false } }));
  state.serverClose.mockResolvedValue(undefined); state.shutdown.mockResolvedValue(undefined);
  state.startServer.mockImplementation(async options => { state.options = options; return { port: 8123, address: 'http://127.0.0.1:8123', close: state.serverClose }; });
});
afterEach(async () => { state.app?.emit('before-quit', { preventDefault() {} }); await vi.waitFor(() => expect(state.shutdown).toHaveBeenCalledTimes(state.primary ? 1 : 0)); await rm(state.dir, { recursive: true, force: true }); });
const boot = async () => { await import('../../src/terminal/electron/main.js'); await vi.waitFor(() => expect(state.windows).toHaveLength(1)); };

describe('Electron 窗口与服务生命周期', () => {
  it.each([true, false])('后台启动和重复后台启动不激活主窗口，托盘 %s', async keepRunning => {
    await writeFile(join(state.dir, 'desktop-settings.json'), JSON.stringify({ keepRunning, openAtLogin: false }));
    const argv = process.argv;
    process.argv = [...argv, '--background'];
    try {
      await boot();
      state.app.emit('second-instance', {}, process.argv);
      const window = state.windows[0];
      expect(window.focus).not.toHaveBeenCalled();
      expect(window.showInactive).toHaveBeenCalledTimes(keepRunning ? 0 : 1);
      expect(window.visible).toBe(!keepRunning);
    } finally { process.argv = argv; }
  });
  it('Windows 发行包沿用 Electron 已有配置目录，源码包保持隔离', async () => {
    state.packaged = true;
    await writeFile(join(state.dir, 'package.json'), JSON.stringify({ endlesstDistribution: 'windows' }));
    await boot();
    expect(state.app.setPath).not.toHaveBeenCalled();
    expect(state.options.configDir).toBe(state.dir);
  });
  it('普通目录包不接管已安装版本的设备身份', async () => {
    state.packaged = true;
    await writeFile(join(state.dir, 'package.json'), '{}');
    await boot();
    expect(state.app.setPath).toHaveBeenCalledWith('userData', join(state.dir, 'endlesst-terminal-source-desktop'));
  });
  it('托盘菜单随持久语言即时切换，保持现有后台服务', async () => {
    await boot();
    expect(state.app.setPath).toHaveBeenCalledWith('userData', join(state.dir, 'endlesst-terminal-source-desktop'));
    await state.options.desktop.set({ keepRunning: true, openAtLogin: false, language: 'en' });
    expect(state.trays[0].menu[0].label).toBe('Open Terminal');
    await state.options.desktop.set({ keepRunning: true, openAtLogin: false, language: 'zh' });
    expect(state.trays[0].menu[0].label).toBe('打开 Terminal'); expect(state.startServer).toHaveBeenCalledTimes(1);
  });
  it('后台关窗保留服务，托盘和再次启动恢复窗口，显式退出关闭服务', async () => {
    await boot(); const window = state.windows[0];
    await state.options.desktop.set({ keepRunning: true, openAtLogin: false });
    window.close(); expect(window.visible).toBe(false); expect(window.destroyed).toBe(false); expect(state.serverClose).not.toHaveBeenCalled();
    state.app.emit('second-instance'); await vi.waitFor(() => expect(window.visible).toBe(true));
    window.close(); state.trays[0].emit('click'); await vi.waitFor(() => expect(window.visible).toBe(true));
    expect(state.startServer).toHaveBeenCalledTimes(1); expect(state.windows).toHaveLength(1);
    state.trays[0].menu.find((item: any) => item.label === '退出并停止服务').click();
    await vi.waitFor(() => expect(state.serverClose).toHaveBeenCalledTimes(1)); expect(state.trays[0].destroyed).toBe(true);
  });
  it('禁用后台恢复隐藏窗口并移除托盘，关闭窗口退出服务', async () => {
    await boot(); await state.options.desktop.set({ keepRunning: true, openAtLogin: false }); state.windows[0].close();
    await state.options.desktop.set({ keepRunning: false, openAtLogin: false });
    expect(state.windows[0].visible).toBe(true); expect(state.trays[0].destroyed).toBe(true);
    state.windows[0].close(); expect(state.windows[0].destroyed).toBe(true);
    if (process.platform === 'darwin') state.app.emit('before-quit', { preventDefault() {} });
    await vi.waitFor(() => expect(state.serverClose).toHaveBeenCalledTimes(1));
  });
  it('第二个进程拿不到锁时不创建服务或窗口', async () => {
    state.primary = false; await import('../../src/terminal/electron/main.js');
    expect(state.startServer).not.toHaveBeenCalled(); expect(state.windows).toHaveLength(0);
  });
});
