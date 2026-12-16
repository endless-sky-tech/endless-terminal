import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { CLOUD_PROTOCOL_VERSION, encodeDataFrame } from '../../src/common/cloud/protocol.js';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';

const DEVICE_ID = 'dev-0000000000000001';
const CLOUD_TOKEN = 'cloud-token-1234567890';
const credentials = new WeakMap<CloudServerHandle, Map<string, string>>();

const tempDirs: string[] = [];
const cleanupTasks: Array<() => Promise<void> | void> = [];
const openSockets: WebSocket[] = [];
afterEach(async () => {
  for (const task of cleanupTasks.splice(0)) await task();
  for (const socket of openSockets.splice(0)) socket.terminate();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'endlesst-cloud-test-'));
  tempDirs.push(dir);
  return dir;
}

async function startCloud(overrides: Record<string, unknown> = {}): Promise<CloudServerHandle> {
  const cloud = await startCloudServer({
    port: 0,
    configDir: makeTempDir(),
    version: 'test',
    configOverrides: { token: CLOUD_TOKEN, ...overrides },
  });
  cleanupTasks.push(() => cloud.close());
  return cloud;
}

class TestWebSocket {
  private readonly socket: WebSocket;
  private queue: Array<Record<string, unknown>> = [];
  private readonly waiters: Array<{ match: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void; timer: NodeJS.Timeout }> = [];
  readonly frames: Buffer[] = [];

  constructor(url: string) {
    this.socket = new WebSocket(url);
    openSockets.push(this.socket);
    this.socket.on('message', (data, isBinary) => {
      if (isBinary) {
        this.frames.push(data as Buffer);
        return;
      }
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      const index = this.waiters.find(waiter => waiter.match(message));
      if (index) {
        clearTimeout(index.timer);
        this.waiters.splice(this.waiters.indexOf(index), 1);
        index.resolve(message);
      } else {
        this.queue.push(message);
      }
    });
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('error', reject);
    });
  }

  socketOn(event: 'message', handler: (data: Buffer, isBinary: boolean) => void): void {
    this.socket.on(event, (data, isBinary) => handler(data as Buffer, isBinary));
  }

  /** 自动应答 cloud 下发的通道打开请求（协商类测试用）。 */
  autoAckChannels(): void {
    this.socketOn('message', (data, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message.type === 'channel.open' && typeof message.channelId === 'number') {
        this.send({ type: 'channel.openAck', channelId: message.channelId, ok: true });
      }
    });
  }

  send(message: Record<string, unknown>): void {
    this.socket.send(JSON.stringify(message));
  }

  sendFrame(channelId: number, payload: Buffer): void {
    this.socket.send(encodeDataFrame(channelId, payload));
  }

  waitFor(match: (m: Record<string, unknown>) => boolean, timeoutMs = 3000): Promise<Record<string, unknown>> {
    const queued = this.queue.findIndex(match);
    if (queued >= 0) return Promise.resolve(this.queue.splice(queued, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待消息超时')), timeoutMs);
      this.waiters.push({ match, resolve, timer });
    });
  }

  waitFrame(timeoutMs = 3000): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (this.frames.length) return resolve(this.frames.shift()!);
      const timer = setTimeout(() => reject(new Error('等待数据帧超时')), timeoutMs);
      const poll = setInterval(() => {
        if (this.frames.length) {
          clearTimeout(timer);
          clearInterval(poll);
          resolve(this.frames.shift()!);
        }
      }, 20);
      setTimeout(() => { clearInterval(poll); }, timeoutMs);
    });
  }

  close(): void {
    this.socket.close();
  }
}

async function hello(socket: TestWebSocket, role: 'agent' | 'cli', token = CLOUD_TOKEN, deviceId?: string): Promise<void> {
  socket.send({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role, token, ...(deviceId ? { deviceId } : {}) });
  const ack = await socket.waitFor(message => message.type === 'helloAck' && message.ok === true);
  expect(ack).toMatchObject({ cloudName: 'endlesst-cloud', cloudVersion: 'test', protocol: CLOUD_PROTOCOL_VERSION });
}

async function registerAgent(socket: TestWebSocket, cloud: CloudServerHandle, deviceId = DEVICE_ID, p2p = false): Promise<Record<string, unknown>> {
  let issued = credentials.get(cloud);
  if (!issued) { issued = new Map(); credentials.set(cloud, issued); }
  let token = issued.get(deviceId);
  if (!token) { token = await cloud.security.issueCredential(deviceId); issued.set(deviceId, token); }
  await hello(socket, 'agent', token, deviceId);
  socket.send({ type: 'register', deviceId, name: 'test-device', version: '1.0.0', capabilities: ['port.list'], p2p });
  return socket.waitFor(message => message.type === 'registerAck');
}

function rest(cloud: CloudServerHandle, path: string, token = CLOUD_TOKEN): Promise<{ status: number; body: any }> {
  return fetch(`http://127.0.0.1:${cloud.port}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }).then(async r => ({ status: r.status, body: await r.json() }));
}

describe('cloud server', () => {
  it('拒绝空白 Cloud token 配置', async () => {
    await expect(startCloud({ token: ' ' })).rejects.toThrow('Cloud token 无效');
  });

  it('REST 鉴权与 info/devices', async () => {
    const cloud = await startCloud();
    const denied = await rest(cloud, '/api/cloud/info', '');
    expect(denied.status).toBe(401);
    const wrong = await rest(cloud, '/api/cloud/info', 'wrong-token');
    expect(wrong.status).toBe(401);
    const info = await rest(cloud, '/api/cloud/info');
    expect(info.status).toBe(200);
    expect(info.body.name).toBe('endlesst-cloud');
    expect(info.body.protocol).toBe(CLOUD_PROTOCOL_VERSION);
    const devices = await rest(cloud, '/api/devices');
    expect(devices.status).toBe(200);
    expect(devices.body.devices).toEqual([]);
  });

  it('上一版云端协议明确返回不兼容错误', async () => {
    const cloud = await startCloud();
    const socket = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await socket.open();
    socket.send({ type: 'hello', v: 7, role: 'cli', token: CLOUD_TOKEN });
    const ack = await socket.waitFor(message => message.type === 'helloAck');
    expect(ack).toMatchObject({ ok: false, code: 'INCOMPATIBLE_SERVER', error: 'Cloud protocol 8 required. Update CLI and Terminal.' });
  });

  it('token 无效时 hello 被拒绝', async () => {
    const cloud = await startCloud();
    const socket = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await socket.open();
    socket.send({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'cli', token: 'bad' });
    const ack = await socket.waitFor(message => message.type === 'helloAck');
    expect(ack.ok).toBe(false);
  });

  it('agent 注册后出现在设备目录，断开后离线', async () => {
    const cloud = await startCloud();
    const agent = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await agent.open();
    expect((await registerAgent(agent, cloud)).ok).toBe(true);

    const devices = await rest(cloud, '/api/devices');
    expect(devices.body.devices).toHaveLength(1);
    expect(devices.body.devices[0]).toMatchObject({ deviceId: DEVICE_ID, name: 'test-device', online: true, p2p: false });

    agent.close();
    await new Promise(resolve => setTimeout(resolve, 100));
    const after = await rest(cloud, '/api/devices');
    expect(after.body.devices[0].online).toBe(false);
  });

  it('同 deviceId 重复注册：保留原连接，拒绝新连接', async () => {
    const cloud = await startCloud();
    const first = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await first.open();
    await registerAgent(first, cloud);
    const second = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await second.open();
    const rejected = await registerAgent(second, cloud);

    expect(rejected).toMatchObject({ ok: false, code: 'DEVICE_ALREADY_ONLINE' });
    const devices = await rest(cloud, '/api/devices');
    expect(devices.body.devices[0].online).toBe(true);
  });

  it('中继通道：CLI 与 agent 双向透传（一条 TCP 流 = 一条通道）', async () => {
    const cloud = await startCloud();
    const target = net.createServer(socket => {
      socket.on('data', chunk => socket.write(Buffer.concat([Buffer.from('echo:'), chunk])));
    });
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
    cleanupTasks.push(() => target.close());
    const targetPort = (target.address() as net.AddressInfo).port;

    const agent = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await agent.open();
    await registerAgent(agent, cloud);

    // 假 agent：通道打开时连上本地目标服务并桥接二进制帧。
    let agentChannelId = 0;
    let agentSocket: net.Socket | undefined;
    agent.socketOn('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary && agentSocket) {
        const payload = data.subarray(4);
        agentSocket.write(payload);
        return;
      }
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message.type === 'channel.open' && typeof message.channelId === 'number') {
        agentChannelId = message.channelId;
        agentSocket = net.connect({ port: targetPort, host: '127.0.0.1' });
        agentSocket.on('data', chunk => agent.sendFrame(agentChannelId, chunk));
        agent.send({ type: 'channel.openAck', channelId: agentChannelId, ok: true });
      }
    });

    const cli = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await cli.open();
    await hello(cli, 'cli');
    cli.send({ type: 'channel.open', requestId: 'req-00000001', deviceId: DEVICE_ID, transport: 'relay' });
    const opened = await cli.waitFor(message => message.type === 'channel.opened');
    expect(opened.ok).toBe(true);
    expect(opened.transport).toBe('relay');
    const channelId = opened.channelId as number;
    expect(opened.svrToken).toBeUndefined();

    cli.sendFrame(channelId, Buffer.from('ping'));
    const frame = await cli.waitFrame();
    expect(frame.readUInt32BE(0)).toBe(channelId);
    expect(frame.subarray(4).toString()).toBe('echo:ping');
  });

  it('无 P2P 能力时拒绝强制直连、自动模式可中继；直连只下发公网端点', async () => {
    const cloud = await startCloud({ stunAddr: '127.0.0.1', });

    const weakAgent = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await weakAgent.open();
    await registerAgent(weakAgent, cloud, DEVICE_ID, false);
    weakAgent.autoAckChannels();
    const cli = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await cli.open();
    await hello(cli, 'cli');
    cli.send({ type: 'channel.open', requestId: 'req-00000001', deviceId: DEVICE_ID, transport: 'p2p' });
    expect(await cli.waitFor(message => message.type === 'channel.opened')).toMatchObject({ ok: false, error: 'P2P_UNAVAILABLE' });
    expect(cloud.channels.countIncludingPending()).toBe(0);
    cli.send({ type: 'channel.open', requestId: 'req-fallback', deviceId: DEVICE_ID, transport: 'auto' });
    const downgraded = await cli.waitFor(message => message.type === 'channel.opened');
    expect(downgraded.ok).toBe(true);
    expect(downgraded.transport).toBe('relay');
    expect(downgraded.iceServers).toBeUndefined();
    weakAgent.close();
    cli.close();
    await new Promise(resolve => setTimeout(resolve, 100));

    const strongAgent = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await strongAgent.open();
    await registerAgent(strongAgent, cloud, DEVICE_ID, true);
    strongAgent.autoAckChannels();
    const cli2 = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await cli2.open();
    await hello(cli2, 'cli');
    cli2.send({ type: 'channel.open', requestId: 'req-00000002', deviceId: DEVICE_ID, transport: 'auto' });
    const p2p = await cli2.waitFor(message => message.type === 'channel.opened');
    expect(p2p.ok).toBe(true);
    expect(p2p.transport).toBe('p2p');
    expect(p2p.iceServers).toEqual([{ urls: ['stun:127.0.0.1:3478'] }]);
    expect(p2p).not.toHaveProperty('frps');
    const channelId = p2p.channelId as number;
    cli2.send({ type: 'p2p.offer', channelId, sdp: 'v=0' });
    expect(await strongAgent.waitFor(message => message.type === 'p2p.offer')).toMatchObject({ channelId, sdp: 'v=0' });
    strongAgent.send({ type: 'p2p.answer', channelId, sdp: 'v=0' });
    expect(await cli2.waitFor(message => message.type === 'p2p.answer')).toMatchObject({ channelId, sdp: 'v=0' });
    cli2.sendFrame(channelId, Buffer.from('device-payload'));
    expect(cloud.channels.channelCount()).toBeGreaterThan(0);
  });

  it('未知设备与离线设备的通道请求被拒绝', async () => {
    const cloud = await startCloud();
    const cli = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await cli.open();
    await hello(cli, 'cli');
    cli.send({ type: 'channel.open', requestId: 'req-00000001', deviceId: 'dev-ffffffffffffffff', transport: 'relay' });
    const unknown = await cli.waitFor(message => message.type === 'channel.opened');
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toBe('DEVICE_OFFLINE');

    const agent = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
    await agent.open();
    await registerAgent(agent, cloud);
    agent.close();
    await new Promise(resolve => setTimeout(resolve, 100));
    cli.send({ type: 'channel.open', requestId: 'req-00000002', deviceId: DEVICE_ID, transport: 'relay' });
    const offline = await cli.waitFor(message => message.type === 'channel.opened' && message.requestId === 'req-00000002');
    expect(offline.ok).toBe(false);
    expect(offline.error).toBe('DEVICE_OFFLINE');
  });

  it('总流量保护只拒绝新中继，已连接的数据与 P2P 都继续运行', async () => {
    const cloud = await startCloud({ relay: { bytesPerSecond: null, monthlyBytes: 5 }, stunAddr: '127.0.0.1', });
    const agent = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`); await agent.open(); await registerAgent(agent, cloud, DEVICE_ID, true); agent.autoAckChannels();
    const cli = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`); await cli.open(); await hello(cli, 'cli');
    cli.send({ type: 'channel.open', requestId: 'limit-000001', deviceId: DEVICE_ID, transport: 'relay' });
    const initial = await cli.waitFor(m => m.type === 'channel.opened'); expect(initial.ok).toBe(true);
    cli.send({ type: 'channel.ready', channelId: initial.channelId });
    cli.sendFrame(initial.channelId as number, Buffer.from('first'));
    expect((await agent.waitFrame()).subarray(4).toString()).toBe('first');
    cli.send({ type: 'channel.open', requestId: 'limit-000002', deviceId: DEVICE_ID, transport: 'relay' });
    expect(await cli.waitFor(m => m.type === 'channel.opened')).toMatchObject({ ok: false, error: 'CLOUD_RELAY_QUOTA_EXCEEDED' });
    cli.sendFrame(initial.channelId as number, Buffer.from('still-running'));
    expect((await agent.waitFrame()).subarray(4).toString()).toBe('still-running');
    cli.send({ type: 'channel.open', requestId: 'limit-000003', deviceId: DEVICE_ID, transport: 'p2p' });
    expect(await cli.waitFor(m => m.type === 'channel.opened')).toMatchObject({ ok: true, transport: 'p2p' });
    expect(cloud.metrics.snapshot(cloud.channels.activeUsage())).toMatchObject({ relay: { usedBytes: 18, alert: 'exceeded' }, connections: { relay: 1, failureReasons: { CLOUD_RELAY_QUOTA_EXCEEDED: 1 } } });
  });

  it('Cloud 未设置月度预算时不拒绝超大累计用量，也不从公共接口泄漏监控', async () => {
    const cloud = await startCloud(); cloud.metrics.relay(10 * 1024 ** 4, 'download');
    const agent = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`); await agent.open(); await registerAgent(agent, cloud); agent.autoAckChannels();
    const cli = new TestWebSocket(`ws://127.0.0.1:${cloud.port}/cloud`); await cli.open(); await hello(cli, 'cli');
    cli.send({ type: 'channel.open', requestId: 'budget-00001', deviceId: DEVICE_ID, transport: 'relay' });
    expect(await cli.waitFor(m => m.type === 'channel.opened')).toMatchObject({ ok: true });
    expect(cloud.config.relay).toEqual({ bytesPerSecond: null, monthlyBytes: null });
    expect((await fetch(`http://127.0.0.1:${cloud.port}/api/admin/overview`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } })).status).toBe(401);
    const info = await rest(cloud, '/api/cloud/info'); expect(info.body).not.toHaveProperty('traffic');
  });
});
