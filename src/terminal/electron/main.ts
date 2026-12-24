import { app, BrowserWindow, dialog, ipcMain, Menu, shell, Tray, nativeImage } from 'electron';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRuntimeEndpoint } from '../../common/runtime.js';
import { startServer } from '../server.js';
import { shutdownP2PRuntime } from '../../common/cloud/p2p.js';
import { createDesktopUpdater } from './desktop-updater.js';
import { DesktopPreferences } from './preferences.js';

let mainWindow: BrowserWindow | null = null;
const videoWindows = new Map<string, BrowserWindow>();
interface DesktopServer { port: number; close(): Promise<void> }
let server: DesktopServer | undefined;
let isQuitting = false;
let tray: Tray | undefined;
let preferences: DesktopPreferences;
let uiLanguage: 'zh' | 'en' = 'en';
let creatingWindow: Promise<void> | undefined;
// 源码版与发行版的设备身份和客户端授权分开保存。
const distribution = app.isPackaged &&
  JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')).endlesstDistribution === 'windows';
if (!distribution) app.setPath('userData', join(app.getPath('appData'), 'endlesst-terminal-source-desktop'));
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
const desktopBindHost = '127.0.0.1';
const desktopLoadHost = '127.0.0.1';
const currentDir = dirname(fileURLToPath(import.meta.url));

/** 默认随机端口（0）：实际地址由服务端写入运行时端点文件；ENDLESS_TERMINAL_PORT 可显式固定。 */
function getPort(): number {
  const configured = Number(process.env.ENDLESS_TERMINAL_PORT);
  return Number.isFinite(configured) && configured > 0 ? configured : 0;
}

async function startDesktopServer(): Promise<DesktopServer> {
  // 仅显式附着。现场服务不可达时绝不另起一个进程争用板卡。
  if (process.argv.includes('--attach')) {
    const endpoint = await readRuntimeEndpoint();
    if (!endpoint || endpoint.host !== desktopLoadHost) throw new Error('未找到本机 Terminal Server。');
    process.kill(endpoint.pid, 0);
    return { port: endpoint.port, async close() {} };
  }
  return startServer({
    desktop: preferences,
    updates: createDesktopUpdater(async () => {
      isQuitting = true;
      await stopDesktopServices();
    }, distribution),
    port: getPort(),
    host: desktopBindHost,
    token: process.env.ENDLESS_TERMINAL_TOKEN || undefined,
    capturesDir: join(app.getPath('userData'), 'captures'),
    configDir: app.getPath('userData'),
  });
}

async function createWindow(background: boolean): Promise<void> {
  server ??= await startDesktopServer();

  mainWindow = new BrowserWindow({
    show: !background,
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'endlesst-terminal',
    frame: false,
    autoHideMenuBar: true,
    // 与 style.css 的 --bg-app 一致，页面加载前不闪白。
    backgroundColor: '#181818',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(currentDir, 'preload.cjs'),
    },
  });
  mainWindow.setMenu(null);
  mainWindow.on('close', event => {
    if (isQuitting || !preferences.get().keepRunning) return;
    event.preventDefault();
    mainWindow?.hide(); for (const window of videoWindows.values()) window.hide();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  const url = `http://${desktopLoadHost}:${server.port}/`;
  await mainWindow.loadURL(url);
  mainWindow.on('closed', () => {
    for (const window of videoWindows.values()) window.close();
    videoWindows.clear();
    mainWindow = null;
  });
}

async function showMainWindow(background = false): Promise<void> {
  if (isQuitting) return;
  if (creatingWindow) await creatingWindow;
  if (!mainWindow || mainWindow.isDestroyed()) {
    creatingWindow = createWindow(background);
    try { await creatingWindow; } finally { creatingWindow = undefined; }
  }
  if (background) {
    // 后台启动时从创建起就不激活窗口。未启用托盘时仍需让用户看到窗口。
    if (!preferences.get().keepRunning) mainWindow?.showInactive();
    return;
  }
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.show(); mainWindow?.focus(); for (const window of videoWindows.values()) window.show();
}

function setBackground(enabled: boolean): void {
  if (enabled && !tray) {
    const icon = nativeImage.createFromPath(join(currentDir, '../web/app-icon.png')).resize({ width: 20, height: 20 });
    tray = new Tray(icon);
    tray.setToolTip('Endless Terminal');
    updateTrayLanguage();
    tray.on('click', () => { void showMainWindow(); });
  } else if (!enabled && tray) {
    if (mainWindow && !mainWindow.isVisible()) void showMainWindow();
    tray.destroy(); tray = undefined;
  }
}

function updateTrayLanguage(): void {
  tray?.setContextMenu(Menu.buildFromTemplate([
    { label: uiLanguage === 'zh' ? '打开 Terminal' : 'Open Terminal', click: () => { void showMainWindow(); } },
    { type: 'separator' },
    { label: uiLanguage === 'zh' ? '退出并停止服务' : 'Quit and stop service', click: () => app.quit() },
  ]));
  for (const window of videoWindows.values()) window.setTitle(uiLanguage === 'zh' ? '视频 - endlesst-terminal' : 'Video - endlesst-terminal');
}

interface VideoWindowState {
  sharedSessionId?: string;
  sessionId?: string;
  width?: number;
  height?: number;
  deviceId?: string;
  live?: boolean;
}

async function openVideoWindow(input: unknown): Promise<{ opened: boolean; reused: boolean }> {
  if (!server) return { opened: false, reused: false };
  const candidate = input && typeof input === 'object' ? input as VideoWindowState : {};
  const sessionId = typeof candidate.sessionId === 'string' ? candidate.sessionId.slice(0, 128) : '';
  if (!sessionId) throw new Error('Video sessionId is required');
  const existing = videoWindows.get(sessionId);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show(); existing.focus();
    return { opened: true, reused: true };
  }
  const deviceId = typeof candidate.deviceId === 'string' ? candidate.deviceId.slice(0, 1024) : '';
  const params = new URLSearchParams({ sessionId });
  if (typeof candidate.sharedSessionId === 'string') params.set('sharedSessionId', candidate.sharedSessionId.slice(0, 36));
  if (Number.isInteger(candidate.width) && Number.isInteger(candidate.height)) {
    params.set('width', String(candidate.width)); params.set('height', String(candidate.height));
  }
  if (deviceId) params.set('deviceId', deviceId);
  if (candidate.live === true) params.set('live', '1');

  const videoWindow = new BrowserWindow({
    width: 960,
    height: 600,
    minWidth: 640,
    minHeight: 400,
    title: 'Video - endlesst-terminal',
    autoHideMenuBar: true,
    backgroundColor: '#181818',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(currentDir, 'preload.cjs'),
    },
  });
  videoWindows.set(sessionId, videoWindow);
  videoWindow.setMenu(null);
  videoWindow.on('closed', () => {
    videoWindows.delete(sessionId);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('video-window:closed', sessionId);
    }
  });

  const query = params.toString();
  try {
    await videoWindow.loadURL(`http://${desktopLoadHost}:${server.port}/video.html${query ? `?${query}` : ''}`);
  } catch (err) {
    videoWindow.destroy();
    videoWindows.delete(sessionId);
    throw err;
  }
  return { opened: true, reused: false };
}

function getControlledWindow(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? mainWindow;
}

ipcMain.on('window:minimize', () => {
  getControlledWindow()?.minimize();
});

ipcMain.on('window:toggle-maximize', () => {
  const win = getControlledWindow();
  if (!win) return;

  if (win.isMaximized()) {
    win.unmaximize();
  } else {
    win.maximize();
  }
});

ipcMain.on('window:close', () => {
  getControlledWindow()?.close();
});

ipcMain.handle('video-window:open', (_event, state) => openVideoWindow(state));

ipcMain.on('video-window:close', (_event, sessionId: string) => {
  videoWindows.get(sessionId)?.close();
});

app.whenReady()
  .then(async () => {
    if (!primaryInstance) return;
    uiLanguage = app.getLocale().startsWith('zh') ? 'zh' : 'en';
    Menu.setApplicationMenu(null);
    const startup = { path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--background'] };
    preferences = new DesktopPreferences(join(app.getPath('userData'), 'desktop-settings.json'), {
      language(value) { if (value) uiLanguage = value; updateTrayLanguage(); },
      canStartAtLogin: app.isPackaged && ['win32', 'darwin'].includes(process.platform),
      openAtLogin: () => {
        const value = app.getLoginItemSettings(startup);
        return value.openAtLogin && (process.platform !== 'win32' || value.executableWillLaunchAtLogin);
      },
      setOpenAtLogin: enabled => app.setLoginItemSettings({ ...startup, openAtLogin: enabled, enabled }),
      keepRunning: setBackground,
    });
    await preferences.load();
    await showMainWindow(process.argv.includes('--background') ||
      (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin));
  })
  .catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack ?? message : message;
    console.error('Desktop startup failed:', stack);
    dialog.showErrorBox('endlesst-terminal failed to start', message);
    app.quit();
  });

app.on('activate', () => { if (preferences) void showMainWindow(); });
app.on('second-instance', (_event, argv) => { if (preferences && !argv?.includes('--background')) void showMainWindow(); });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !preferences?.get().keepRunning) {
    app.quit();
  }
});

let stopping: Promise<void> | undefined;
function stopDesktopServices(): Promise<void> {
  return stopping ??= (async () => {
    tray?.destroy(); tray = undefined;
    await server?.close();
    await shutdownP2PRuntime();
    server = undefined;
  })();
}

app.on('before-quit', (event) => {
  if (isQuitting) return;
  event.preventDefault();
  isQuitting = true;
  void stopDesktopServices()
    .catch(error => console.error('Desktop shutdown failed:', error instanceof Error ? error.message : String(error)))
    .then(() => app.quit());
});
