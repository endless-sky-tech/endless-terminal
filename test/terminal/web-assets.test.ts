import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { messages } from '../../src/terminal/web/locales.js';

describe('Web UI build assets', () => {
  it('build script copies browser assets into dist', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf-8')) as {
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const svrPkg = JSON.parse(readFileSync('packages/terminal/package.json', 'utf-8')) as {
      scripts: Record<string, string>;
    };
    const copyScript = readFileSync('scripts/copy_web.py', 'utf-8');
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');

    // 浏览器产物由服务端包构建（copy_web.py 以仓库根为基准）。
    expect(svrPkg.scripts.build).toContain('copy_web.py');
    expect(pkg.devDependencies['@xterm/xterm']).toBeDefined();
    expect(pkg.devDependencies['@xterm/addon-fit']).toBeDefined();
    // split.js 只是 copy-web 的构建输入，随浏览器端产物进 dist/terminal/web/vendor。
    expect(pkg.devDependencies['split.js']).toBeDefined();
    expect(copyScript).toContain('@xterm/xterm');
    expect(copyScript).toContain('@xterm/addon-fit');
    expect(copyScript).toContain('split.js');
    expect(html).toContain('/vendor/xterm.css');
    expect(html).toContain('/vendor/xterm.js');
    expect(html).toContain('/vendor/addon-fit.js');
    expect(html).toContain('/vendor/split.min.js');
    expect(html).not.toContain('cdn.jsdelivr.net');
  });

  it('layout subscribes existing terminal ports without referencing private state', () => {
    const terminal = readFileSync('src/terminal/web/terminal.js', 'utf-8');
    const layout = readFileSync('src/terminal/web/layout.js', 'utf-8');

    expect(terminal).toContain('export function getTerminalPorts');
    expect(layout).toContain('getTerminalPorts');
    expect(layout).not.toContain('terminals.keys()');
  });

  it('web UI exposes terminal selection copying controls', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    const terminal = readFileSync('src/terminal/web/terminal.js', 'utf-8');
    const layout = readFileSync('src/terminal/web/layout.js', 'utf-8');
    const css = readFileSync('src/terminal/web/style.css', 'utf-8');

    expect(html).not.toContain('id="btn-copy"');
    expect(html).not.toContain('class="pane-copy"');
    expect(html).toContain('id="terminal-context-menu"');
    expect(html).toContain('data-terminal-action="copy"');
    expect(html).toContain('data-terminal-action="clear"');
    expect(html).toContain('id="copy-status"');
    expect(terminal).toContain('export function getTerminalSelection');
    expect(terminal).toContain('export async function writeClipboardText');
    expect(terminal).toContain('clipboard.writeText');
    expect(layout).toContain('copySelectedText');
    expect(layout).toContain('openTerminalContextMenu');
    expect(layout).toContain('runTerminalContextAction');
    expect(layout).toContain("pane.addEventListener('contextmenu'");
    expect(layout).toContain('isTerminalCopyShortcut');
    expect(layout).not.toContain('btnCopy');
    expect(layout).not.toContain('.pane-copy');
    expect(css).toContain('#copy-status');
    expect(css).toContain('.context-menu');
  });

  it('web UI mounts the macro sidebar without the legacy scripts pane', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    const layout = readFileSync('src/terminal/web/layout.js', 'utf-8');
    const css = readFileSync('src/terminal/web/style.css', 'utf-8');

    expect(html).toContain('id="workspace"');
    expect(html).toContain('id="command-sidebar"');
    expect(html).not.toContain('id="script-command-list"');
    expect(html).not.toContain('id="btn-command-run"');
    expect(html).not.toContain('id="btn-command-save"');
    expect(html).not.toContain('id="btn-command-delete"');

    // 命令库只走 config.commands.* RPC，不再读写 localStorage 旧结构。
    expect(layout).toContain('loadCommandLibrary');
    expect(layout).toContain('saveCommandLibrary');
    expect(layout).toContain('renderCommandLibrary');
    expect(layout).toContain("rpc.call('config.commands.get')");
    expect(layout).toContain("rpc.call('config.commands.set'");
    expect(layout).not.toContain('loadLegacyCommandLibrary');
    expect(layout).not.toContain('mergeCommandLibraries');
    expect(layout).not.toContain('COMMANDS_STORAGE_KEY');
    expect(layout).not.toContain('renderScriptCommandList');
    expect(layout).not.toContain('runSelectedCommand');

    expect(css).toContain('#workspace');
    expect(css).toContain('#command-sidebar');
    expect(css).toContain('.command-item');
  });

  it('does not render the toolbar brand text next to connection controls', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');

    expect(html).not.toContain('class="logo"');
    for (const id of ['send-bar', 'send-input', 'btn-send', 'btn-clear', 'line-ending', 'send-status']) expect(html).not.toContain(`id="${id}"`);
  });

  it('renders workspace tabs with desktop controls and a persistent settings menu', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    const layout = readFileSync('src/terminal/web/layout.js', 'utf-8');
    const css = readFileSync('src/terminal/web/style.css', 'utf-8');

    expect(html).toContain('id="app-menu-button"');
    expect(html).toContain('id="sidebar-shell"');
    expect(html).not.toContain('class="app-title"');
    expect(html).not.toContain('id="toolbar-agent-pairing"');
    expect(html).toContain('id="view-menu-button"');
    expect(html).toContain('id="view-command-sidebar-toggle"');
    expect(html).toContain('<span>Sidebar</span>');
    expect(html).not.toContain('id="btn-sidebar-toggle"');
    expect(html).not.toContain('>File</button>');
    expect(html).not.toContain('>Terminal</button>');
    expect(html).toContain('id="help-menu-button"');
    expect(html).toContain('id="window-controls"');
    expect(html).toContain('data-window-action="minimize"');
    expect(html).toContain('data-window-action="toggle-maximize"');
    expect(html).toContain('data-window-action="close"');
    expect(layout).toContain('viewCommandSidebarToggle');
    expect(layout).toContain('setSidebarCollapsed');
    expect(layout).not.toContain('btnSidebarToggle');
    expect(layout).toContain('initDesktopShell');
    expect(layout).toContain('usesNativeWindowControls');
    expect(layout).toContain('desktopBridge.toggleMaximize');
    expect(css).toContain('.app-menu');
    expect(css).toContain('.menu-check');
    expect(css).not.toContain('#btn-sidebar-toggle');
    expect(css).toContain('body.custom-window-controls .window-controls');
    expect(css).toContain('body.native-window-controls .window-controls { display: none; }');
    expect(css).toContain('--window-controls-width: 138px');
    expect(css).toContain('position: absolute');
    expect(css).toContain('right: 0');
    expect(css).toContain('padding-right: var(--window-controls-width)');
    expect(css).toContain('flex-shrink: 0');
    expect(css).toContain('.window-controls button');
    expect(css).toContain('body.native-window-controls #toolbar');
    expect(css).toContain('-webkit-app-region: drag');
  });

  it('groups all application actions under the settings menu', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    const nav = html.slice(html.indexOf('class="application-menu"'), html.indexOf('</nav>'));
    const menus = Object.fromEntries(nav.split('class="menu-root"').slice(1).map(block => [
      block.match(/id="(\w+)-menu-button"/)![1],
      [...block.matchAll(/<button [^>]*?(?:\bid|data-session-action|data-language)="([\w-]+)"/g)].map(match => match[1]).filter(id => !id.endsWith('-menu-button')),
    ]));
    expect(menus).toEqual({
      session: ['new', 'ssh', 'telnet', 'serial', 'local-shell', 'uvc', 'session-targets'],
      view: ['view-command-sidebar-toggle', 'view-split-sessions-toggle'],
      devices: ['devices-hid-settings', 'devices-power', 'devices-matter', 'devices-media'],
      platform: ['platform-agent-pairing', 'platform-authorized-clients', 'platform-account'],
      settings: ['platform-connection-settings', 'settings-permissions', 'settings-desktop', 'zh', 'en'],
      help: ['help-cli', 'help-update'],
    });
    expect(html).toContain('/menu-bar.js');
    expect(html).not.toContain('id="language-select"');

    // 展开、切换和关闭只在 menu-bar.js；各功能不再自己操作菜单状态。
    const scripts = readdirSync('src/terminal/web').filter(file => file.endsWith('.js') && file !== 'menu-bar.js');
    for (const file of scripts) {
      const source = readFileSync(`src/terminal/web/${file}`, 'utf-8');
      expect(source, file).not.toMatch(/-menu'\)\.hidden|-menu-button'\)\.setAttribute\('aria-expanded'/);
    }
    const menuBar = readFileSync('src/terminal/web/menu-bar.js', 'utf-8');
    expect(menuBar).toContain("'ArrowDown'");
    expect(menuBar).toContain("'ArrowRight'");
    expect(menuBar).toContain("'Escape'");
  });

  it('connects serial sessions through a dialog like the other session types', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    const layout = readFileSync('src/terminal/web/layout.js', 'utf-8');
    const css = readFileSync('src/terminal/web/style.css', 'utf-8');

    // 工作区不再有常驻的串口栏，串口参数只在对话框里出现。
    for (const id of ['serial-quick-connect', 'port-select', 'baud-select', 'btn-connect']) {
      expect(html).not.toContain(`id="${id}"`);
      expect(css).not.toContain(`#${id}`);
    }
    for (const id of ['serial-modal', 'serial-form', 'serial-port', 'serial-refresh', 'serial-baud', 'serial-baud-custom', 'serial-error', 'serial-connect']) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toMatch(/id="welcome-connect"[^>]*data-session-action="serial"/);
    expect(layout).toContain("rpc.call('session.open', { port, baudRate })");
    expect(layout).toContain('setBaudRate');
    expect(layout).toContain('selectedBaudRate');
    // 波特率跟随会话显示在标签上，共享会话加入后再读取。
    expect(layout).toContain('setSessionDetail');
    expect(readFileSync('src/terminal/web/session-sync.js', 'utf-8')).toContain("rpc.call('session.inspect'");
    expect(css).toContain('.session-detail');
  });

  it('界面与 CLI 提示统一使用云平台名称', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    // 界面文案与可复制的 CLI 命令都不能再使用旧名称。
    for (const [en, zh] of Object.entries(messages)) {
      expect(en, en).not.toMatch(/hub/i);
      expect(zh, zh).not.toMatch(/hub/i);
    }
    const body = html.slice(html.indexOf('<body>')).replace(/<pre[\s\S]*?<\/pre>|<script[\s\S]*?<\/script>/g, '');
    expect(body.replace(/<[^>]+>/g, ' ')).not.toMatch(/hub/i);
    for (const [, text] of body.matchAll(/(?:placeholder|title|aria-label|alt)="([^"]*)"/g)) expect(text).not.toMatch(/hub/i);
  });

  it('web UI supports local macro recording and replay controls', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    const layout = readFileSync('src/terminal/web/layout.js', 'utf-8');
    const css = readFileSync('src/terminal/web/style.css', 'utf-8');

    expect(html).toContain('id="macro-status"');
    expect(html).toContain('id="btn-macro-record"');
    expect(html).toContain('id="btn-macro-stop"');
    expect(html).toContain('id="macro-name-input"');
    expect(html).toContain('id="btn-macro-save"');
    expect(html).toContain('id="macro-command-list"');
    expect(html).not.toContain('id="btn-macro-run"');
    expect(html).not.toContain('id="btn-macro-delete"');
    expect(html).toContain('data-macro-action="duplicate"');
    expect(html).not.toContain('data-macro-action="copy"');

    expect(layout).toContain('startMacroRecording');
    expect(layout).toContain('stopMacroRecording');
    expect(layout).toContain('saveRecordedMacro');
    expect(layout).toContain('recordMacroStep');
    expect(layout).toContain('macroNameInput');
    expect(layout).toContain('renderMacroCommandList');
    expect(layout).toContain('playMacroCommand');
    expect(layout).toContain('runSelectedMacro');
    expect(layout).toContain('duplicateMacroCommand');
    expect(layout).toContain("type: 'macro'");
    expect(layout).not.toContain("prompt('Macro name'");

    expect(css).toContain('.macro-status');
    expect(css).toContain('#macro-command-list');
    expect(css).toContain('.recording');
  });

  it('web UI exposes video capture controls', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    const layout = readFileSync('src/terminal/web/layout.js', 'utf-8');
    const controller = readFileSync('src/terminal/web/video-controller.js', 'utf-8');
    const videoWindow = readFileSync('src/terminal/web/video.html', 'utf-8');
    const css = readFileSync('src/terminal/web/style.css', 'utf-8');

    expect(html).toContain('id="uvc-device-select"');
    expect(html).toContain('data-video-control="btn-video-capture"');
    expect(html).toContain('data-video-control="video-live-img"');
    expect(html).toContain('data-video-control="video-captures-list"');
    expect(html).toContain('data-video-control="btn-video-focus"');
    expect(html).toContain('data-video-control="btn-video-fullscreen"');
    expect(html).toContain('data-video-control="btn-video-popout"');
    expect(html).toContain('data-video-control="btn-video-captures-toggle"');
    expect(layout).toContain('createVideoSessions');
    expect(controller).toContain('refreshVideoDevices');
    expect(controller).toContain('captureVideoFrame');
    // 视频设备、抓帧和直播全部走 RPC stream，不再有 /api/video 路由。
    expect(controller).toContain("rpc.call('video.list')");
    expect(controller).toContain("rpc.call('video.capture'");
    expect(controller).not.toContain("rpc.call('video.stream.start'");
    expect(controller).toContain("rpc.call('stream.open', { kind: 'video'");
    expect(controller).toContain("rpc.call('stream.credit'");
    expect(controller).toContain('URL.revokeObjectURL');
    expect(controller).not.toContain('/api/video/');
    expect(controller).toContain('scheduleVideoReconnect');
    expect(controller).toContain('BroadcastChannel');
    expect(controller).toContain('openDetachedWindow');
    expect(videoWindow).toContain('/video-window.js');
    expect(videoWindow).toContain('class="video-window-shell"');
    expect(css).toContain('.video-live-section');
    expect(css).toContain('.captures-list');
    expect(css).toContain('.video-status');
    expect(css).toContain('.video-session-panel');
    expect(css).toContain('body.video-window-shell');
  });

  it('web UI exposes server HID settings controls', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    const layout = readFileSync('src/terminal/web/layout.js', 'utf-8');
    const css = readFileSync('src/terminal/web/style.css', 'utf-8');

    expect(html).toContain('id="devices-menu-button"');
    expect(html).toContain('id="hid-settings-modal"');
    expect(html).toContain('id="hid-keyboard-port"');
    expect(html).toContain('id="hid-mouse-port"');
    expect(html).toContain('id="hid-mouse-absolute-width"');
    expect(html).toContain('id="hid-mouse-absolute-height"');
    expect(html).toContain('id="hid-calibration-status"');
    expect(html).toContain('id="hid-calibration-detail"');
    expect(html).toContain('id="hid-calibration-video-device"');
    expect(html).toContain('id="btn-hid-calibrate"');
    expect(layout).toContain("rpc.call('hid.config.get')");
    expect(layout).toContain("rpc.call('hid.config.set'");
    expect(layout).toContain("rpc.call('hid.calibration.get')");
    expect(layout).toContain("rpc.call('hid.calibration.run'");
    expect(layout).toContain('renderHidCalibrationVideoOptions');
    expect(layout).toContain('videoDeviceId');
    expect(layout).toContain('body.profile?.videoDeviceId');
    expect(layout).toContain('absoluteWidth');
    expect(layout).toContain('absoluteHeight');
    expect(layout).toContain('loadHidCalibrationStatus');
    expect(layout).toContain('runHidCalibration');
    expect(layout).toContain('openHidSettings');
    expect(layout).toContain('saveHidSettings');
    expect(css).toContain('.hid-settings-grid');
    expect(css).toContain('.hid-calibration-panel');
    expect(css).toContain('.hid-calibration-device-field');
  });

  it('web UI combines Cloud registration and device authentication in platform settings', () => {
    const html = readFileSync('src/terminal/web/index.html', 'utf-8');
    const script = readFileSync('src/terminal/web/cloud-settings.js', 'utf-8');
    const platform = readFileSync('src/terminal/web/platform-settings.js', 'utf-8');
    const css = readFileSync('src/terminal/web/style.css', 'utf-8');

    expect(html).toContain('id="platform-connection-settings"');
    expect(html).toContain('id="platform-settings-modal"');
    expect(html).toContain('id="platform-cloud-tab"');
    expect(html).toContain('id="platform-auth-tab"');
    expect(html).not.toContain('id="devices-cloud-settings"');
    expect(html).not.toContain('id="devices-auth-settings"');
    expect(html).toContain('id="cloud-enabled"');
    expect(html).toContain('id="cloud-url"');
    expect(html).toContain('id="registration-token"');
    expect(html).toContain('id="cloud-name"');
    expect(html).toContain('id="btn-cloud-save"');
    expect(html).toContain('/platform-settings.js');
    expect(platform).toContain("from './auth-settings.js'");
    expect(platform).toContain("from './cloud-settings.js'");
    expect(script).toContain("fetch('/api/agent/config'");
    expect(script).toContain("fetch('/api/agent/status'");
    expect(script).toContain('renderStatus');
    expect(script).toContain('pollStatus');
    expect(css).toContain('.cloud-enabled-field');
    expect(css).toContain('.platform-tabs');
  });

  it('restores active sessions reported by the API as connected', () => {
    const layout = readFileSync('src/terminal/web/layout.js', 'utf-8');

    const sync = readFileSync('src/terminal/web/session-sync.js', 'utf-8');
    expect(sync).toContain("entry.status !== 'connected'");
    expect(layout).not.toContain("s.status === 'open'");
  });


});
