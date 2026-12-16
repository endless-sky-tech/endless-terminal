import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { setupDeviceRpc } from '../../src/terminal/api/device-rpc.js';
import { createGatewayHarness } from '../helpers/gateway-harness.js';
import { daemonCommand, daemonPidAlive, daemonStatePath, readDaemonState, type DaemonState } from '../../src/cli/daemon.js';
import { resolveClient } from '../../src/cli/servers.js';

vi.mock('serialport', () => ({ SerialPort: class { static list() { return Promise.resolve([]); } } }));

const DEVICE_ID = 'dev-0000000000000042';

async function writeServersFixture(configPath: string): Promise<void> {
  await writeFile(configPath, `${JSON.stringify({
    version: 1,
    servers: [{ name: 'dev1', cloud: 'h1', deviceId: DEVICE_ID }],
    clouds: [{ name: 'h1', url: 'ws://127.0.0.1:9/' }],
  }, null, 2)}\n`);
}

async function writeDaemonFixture(state: DaemonState): Promise<void> {
  await writeFile(daemonStatePath(), `${JSON.stringify(state, null, 2)}\n`);
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const pid = child.pid!;
  await new Promise(resolve => child.once('exit', resolve));
  return pid;
}

describe('cloud 常驻连接（issue 2026-09-29 #1）', () => {
  let dir: string;
  let app: ReturnType<typeof Fastify>;
  let url: string;
  let rpcTransport: ReturnType<typeof setupDeviceRpc>;
  let harness: Awaited<ReturnType<typeof createGatewayHarness>>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'endlesst-daemon-'));
    process.env.ENDLESS_TERMINAL_CLIENT_CONFIG = join(dir, 'cli-servers.json');
    await writeServersFixture(process.env.ENDLESS_TERMINAL_CLIENT_CONFIG);
    delete process.env.ENDLESS_TERMINAL_URL;
    harness = await createGatewayHarness({ deviceId: DEVICE_ID });
    app = Fastify({ forceCloseConnections: true });
    await app.listen({ host: '127.0.0.1', port: 0 });
    url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    rpcTransport = setupDeviceRpc(app.server, harness.gateway, undefined);
  });

  afterEach(async () => {
    await rpcTransport.close();
    await app.close();
    await harness.close();
    delete process.env.ENDLESS_TERMINAL_CLIENT_CONFIG;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    vi.restoreAllMocks();
  });

  it('resolveClient 优先附着常驻隧道，不触发内联 cloud 建连', async () => {
    await writeDaemonFixture({
      version: 3,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      tunnels: { dev1: { url, token: 'fixture-daemon-token', transport: 'relay', cloud: 'h1', deviceId: DEVICE_ID, establishedAt: new Date().toISOString(), diagnostics: { source: 'daemon', requestedTransport: 'relay', transport: 'relay', p2pAttempts: 0, turnAttempts: 0, iceCandidates: null, fallbackReason: null, establishmentMs: 10, relayUsage: null } } },
    });
    const client = await resolveClient({ device: DEVICE_ID });
    expect(client.transport).toBe('relay');
    // 附着路径直接连常驻隧道端点；cloud 地址（127.0.0.1:9）从未被访问。
    const capabilities = await client.capabilities();
    expect(capabilities.deviceId).toBe(DEVICE_ID);
    await client.dispose();
  });

  it('常驻进程已死时附着被跳过，回落内联建连（此处因 cloud 不可达而失败）', async () => {
    const pid = await deadPid();
    expect(daemonPidAlive(pid)).toBe(false);
    await writeDaemonFixture({
      version: 3,
      pid,
      startedAt: new Date().toISOString(),
      tunnels: { dev1: { url, token: 'fixture-daemon-token', transport: 'relay', cloud: 'h1', deviceId: DEVICE_ID, establishedAt: new Date().toISOString(), diagnostics: { source: 'daemon', requestedTransport: 'relay', transport: 'relay', p2pAttempts: 0, turnAttempts: 0, iceCandidates: null, fallbackReason: null, establishmentMs: 10, relayUsage: null } } },
    });
    await expect(resolveClient({ device: DEVICE_ID })).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    // 内联路径失败后不残留常驻状态判定。
    const state = await readDaemonState();
    expect(state?.pid).toBe(pid);
  });

  it('deviceId 不匹配的常驻隧道不被附着', async () => {
    await writeDaemonFixture({
      version: 3,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      tunnels: { dev1: { url, token: 'fixture-daemon-token', transport: 'relay', cloud: 'h1', deviceId: 'dev-0000000000000099', establishedAt: new Date().toISOString(), diagnostics: { source: 'daemon', requestedTransport: 'relay', transport: 'relay', p2pAttempts: 0, turnAttempts: 0, iceCandidates: null, fallbackReason: null, establishmentMs: 10, relayUsage: null } } },
    });
    await expect(resolveClient({ device: DEVICE_ID })).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
  });

  it('connection status/stop 识别陈旧状态并清理', async () => {
    const pid = await deadPid();
    await writeDaemonFixture({ version: 3, pid, startedAt: new Date().toISOString(), tunnels: {} });
    const status = await daemonCommand('connection status', {}) as { running: boolean; staleState?: boolean };
    expect(status.running).toBe(false);
    expect(status.staleState).toBe(true);

    const stopped = await daemonCommand('connection stop', {}) as { running: boolean; stopped: boolean; cleanedStaleState?: boolean };
    expect(stopped).toMatchObject({ running: false, stopped: true, cleanedStaleState: true });
    await expect(readFile(daemonStatePath(), 'utf8')).rejects.toThrow();
  });

  it('没有 cloud 条目时 daemon start 直接报参数错误', async () => {
    await writeFile(process.env.ENDLESS_TERMINAL_CLIENT_CONFIG, `${JSON.stringify({ version: 1, servers: [] })}\n`);
    await expect(daemonCommand('connection start', {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
