import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../helpers/p2p-diagnostics.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { Transform } from 'node:stream';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { startServer, type RunningServer } from '../../src/terminal/server.js';
import { createCloudDeviceClient, type CloudDeviceClient } from '../../src/cli/cloud-tunnel.js';
import { CliError } from '../../src/cli/client.js';
import { bridgeDataChannel } from '../../src/common/cloud/p2p.js';

// 串口一律 mock：CI（Linux）上没有 COM3，真实 SerialPort 会因打不开设备而失败。
vi.mock('serialport', () => ({
  SerialPort: Object.assign(function MockSerialPort(this: any, options: { path: string }) {
    this.path = options.path;
    this.isOpen = true;
    this.open = (cb: (err?: Error | null) => void) => cb(null);
    this.close = (cb: () => void) => { this.isOpen = false; cb(); };
    this.write = (_data: Buffer, cb: (err?: Error | null) => void) => cb(null);
    this.on = () => {};
    this.removeListener = () => {};
  } as any, { list: () => Promise.resolve([{ path: 'COM3', manufacturer: 'FTDI' }]) }),
}));

const CLOUD_TOKEN = 'local-cloud-test-token';
const execFileAsync = promisify(execFile);
const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'endlesst-p2p-'));
  dirs.push(dir);
  return dir;
}

async function fixture(useStun = true): Promise<{ cloud: CloudServerHandle; server: RunningServer; cloudUrl: string }> {
  const dir = tempDir();
  const cloud = await startCloudServer({
    port: 0,
    host: '127.0.0.1',
    configDir: join(dir, 'cloud'),
    version: 'test',
    configOverrides: { token: CLOUD_TOKEN, stunAddr: useStun ? '127.0.0.1' : '' },
  });
  await cloud.security.setEnrollmentMode('auto');
  cleanups.push(() => cloud.close());
  const cloudUrl = `ws://127.0.0.1:${cloud.port}`;
  // 测试显式连接本机 Cloud，不启用默认云端 agent。
  const server = await startServer({
    configDir: join(dir, 'terminal'),
    capturesDir: join(dir, 'captures'),
    agent: { enabled: false },
  });
  cleanups.push(() => server.close());
  await server.agent.configure({ enabled: true, mode: 'custom', cloudUrl });
  const deadline = Date.now() + 5000;
  while (!server.agent.status().connected && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  expect(server.agent.status().connected).toBe(true);
  return { cloud, server, cloudUrl };
}

function connect(cloudUrl: string, server: RunningServer, transport: 'auto' | 'p2p' | 'relay', token = server.generatedToken, p2pTimeoutMs = 5000, clientId?: string): Promise<CloudDeviceClient> {
  return createCloudDeviceClient({ cloudUrl, cloudToken: CLOUD_TOKEN, deviceId: server.deviceId, deviceToken: token, transport, p2pTimeoutMs, clientId });
}

// 正常 ICE/DTLS 握手使用独立于故障注入的时间预算；不靠整条用例重试掩盖失败。
describe('node-datachannel P2P 通道', () => {
  it('发送时 DataChannel 关闭会清理本机连接', () => {
    const socket = new net.Socket();
    const channel = {
      setBufferedAmountLowThreshold: vi.fn(),
      isOpen: () => true,
      sendMessageBinary: vi.fn(() => { throw new Error('DataChannel is closed'); }),
      close: vi.fn(),
      onOpen: vi.fn(),
      onBufferedAmountLow: vi.fn(),
      onClosed: vi.fn(),
      onError: vi.fn(),
      onMessage: vi.fn(),
    } as unknown as Parameters<typeof bridgeDataChannel>[0];

    expect(() => bridgeDataChannel(channel, socket)).not.toThrow();
    expect(socket.destroyed).toBe(true);
    expect(channel.close).toHaveBeenCalledOnce();
  });

  it('真实 CLI 进程的 doctor 报告 P2P 且正常退出', async () => {
    const { server, cloudUrl } = await fixture();
    const configPath = join(tempDir(), 'cli-servers.json');
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      default: 'device',
      servers: [{ name: 'device', cloud: 'cloud', deviceId: server.deviceId, token: server.generatedToken, transport: 'p2p' }],
      clouds: [{ name: 'cloud', url: cloudUrl, token: CLOUD_TOKEN }],
    }));
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'device', 'status', '--json'], {
        cwd: process.cwd(),
        env: { ...process.env, ENDLESS_TERMINAL_CLIENT_CONFIG: configPath },
        timeout: 15_000,
      }));
    } catch (error) {
      // 子进程失败时 execFile 的默认信息只有命令行；带上 stderr/stdout，CI 日志里才能看出为什么退出。
      const failure = error as { stdout?: string; stderr?: string; message: string; code?: number | string; signal?: string; killed?: boolean };
      throw new Error(`CLI 进程失败：${failure.message}\n退出码: ${failure.code} 信号: ${failure.signal} 被杀: ${failure.killed}\nstderr: ${failure.stderr ?? ''}\nstdout: ${failure.stdout ?? ''}`);
    }
    const doctor = JSON.parse(stdout);
    expect(doctor.transport).toBe('p2p');
    expect(doctor.deviceId).toBe(server.deviceId);
    expect(doctor.rpcLatencyMs).toBeGreaterThanOrEqual(0);
    expect(doctor.connection).toMatchObject({ source: 'inline', requestedTransport: 'p2p', transport: 'p2p', fallbackReason: null });
    // 产品允许三次握手；真实 UDP 调度不保证首次成功，但最终必须保持直连。
    expect(doctor.connection.p2pAttempts).toBeGreaterThanOrEqual(1);
    expect(doctor.connection.p2pAttempts).toBeLessThanOrEqual(3);
    expect(stdout).not.toContain(CLOUD_TOKEN); expect(stdout).not.toContain(server.generatedToken);
  }, 20_000);

  it('STUN/ICE 直连后设备 RPC 正常，分片大载荷且 Cloud 不承载数据帧', async () => {
    const { cloud, server, cloudUrl } = await fixture();
    expect(cloud.stun?.port).toBeGreaterThan(0);
    const relayed = vi.spyOn(cloud.channels, 'routeFrame');
    const device = await connect(cloudUrl, server, 'auto');
    cleanups.push(() => device.close());
    expect(device.transport, JSON.stringify(device.client.connectionDiagnostics?.())).toBe('p2p');
    expect((await device.client.capabilities()).deviceId).toBe(server.deviceId);
    const text = 'bytes-'.repeat(20_000);
    const set = await device.client.call<{ commands: Array<{ name: string; data: string }> }>('config.commands.set', { commands: [{ name: 'bulk', data: text }] });
    expect(set.commands[0].data).toBe(text);
    const frame = Buffer.alloc(128 * 1024, 0xa5);
    const filePath = join(tempDir(), 'fixture.jpg');
    writeFileSync(filePath, frame);
    vi.spyOn(server.videoManager, 'captureFrame').mockResolvedValue({
      captureId: 'fixture-capture', deviceId: 'fixture-camera', deviceName: 'Fixture camera', backend: 'ffmpeg-dshow',
      fileName: 'fixture.jpg', filePath, mimeType: 'image/jpeg', bytes: frame.length,
      elapsedMs: 1, frameTimestamp: new Date().toISOString(), source: 'device', createdAt: new Date().toISOString(),
    });
    const capture = await device.client.call<{ capture: { dataBase64: string } }>('video.capture', { deviceId: 'fixture-camera' });
    expect(Buffer.from(capture.capture.dataBase64, 'base64')).toEqual(frame);
    expect(relayed).not.toHaveBeenCalled();
    await device.close();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(cloud.channels.channelCount()).toBe(0);
    expect(server.agent.status().channels).toEqual([]);
  }, 15_000);

  it('管理员封禁在线设备后关闭 P2P 通道，解封后 Agent 自动重连', async () => {
    const { cloud, server, cloudUrl } = await fixture();
    const device = await connect(cloudUrl, server, 'p2p');
    cleanups.push(() => device.close());
    expect(device.transport).toBe('p2p');
    expect(cloud.channels.channelCount()).toBeGreaterThan(0);
    const origin = `http://127.0.0.1:${cloud.port}`;
    const post = (path: string, body: unknown, cookie?: string, csrf?: string) => fetch(`${origin}${path}`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}) }, body: JSON.stringify(body),
    });
    const password = (await readFile(cloud.security.initialPasswordPath, 'utf8')).trim();
    const login = await post('/api/admin/login', { username: 'admin', password });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const csrf = (await login.json() as { csrfToken: string }).csrfToken;
    const changed = await post('/api/admin/password', { currentPassword: password, newPassword: 'new-admin-password-123' }, cookie, csrf);
    const nextCookie = changed.headers.get('set-cookie')!.split(';')[0];
    const nextCsrf = (await changed.json() as { csrfToken: string }).csrfToken;
    const ban = await post(`/api/admin/devices/${server.deviceId}/ban`, { reason: 'P2P 封禁测试', expiresAt: null }, nextCookie, nextCsrf);
    expect(ban.status).toBe(200);
    const deadline = Date.now() + 3000;
    while ((cloud.channels.channelCount() || server.agent.status().channels.length) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    expect(cloud.channels.channelCount()).toBe(0);
    expect(server.agent.status().channels).toEqual([]);
    await expect(device.client.capabilities()).rejects.toThrow();
    const rejectedDeadline = Date.now() + 5000;
    while (!server.agent.status().lastError?.includes('封禁') && Date.now() < rejectedDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(server.agent.status().lastError).toContain('封禁');
    const unban = await fetch(`${origin}/api/admin/devices/${server.deviceId}/ban`, {
      method: 'DELETE', headers: { origin, cookie: nextCookie, 'x-csrf-token': nextCsrf },
    });
    expect(unban.status).toBe(200);
    const reconnectDeadline = Date.now() + 6000;
    while (!server.agent.status().connected && Date.now() < reconnectDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(server.agent.status().connected).toBe(true);
  }, 20_000);

  it('P2P 隧道的 CLI 身份跨连接保留：相同 clientId 的后续连接仍是会话写入者', async () => {
    const { server, cloudUrl } = await fixture();
    const tunnelSession = async (clientId: string, open: boolean): Promise<{ mode?: string }> => {
      const device = await connect(cloudUrl, server, 'p2p', server.generatedToken, 5000, clientId);
      try {
        if (open) await device.client.call('session.open', { port: 'COM3', baudRate: 115200 });
        const health = await device.client.call<{ sessions: Array<{ port: string; mode?: string }> }>('system.health');
        return health.sessions.find(session => session.port === 'COM3') ?? {};
      } finally { await device.close(); }
    };
    // 第一条隧道 connect（对应 serial connect）：成为 owner。
    expect((await tunnelSession('b'.repeat(32), true)).mode).toBe('owner');
    // 第二条隧道同一持久 clientId、只读查询（对应 serial status）：仍被识别为 owner，不再退化为 observer。
    expect((await tunnelSession('b'.repeat(32), false)).mode).toBe('owner');
    // 不同 clientId 不共享参与权。
    expect((await tunnelSession('c'.repeat(32), false)).mode).toBeUndefined();
  }, 20_000);

  it('错误设备 token 在 P2P 握手被拒，不能转成中继绕过鉴权', async () => {
    const { server, cloudUrl } = await fixture();
    await expect(connect(cloudUrl, server, 'auto', 'wrong-token')).rejects.toMatchObject({ code: 'AUTH_FAILED' } satisfies Partial<CliError>);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(server.agent.status().channels).toEqual([]);
  }, 15_000);

  it('ICE 失败回落中继时也必须先校验设备 token', async () => {
    const { cloud, server, cloudUrl } = await fixture();
    const originalRoute = cloud.channels.routeSignal.bind(cloud.channels);
    vi.spyOn(cloud.channels, 'routeSignal').mockImplementation((from, message) => message.type === 'p2p.offer' ? true : originalRoute(from, message));
    await expect(connect(cloudUrl, server, 'auto', 'wrong-token', 500)).rejects.toMatchObject({ code: 'AUTH_FAILED' } satisfies Partial<CliError>);
    const deadline = Date.now() + 3000;
    while (server.agent.status().channels.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    expect(server.agent.status().channels).toEqual([]);
  }, 15_000);

  it('auto 直连失败三次后回退 Cloud relay；强制 p2p 失败不回退', async () => {
    const { cloud, server, cloudUrl } = await fixture();
    const originalRoute = cloud.channels.routeSignal.bind(cloud.channels);
    vi.spyOn(cloud.channels, 'routeSignal').mockImplementation((from, message) => message.type === 'p2p.offer' ? true : originalRoute(from, message));
    const open = vi.spyOn(cloud.channels, 'openChannel');
    const device = await connect(cloudUrl, server, 'auto', server.generatedToken, 500);
    cleanups.push(() => device.close());
    expect(device.transport).toBe('relay');
    expect((await device.client.capabilities()).deviceId).toBe(server.deviceId);
    expect(device.client.connectionDiagnostics!()).toMatchObject({ transport: 'relay', p2pAttempts: 3, fallbackReason: 'ICE_TIMEOUT' });
    expect(cloud.metrics.snapshot(cloud.channels.activeUsage()).connections.p2pFailed).toBe(3);
    expect(open.mock.calls.filter(([, message]) => message.transport === 'p2p')).toHaveLength(3);
    // relay 的两次 open：隧道建立时的可达性预检 + capabilities 的实际数据通道。
    expect(open.mock.calls.filter(([, message]) => message.transport === 'relay')).toHaveLength(2);
    await expect(connect(cloudUrl, server, 'p2p', server.generatedToken, 500)).rejects.toMatchObject({ code: 'P2P_UNAVAILABLE' } satisfies Partial<CliError>);
    expect(open.mock.calls.filter(([, message]) => message.transport === 'p2p')).toHaveLength(6);
    expect(open.mock.calls.filter(([, message]) => message.transport === 'relay')).toHaveLength(2);
  }, 15_000);

  it('Cloud 未配置 STUN 时直接使用 relay，强制 p2p 明确失败', async () => {
    const { cloud, server, cloudUrl } = await fixture(false);
    expect(cloud.stun?.port).toBeUndefined();
    const device = await connect(cloudUrl, server, 'auto');
    cleanups.push(() => device.close());
    expect(device.transport).toBe('relay');
    expect(device.client.connectionDiagnostics!()).toMatchObject({ requestedTransport: 'auto', p2pAttempts: 0, fallbackReason: 'P2P_UNAVAILABLE' });
    await expect(connect(cloudUrl, server, 'p2p')).rejects.toMatchObject({ code: 'P2P_UNAVAILABLE' } satisfies Partial<CliError>);
  }, 15_000);

  it('控制面延迟时，短 P2P RPC 退出仍先确认成功，不被误记为建立失败', async () => {
    const { cloud, server } = await fixture();
    const sockets = new Set<net.Socket>();
    const proxy = net.createServer(source => {
      const target = net.connect(cloud.port, '127.0.0.1');
      for (const socket of [source, target]) { sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); }
      const delayed = new Transform({ transform(chunk, _encoding, callback) { setTimeout(() => callback(null, chunk), 100); } });
      source.pipe(delayed).pipe(target); target.pipe(source);
      source.on('close', () => { delayed.destroy(); target.destroy(); }); target.on('close', () => source.destroy());
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
    const port = (proxy.address() as net.AddressInfo).port;
    const device = await createCloudDeviceClient({ cloudUrl: `ws://127.0.0.1:${port}`, cloudToken: CLOUD_TOKEN, deviceId: server.deviceId, deviceToken: server.generatedToken, transport: 'p2p', p2pTimeoutMs: 5000 });
    cleanups.push(() => device.close());
    expect((await device.client.capabilities()).deviceId).toBe(server.deviceId);
    const attempts = device.client.connectionDiagnostics!().p2pAttempts;
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(attempts).toBeLessThanOrEqual(3);
    await device.close();
    // 客户端关闭握手完成后，Cloud 的 close 事件仍可能等待下一轮事件循环。
    await expect.poll(() => cloud.channels.channelCount(), { timeout: 3000 }).toBe(0);
    // 系统可能真实重试 ICE；只能计入成功之前的失败，正常退出不得新增失败。
    expect(cloud.metrics.snapshot(cloud.channels.activeUsage()).connections).toMatchObject({ p2p: 1, p2pFailed: attempts - 1, activeP2p: 0, p2pSuccessRate: 1 / attempts });
    expect(cloud.metrics.snapshot(cloud.channels.activeUsage()).relay.usedBytes).toBe(0);
  }, 15_000);
});
