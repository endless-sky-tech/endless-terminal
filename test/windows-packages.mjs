// 仅在临时 Windows 执行器上安装，使用隔离的应用目录和回环地址。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { DeviceClient } from '../dist/cli/client.js';

assert.ok(process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' && process.env.BUILD_ENVIRONMENT === 'github-hosted');
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const { version } = await json('package.json');
const root = await mkdtemp(join(tmpdir(), 'terminal test '));
const work = resolve('output/windows'), cli = join(work, 'endlesst-cli.exe');
const setup = resolve(`release/Endless.Terminal-Setup-${version}-x64.exe`);
const portable = resolve(`release/Endless.Terminal-Portable-${version}-x64.exe`);
const installed = join(root, 'installed app', 'endless-terminal.exe');
const env = { ...process.env, ENDLESS_TERMINAL_PORT: '0', ENDLESS_TERMINAL_AUTO_REGISTER: '0',
  ENDLESST_NO_UPDATE_CHECK: '1', ENDLESST_RELEASE_BASE: 'https://127.0.0.1:1/releases' };
// PowerShell 7 的模块路径不能直接传给 Windows PowerShell 5.1。让子进程加载自己的系统模块。
for (const key of Object.keys(env)) if (key.toUpperCase() === 'PSMODULEPATH') delete env[key];
async function digest(file) {
  const data = await readFile(file);
  return { sha256: createHash('sha256').update(data).digest('hex'), size: data.length };
}

const prefix = join(root, 'cli');
await writeFile(cli + '.sha256', (await digest(cli)).sha256 + '  endlesst-cli.exe\n');
execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/install.ps1',
  '-Version', version, '-Package', cli, '-Prefix', prefix], { env, timeout: 90000 });
const cliEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !['PATH', 'APPDATA'].includes(name.toUpperCase())));
Object.assign(cliEnv, { APPDATA: root, PATH: join(process.env.SystemRoot, 'System32') });
const installedCli = join(prefix, 'endlesst-cli.exe');
assert.equal(execFileSync(installedCli, ['--version'], { env: cliEnv, encoding: 'utf8' }).trim(), version);
assert.match(execFileSync(installedCli, ['schema', 'bench'], { env: cliEnv, encoding: 'utf8' }), /capture/);

const profile = join(root, 'profile');
const identity = join(profile, 'svr-identity.json'), config = join(profile, 'svr-config.json');
await mkdir(profile);
await writeFile(identity, JSON.stringify({ deviceId: 'dev-0000000000000042' }));
await writeFile(config, JSON.stringify({ agent: { enabled: false } }));

async function launch(binary) {
  const allocator = createServer();
  await new Promise(resolve => allocator.listen(0, '127.0.0.1', resolve));
  const { port } = allocator.address();
  await new Promise(resolve => allocator.close(resolve));
  const child = spawn(binary, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1', '--background'], { env, stdio: 'ignore', windowsHide: true });
  const exit = new Promise((done, reject) => { child.once('exit', done); child.once('error', reject); });
  let browser, client;
  try {
    const until = Date.now() + 60000;
    let page;
    while (Date.now() < until && child.exitCode === null) {
      await delay(250);
      if (!browser) {
        browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 2500 }).catch(() => null);
      }
      page = browser?.contexts().flatMap(context => context.pages()).find(p => p.url().startsWith('http://127.0.0.1:'));
      if (page) break;
    }
    assert.ok(page, 'No desktop window in the isolated profile');
    // 主窗口完成导航后才关闭，避免在 Electron 加载预览页期间打断启动。
    await page.waitForLoadState('load');
    await page.waitForSelector('#access-scope', { state: 'attached' });
    await page.waitForFunction(() => globalThis.endlessDesktop?.isDesktop);
    client = new DeviceClient(page.url());
    const capabilities = await client.capabilities();
    assert.equal(capabilities.version, version);
    assert.equal(capabilities.deviceId, 'dev-0000000000000042');
    assert.ok(capabilities.methods.includes('bench.control'));
    assert.equal(capabilities.methods.includes('system.update.check'), binary === installed);
    assert.equal((await json(identity)).deviceId, 'dev-0000000000000042');
    const prefs = await client.call('system.desktop.get');
    assert.equal(prefs.keepRunning, false);
    await client.dispose();
    const closed = page.waitForEvent('close', { timeout: 20000 });
    // 先让调试调用返回，避免窗口关闭与该次调用的响应竞争。
    await page.evaluate(() => { setTimeout(() => globalThis.endlessDesktop.close(), 100); });
    await closed;
    console.log('Application window closed');
    await browser.close().catch(() => {});
    // 便携版还需由 NSIS 启动器清理整个解压目录。窗口和外层进程分别验收。
    const timeout = binary === portable ? 120000 : 20000;
    assert.equal(await Promise.race([exit, delay(timeout, 'launcher exit timeout', { ref: false })]), 0);
    console.log('Launcher exited successfully');
  } finally {
    await browser?.close().catch(() => {});
    if (child.exitCode === null) execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
  }
}

let saved;
for (let attempt = 0; attempt < 2; attempt++) {
  console.log(attempt ? 'Testing overlay installation' : 'Testing first installation');
  execFileSync(setup, ['/S', '/currentuser', '/D=' + join(root, 'installed app')], { env, timeout: 180000, stdio: 'ignore' });
  await launch(installed);
  const settings = await json(config);
  assert.equal(settings.agent.enabled, false);
  if (saved) assert.deepEqual(settings, saved);
  saved = settings;
}
console.log('Testing portable application');
await launch(portable);
await writeFile(join(work, 'test-results.json'), JSON.stringify({
  version, commit: process.env.GITHUB_SHA, buildRun: process.env.GITHUB_RUN_ID, node: process.version,
  nsisInstalled: true, overlayInstallation: true, identityAndConfigPreserved: true, nativeWindowsVerified: true,
  installedExecutable: await digest(installed), actualInstaller: await digest(setup), portable: await digest(portable),
  cli: await digest(cli), passed: true
}, null, 2));
