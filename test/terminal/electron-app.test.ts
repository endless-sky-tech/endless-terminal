import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('Electron desktop app configuration', () => {
  it('exposes Electron app scripts and package metadata', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf-8')) as {
      main: string;
      scripts: Record<string, string>;
      build?: {
        appId?: string;
        productName?: string;
        directories?: { app?: string };
        files?: string[];
        asarUnpack?: string[];
        beforePack?: string;
        npmRebuild?: boolean;
        asar?: boolean;
        win?: { artifactName?: string; target?: string[] };
        nsis?: { artifactName?: string };
        portable?: { artifactName?: string };
      };
      devDependencies: Record<string, string>;
    };

    // 桌面端从 packages/terminal 启动，避免 npm pack 将 Electron 主进程带入 CLI 包。
    expect(pkg.main).toBe('dist/cli/index.js');
    expect(pkg.build?.directories?.app).toBe('packages/terminal');
    expect(pkg.scripts['app:dev']).toContain('electron packages/terminal');
    expect(pkg.scripts['app:pack']).toContain('electron-builder --dir');
    expect(pkg.devDependencies.electron).toBeDefined();
    expect(pkg.devDependencies['electron-builder']).toBeDefined();
    expect(pkg.build?.appId).toBe('tech.endless-sky.endless-terminal');
    expect(pkg.build?.productName).toBe('endless-terminal');
    expect(pkg.build?.files).toContain('dist/**/*');
    expect(pkg.build?.asarUnpack).toContain('node_modules/@node-datachannel/**/*');
    expect(pkg.build?.beforePack).toBe('scripts/node/electron-before-pack.cjs');
    expect(pkg.build?.npmRebuild).toBe(false);
    expect(pkg.build?.asar).toBe(true);
  });

  it('keeps CLI startup separate from the reusable server', () => {
    const index = readFileSync('src/terminal/index.ts', 'utf-8').replace(/\r\n/g, '\n');
    const server = readFileSync('src/terminal/server.ts', 'utf-8');

    expect(server).toContain('export async function startServer');
    expect(index).toContain("import { startServer } from './server.js'");
    expect(index).toContain('let port = 0');
    expect(index).toContain("let host = '127.0.0.1'");
    expect(index).toContain("args[i] === '--host'");
    expect(index).toContain("args[i] === '--no-auth'");
    expect(index).toContain('startServer({');
    expect(index).toContain('port,\n    host,\n    token,\n    noAuth,');
  });

  it('starts the shared server from the Electron main process', () => {
    const main = readFileSync('src/terminal/electron/main.ts', 'utf-8');
    const preload = readFileSync('src/terminal/electron/preload.cts', 'utf-8');

    expect(main).toContain("import { app, BrowserWindow");
    expect(main).toContain('ipcMain');
    expect(main).toContain('startServer');
    expect(main).toContain("../server.js");
    expect(main).toContain('loadURL');
    expect(main).toContain('127.0.0.1');
    expect(main).toContain("desktopBindHost = '127.0.0.1'");
    expect(main).toContain("desktopLoadHost = '127.0.0.1'");
    expect(main).toContain('host: desktopBindHost');
    expect(main).toContain('process.env.ENDLESS_TERMINAL_TOKEN || undefined');
    expect(main).toContain('configured : 0');
    expect(main).toContain('server.port');
    expect(main).toContain("app.getPath('userData')");
    expect(main).toContain('Menu.setApplicationMenu(null)');
    expect(main).toContain('autoHideMenuBar: true');
    expect(main).toContain('frame: false');
    expect(main).toContain("preload: join(currentDir, 'preload.cjs')");
    expect(main).toContain('startDesktopServer');
    expect(main).toContain('mainWindow.setMenu(null)');
    expect(main).toContain('openVideoWindow');
    expect(main).toContain("ipcMain.handle('video-window:open'");
    expect(main).toContain("videoWindow.loadURL");
    expect(main).toContain('/video.html');
    expect(preload).toContain('contextBridge.exposeInMainWorld');
    expect(preload).toContain('endlessDesktop');
    expect(preload).toContain('usesNativeWindowControls');
    expect(preload).toContain('window:toggle-maximize');
    expect(preload).toContain('openVideoWindow');
    expect(preload).toContain('onVideoWindowClosed');
  });

  it('keeps optional heavy modules off the desktop startup path', () => {
    const manager = readFileSync('src/terminal/serial/manager.ts', 'utf-8');
    const session = readFileSync('src/terminal/serial/session.ts', 'utf-8');

    expect(manager).toContain("await import('serialport')");
    expect(manager).not.toContain("import { SerialPort } from 'serialport'");
    expect(session).toContain("await import('serialport')");
    expect(session).not.toContain("import { SerialPort } from 'serialport'");
  });
});
