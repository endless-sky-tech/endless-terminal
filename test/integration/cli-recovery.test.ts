import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer, type RunningServer } from '../../src/terminal/server.js';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { readDaemonState, daemonCommand, type DaemonState } from '../../src/cli/daemon.js';
import { resolveClient } from '../../src/cli/servers.js';
import type { DeviceClient } from '../../src/cli/client.js';

vi.mock('serialport', () => ({ SerialPort: Object.assign(function () {}, { list: async () => [] }) }));
let dir: string, cloud: CloudServerHandle, terminal: RunningServer, daemon: ChildProcess;
const clients: DeviceClient[] = [];
const daemonStartupTimeout = process.platform === 'win32' ? 30_000 : 15_000;
async function wait<T>(read: () => Promise<T>, valid: (value: T) => boolean, timeout = 15_000): Promise<T> {
  const end = Date.now() + timeout;
  let value: T;
  do { value = await read(); if (valid(value)) return value; await new Promise(resolve => setTimeout(resolve, 50)); } while (Date.now() < end);
  throw new Error('Recovery condition did not become ready');
}
// 钩子覆盖服务注册、真实 CLI 子进程启动以及首次隧道握手。
beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), 'test/.tmp-recovery-test-'));
  cloud = await startCloudServer({ port: 0, host: '127.0.0.1', configDir: join(dir, 'cloud'), version: 'test', configOverrides: { token: 'recovery-private-cloud' } });
  await cloud.security.setEnrollmentMode('auto');
  terminal = await startServer({ port: 0, configDir: join(dir, 'terminal'), capturesDir: join(dir, 'captures'), agent: { enabled: false } });
  await terminal.agent.configure({ enabled: true, mode: 'custom', cloudUrl: `ws://127.0.0.1:${cloud.port}` });
  await wait(async () => terminal.agent.status(), value => value.connected);
  vi.stubEnv('ENDLESS_TERMINAL_CLIENT_CONFIG', join(dir, 'cli-servers.json'));
  await writeFile(join(dir, 'cli-servers.json'), JSON.stringify({ version: 1, default: 'bench', servers: [{ name: 'bench', cloud: 'local', deviceId: terminal.deviceId, token: terminal.generatedToken, transport: 'relay' }], clouds: [{ name: 'local', url: `ws://127.0.0.1:${cloud.port}`, token: cloud.config.token }] }));
  // 使用真实 CLI 子进程维护常驻隧道；所有 Cloud 与 Terminal 都只在回环监听。
  daemon = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', '__connection-worker', 'bench'], { cwd: process.cwd(), env: process.env, stdio: 'ignore', windowsHide: true });
  await wait(readDaemonState, value => Boolean(value?.tunnels.bench), daemonStartupTimeout);
}, 20_000 + daemonStartupTimeout);
afterEach(async () => {
  for (const client of clients.splice(0)) await client.dispose();
  if (daemon && daemon.exitCode === null) {
    await daemonCommand('connection stop', {});
    if (daemon.exitCode === null) await new Promise<void>(resolve => { daemon.once('exit', () => resolve()); setTimeout(() => { if (daemon.exitCode === null) daemon.kill(); resolve(); }, 2000).unref(); });
  }
  await terminal?.close(); await cloud?.close(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true });
});
async function client() { const value = await resolveClient({ device: terminal.deviceId }); clients.push(value); return value; }

it('真实常驻 CLI 在 Cloud 重启后自动恢复，设备身份与宿主机 shell 会话保留', async () => {
  const first = await client(), initial = await readDaemonState() as DaemonState;
  expect(first.connectionDiagnostics!().source).toBe('daemon');
  const shell = await first.call<{ streamId: string }>('host.shell.open', { rows: 24, cols: 80 });
  const deviceId = terminal.deviceId, token = terminal.generatedToken, registration = JSON.parse(await readFile(join(dir, 'terminal/svr-config.json'), 'utf8')).agent.registrationToken;
  expect(typeof registration).toBe('string'); expect(terminal.agent.status().pairingStatus).toBe('paired');
  await first.dispose();
  const port = cloud.port; await cloud.close();
  await wait(readDaemonState, state => Boolean(state && !state.tunnels.bench));
  cloud = await startCloudServer({ port, host: '127.0.0.1', configDir: join(dir, 'cloud'), version: 'test' });
  const restored = await wait(readDaemonState, state => Boolean(state?.tunnels.bench && state.tunnels.bench.establishedAt !== initial.tunnels.bench.establishedAt));
  expect(restored?.pid).toBe(initial.pid);
  const next = await client(); expect((await next.capabilities()).deviceId).toBe(deviceId);
  expect(next.clientId).toBe(first.clientId); expect(terminal.generatedToken).toBe(token);
  expect(JSON.parse(await readFile(join(dir, 'terminal/svr-config.json'), 'utf8')).agent.registrationToken).toBe(registration);
  expect(await next.call('host.shell.attach', { streamId: shell.streamId })).toMatchObject({ streamId: shell.streamId });
  await next.call('host.shell.close', { streamId: shell.streamId });
  expect(await next.call('host.exec', { command: "node -e \"process.stdout.write('recovered')\"" })).toMatchObject({ stdout: 'recovered', exitCode: 0 });
  const stateText = await readFile(join(dir, 'cloud-daemon.json'), 'utf8');
  expect(stateText).not.toContain(token); expect(stateText).not.toContain(cloud.config.token);
}, 30_000);

it('Terminal 重启后复用持久身份与设备秘钥，常驻隧道仍能创建新 RPC 通道', async () => {
  const first = await client(), deviceId = terminal.deviceId;
  expect((await first.capabilities()).deviceId).toBe(deviceId); await first.dispose();
  const registration = JSON.parse(await readFile(join(dir, 'terminal/svr-config.json'), 'utf8')).agent.registrationToken;
  const before = JSON.parse(await readFile(join(dir, 'terminal/svr-auth.json'), 'utf8')).token;
  await terminal.close();
  terminal = await startServer({ port: 0, configDir: join(dir, 'terminal'), capturesDir: join(dir, 'captures'), agent: { enabled: false } });
  await terminal.agent.configure({ enabled: true }); await wait(async () => terminal.agent.status(), value => value.connected);
  // relay 可保留监听端点；以实际只读 RPC 恢复为准，不要求重建整个隧道。
  const next = await wait(async () => {
    let candidate: DeviceClient | undefined;
    try {
      candidate = await client();
      await candidate.capabilities();
      if (candidate.connectionDiagnostics!().source === 'daemon') return candidate;
    } catch (error) {
      if (!['CONNECTION_CLOSED', 'CONNECTION_FAILED', 'REQUEST_TIMEOUT'].includes((error as { code?: string }).code ?? '')) throw error;
    }
    await candidate?.dispose();
    // 恢复期间限制真实 RPC 探测频率，避免尚未就绪时反复直连触发 Cloud 的分钟限流。
    await new Promise(resolve => setTimeout(resolve, 500));
    return undefined;
  }, value => Boolean(value));
  expect((await next!.capabilities()).deviceId).toBe(deviceId);
  expect(JSON.parse(await readFile(join(dir, 'terminal/svr-auth.json'), 'utf8')).token).toBe(before);
  expect(JSON.parse(await readFile(join(dir, 'terminal/svr-config.json'), 'utf8')).agent.registrationToken).toBe(registration);
  expect(await next!.health()).toBeTruthy();
}, 30_000);
