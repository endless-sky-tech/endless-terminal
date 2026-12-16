import { CLOUD_PROTOCOL_VERSION } from '../../src/common/cloud/protocol.js';
import { beforeEach, afterEach, afterAll, describe, it, expect, vi } from 'vitest';
import '../helpers/p2p-diagnostics.js';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer, type RunningServer } from '../../src/terminal/server.js';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { createCloudDeviceClient, type CloudDeviceClient } from '../../src/cli/cloud-tunnel.js';
import { DeviceClient } from '../../src/cli/client.js';
import { shutdownP2PRuntime } from '../../src/common/cloud/p2p.js';
import { guestProof, relayPeriod } from '../../src/common/cloud/guest.js';
import { cloudCommand } from '../../src/cli/cloud.js';
import { readServers, writeServers, resolveClient } from '../../src/cli/servers.js';
import { casdoorFixture } from '../fixtures/casdoor.js';

const KEY = 'guest-device-access-key-for-fixture';
vi.mock('../../src/cli/token-input.js', () => ({ readToken: async () => 'guest-device-access-key-for-fixture', validateToken: (value: string) => value }));
vi.mock('serialport', () => ({ SerialPort: Object.assign(function () {}, { list: async () => [] }) }));
let dir: string, cloud: CloudServerHandle, terminal: RunningServer, fixture: Awaited<ReturnType<typeof casdoorFixture>>;
let base: string;
const clients: CloudDeviceClient[] = [], sockets: WebSocket[] = [];
const wait = async (condition: () => boolean) => {
  const until = Date.now() + 8000;
  while (!condition() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
  expect(condition()).toBe(true);
};

beforeEach(async () => {
  vi.stubEnv('ENDLESST_CASDOOR_TEST_SECRET', 'fixture-secret');
  fixture = await casdoorFixture(); fixture.config.paymentsEnabled = false;
  fixture.config.free = { relayMonthlyBytes: 1024 * 1024 * 1024 };
  dir = await mkdtemp(join(process.cwd(), 'test/.tmp-guest-test-'));
  cloud = await startCloudServer({ configDir: join(dir, 'cloud'), port: 0, host: '127.0.0.1', version: 'test',
    configOverrides: { membership: fixture.config, stunAddr: '127.0.0.1', } });
  base = `http://127.0.0.1:${cloud.port}`;
  terminal = await startServer({ port: 0, configDir: join(dir, 'terminal'), capturesDir: join(dir, 'captures'), token: KEY, agent: { enabled: false } });
  await terminal.agent.configure({ enabled: true, guestEnabled: true, mode: 'custom', cloudUrl: base.replace('http:', 'ws:') });
  await wait(() => terminal.agent.status().connected && terminal.agent.status().pairingStatus === 'guest');
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const socket of sockets.splice(0)) socket.terminate();
  await terminal?.close(); await cloud?.close(); await fixture?.close();
  vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
afterAll(async () => { await shutdownP2PRuntime(); }, 30000);

async function connect(cloudToken = '', transport: 'relay' | 'p2p' | 'turn' = 'p2p', key = KEY) {
  const memberClient = cloudToken ? cloud.store.issueAccountClient(JSON.parse(Buffer.from(cloudToken.split('.')[1], 'base64url').toString()).sub, 'Test client') : undefined;
  const value = await createCloudDeviceClient({ cloudUrl: base.replace('http:', 'ws:'), cloudToken, memberClient, deviceId: terminal.deviceId, deviceToken: key, transport, p2pTimeoutMs: 5000 });
  clients.push(value); return value;
}
async function claim(username = 'alice') {
  const token = await fixture.token(username);
  const result = await fetch(`${base}/api/account/devices/claim`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ deviceId: terminal.deviceId, pairingCode: terminal.agent.status().pairingCode }) });
  expect(result.status).toBe(200); return token;
}
async function challenged() {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/cloud'); sockets.push(ws);
  const messages: Record<string, any>[] = [];
  ws.on('message', (data, binary) => { if (!binary) messages.push(JSON.parse(String(data))); });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'cli', guest: true, deviceId: terminal.deviceId }));
  await wait(() => messages.some(value => value.type === 'guest.challenge'));
  return { ws, messages, challenge: messages.find(value => value.type === 'guest.challenge')! };
}
async function authenticatedGuest() {
  const connection = await challenged(), { ws, challenge, messages } = connection;
  ws.send(JSON.stringify({ type: 'guest.proof', requestId: challenge.requestId,
    proof: guestProof(KEY, challenge.deviceId, challenge.requestId, challenge.nonce) }));
  await wait(() => messages.some(value => value.type === 'helloAck'));
  expect(messages.find(value => value.type === 'helloAck')).toMatchObject({ ok: true });
  return connection;
}

describe('游客连接拒绝诊断', () => {
  const stopAgent = async () => {
    await terminal.agent.stop();
    await wait(() => !cloud.registry.get(terminal.deviceId)?.online);
  };
  const ban = async () => { await cloud.security.ban(terminal.deviceId, 'fixture ban', null); };

  it.each([
    { reason: '设备已封禁且离线', code: 'DEVICE_BANNED', hint: 'device is blocked', change: async () => { await ban(); await stopAgent(); } },
    { reason: '设备已绑定账号且离线', code: 'DEVICE_OFFLINE', hint: 'Terminal is offline', change: async () => { await claim(); await stopAgent(); } },
    { reason: '设备已移除登记', code: 'GUEST_NOT_REGISTERED', hint: 'not registered for device-key access', change: async () => {
      await claim(); await stopAgent(); expect(cloud.security.releaseDevice(terminal.deviceId, 'user-alice')).toBe(true);
    } },
    { reason: '设备离线', code: 'DEVICE_OFFLINE', hint: 'Terminal is offline', change: stopAgent },
    { reason: '设备关闭游客接入', code: 'DEVICE_GUEST_DISABLED', hint: 'disabled device-key access', change: async () => {
      await terminal.agent.configure({ guestEnabled: false }); await wait(() => terminal.agent.status().connected);
    } },
  ])('$reason：握手与通道返回相同原因，优先于流量额度并独立计数', async ({ code, hint, change }) => {
    const { ws, messages } = await authenticatedGuest();
    cloud.store.recordRelayBytes(terminal.deviceId, 100 * 1024 * 1024, relayPeriod());
    await change();
    await expect(connect()).rejects.toMatchObject({ code, message: expect.stringContaining(hint) });
    ws.send(JSON.stringify({ type: 'channel.open', requestId: 'guest-refusal', deviceId: terminal.deviceId, transport: 'relay' }));
    await wait(() => messages.some(value => value.type === 'channel.opened'));
    expect(messages.find(value => value.type === 'channel.opened')).toMatchObject({ ok: false, error: code });
    expect(cloud.metrics.snapshot(cloud.channels.activeUsage()).connections.failureReasons).toEqual({ [code]: 2 });
    expect(cloud.channels.countIncludingPending()).toBe(0);
  });

  it.each([
    { reason: '设备封禁', code: 'DEVICE_BANNED', change: ban },
    { reason: '设备离线', code: 'DEVICE_OFFLINE', change: stopAgent },
  ])('挑战期间$reason时保留具体原因，不误报密钥错误', async ({ code, change }) => {
    const { ws, messages, challenge } = await challenged();
    await change();
    ws.send(JSON.stringify({ type: 'guest.proof', requestId: challenge.requestId,
      proof: guestProof(KEY, challenge.deviceId, challenge.requestId, challenge.nonce) }));
    await wait(() => messages.some(value => value.type === 'helloAck'));
    expect(messages.find(value => value.type === 'helloAck')).toMatchObject({ ok: false, code });
    expect(cloud.metrics.snapshot(cloud.channels.activeUsage()).connections.failureReasons).toEqual({ [code]: 1 });
  });

  it('通道确认期间绑定账号不影响设备密钥授权', async () => {
    const { ws, messages } = await authenticatedGuest();
    const gate = Promise.withResolvers<void>();
    const openChannel = cloud.channels.openChannel.bind(cloud.channels);
    let confirmed = false;
    const opening = vi.spyOn(cloud.channels, 'openChannel').mockImplementationOnce(async (...args) => {
      const result = await openChannel(...args); confirmed = true;
      await gate.promise; return result;
    });
    try {
      ws.send(JSON.stringify({ type: 'channel.open', requestId: 'claim-during-open', deviceId: terminal.deviceId, transport: 'p2p' }));
      await wait(() => confirmed);
      await claim(); gate.resolve();
      await wait(() => messages.some(value => value.type === 'channel.opened'));
      expect(messages.find(value => value.type === 'channel.opened')).toMatchObject({ ok: true });
      expect(cloud.channels.countIncludingPending()).toBe(1);
    } finally { gate.resolve(); opening.mockRestore(); }
  });

  it('游客授权不能打开其他设备的通道，也不泄漏目标设备状态', async () => {
    const { ws, messages } = await authenticatedGuest();
    ws.send(JSON.stringify({ type: 'channel.open', requestId: 'wrong-device', deviceId: 'dev-0000000000000042', transport: 'relay' }));
    await wait(() => messages.some(value => value.type === 'channel.opened'));
    expect(messages.find(value => value.type === 'channel.opened')).toMatchObject({ ok: false, error: 'AUTH_FAILED' });
  });
});

describe('游客免费连接与账号接管', () => {
  it('旧账号登记被移除后，原设备和凭据无需登录即可恢复游客连接', async () => {
    await claim();
    // 接管通知通过真实 WebSocket 异步写盘，不能要求繁忙 Windows 在默认一秒内完成。
    await vi.waitFor(async () => expect(await terminal.agent.readConfig()).toMatchObject({ registrationState: 'paired', guestEnabled: true }), { timeout: 8000 });
    const before = await terminal.agent.readConfig(), deviceId = terminal.deviceId;
    await terminal.agent.stop();
    expect(cloud.security.releaseDevice(deviceId, 'user-alice')).toBe(true);
    fixture.unavailable(true);

    await terminal.agent.configure({ enabled: true, guestEnabled: true });
    await wait(() => terminal.agent.status().connected && terminal.agent.status().pairingStatus === 'guest');
    expect(terminal.deviceId).toBe(deviceId);
    expect((await terminal.agent.readConfig()).registrationToken).toBe(before.registrationToken);
    expect(cloud.store.deviceOwner(deviceId)).toBeUndefined();
    const guest = await connect();
    expect((await guest.client.capabilities()).deviceId).toBe(deviceId);
  }, 20000);

  it('重登记不能覆盖云端已有凭据，认证失败时本机仍可免账号调用 RPC', async () => {
    const before = await terminal.agent.readConfig();
    await terminal.agent.configure({ registrationToken: 'f'.repeat(64) });
    await wait(() => terminal.agent.status().lastError === '设备已有凭据，需管理员轮换。');
    expect(terminal.agent.status().connected).toBe(false);
    expect(cloud.security.verifyDevice(terminal.deviceId, before.registrationToken)).toBe(true);
    expect(cloud.security.verifyDevice(terminal.deviceId, 'f'.repeat(64))).toBe(false);
    const local = new DeviceClient(terminal.address);
    try {
      expect(await local.call('account.status')).toEqual({ authenticated: false });
      expect(await local.call('port.list')).toEqual({ ports: [] });
      expect((await local.capabilities()).deviceId).toBe(terminal.deviceId);
    } finally { await local.dispose(); }
  });

  it('重登记批准后仍无法认证时停止，避免在认证和登记之间无限重试', async () => {
    await terminal.agent.stop();
    const verify = vi.spyOn(cloud.security, 'verifyDevice').mockReturnValue(false);
    try {
      await terminal.agent.start();
      await wait(() => terminal.agent.status().lastError === '设备注册凭据无效。');
      expect(verify).toHaveBeenCalledTimes(2);
      expect(terminal.agent.status().connected).toBe(false);
    } finally { verify.mockRestore(); }
  });

  it('游客 P2P 连续关闭和重连释放原生通道', async () => {
    for (let round = 0; round < 5; round++) {
      const direct = await connect('', 'p2p');
      expect((await direct.client.capabilities()).deviceId).toBe(terminal.deviceId);
      await direct.close();
      await wait(() => cloud.channels.channelCount() === 0);
    }
  }, 30000);

  it('账号服务不可用时游客仍能连接，未在本机授权启用则拒绝连接', async () => {
    fixture.unavailable(true);
    const client = await connect(); expect(await client.client.health()).toBeTruthy(); await client.close();
    await terminal.agent.configure({ guestEnabled: false });
    await wait(() => terminal.agent.status().connected);
    await expect(connect()).rejects.toMatchObject({ code: 'DEVICE_GUEST_DISABLED' });
  });

  it('免费账号中继额度用完仍可直连，账号额度不会因设备解绑而清零', async () => {
    const token = await claim(); await wait(() => terminal.agent.status().pairingStatus === 'paired');
    cloud.store.recordRelayBytes(terminal.deviceId, 1024 * 1024 * 1024, relayPeriod());
    await expect(connect(token, 'relay')).rejects.toMatchObject({ code: 'RELAY_QUOTA_EXCEEDED' });
    const direct = await connect(token, 'p2p'); expect(await direct.client.health()).toBeTruthy(); await direct.close();
    const response = await fetch(`${base}/api/account/devices/${terminal.deviceId}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    expect(cloud.store.relayBytes('user', 'user-alice', relayPeriod())).toBe(1024 * 1024 * 1024);
    expect(cloud.store.relayBytes('device', terminal.deviceId, relayPeriod())).toBe(1024 * 1024 * 1024);
  }, 20000);

  it('真实 Terminal 校验设备密钥后提供完整 RPC，游客不能获取设备目录', async () => {
    expect((await fetch(`${base}/api/cloud/info`)).status).toBe(200);
    expect((await fetch(`${base}/api/devices`)).status).toBe(401);
    const value = await connect();
    expect((await value.client.capabilities()).deviceId).toBe(terminal.deviceId);
    expect(await value.client.health()).toBeTruthy();
    expect(value.client.connectionDiagnostics!()).toMatchObject({ requestedTransport: 'p2p', p2pAttempts: 1, fallbackReason: null, relayUsage: null });
    expect(cloud.metrics.snapshot(cloud.channels.activeUsage()).relay.usedBytes).toBe(cloud.store.relayBytes('device', terminal.deviceId, relayPeriod()));
    expect(cloud.store.relayBytes('device', terminal.deviceId, relayPeriod())).toBe(0);
    expect(cloud.store.deviceOwner(terminal.deviceId)).toBeUndefined();
    await expect(connect('', 'relay', 'wrong-key')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('拒绝重复证明和错误设备作用域，证明绑定独立的随机挑战', async () => {
    const first = await challenged(), a = first.challenge;
    const proof = guestProof(KEY, a.deviceId, a.requestId, a.nonce);
    first.ws.send(JSON.stringify({ type: 'guest.proof', requestId: a.requestId, proof }));
    await wait(() => first.messages.some(value => value.type === 'helloAck'));
    expect(first.messages.find(value => value.type === 'helloAck')!.ok).toBe(true);
    const second = await challenged(), b = second.challenge;
    expect(b.nonce).not.toBe(a.nonce);
    second.ws.send(JSON.stringify({ type: 'guest.proof', requestId: b.requestId, proof }));
    await wait(() => second.messages.some(value => value.type === 'helloAck'));
    expect(second.messages.find(value => value.type === 'helloAck')!.ok).toBe(false);
    const third = await challenged(), c = third.challenge;
    third.ws.send(JSON.stringify({ type: 'guest.proof', requestId: c.requestId, proof: guestProof(KEY, 'dev-0000000000000000', c.requestId, c.nonce) }));
    await wait(() => third.messages.some(value => value.type === 'helloAck'));
    expect(third.messages.find(value => value.type === 'helloAck')!.ok).toBe(false);
  });

  it('多个设备密钥 CLI 共享绑定账号额度，用完后已有连接和直连仍可使用', async () => {
    await claim();
    const first = await connect('', 'relay'); await first.client.capabilities();
    const second = await connect('', 'relay'); expect(await second.client.health()).toBeTruthy(); await second.close();
    cloud.store.recordRelayBytes(terminal.deviceId, 1024 * 1024 * 1024, relayPeriod());
    expect(await first.client.health()).toBeTruthy();
    await first.close(); await wait(() => cloud.channels.channelCount() === 0);
    await expect(connect('', 'relay')).rejects.toMatchObject({ code: 'RELAY_QUOTA_EXCEEDED' });
    const direct = await connect('', 'p2p');
    expect((await direct.client.capabilities()).deviceId).toBe(terminal.deviceId);
  }, 20000);

  it('注册接管保持身份、凭据和现有直连，无 CLI 登录的中继计入账号', async () => {
    const first = await connect(); await first.client.capabilities();
    const before = JSON.parse(await readFile(join(dir, 'terminal/svr-config.json'), 'utf8'));
    const used = cloud.store.relayBytes('device', terminal.deviceId, relayPeriod());
    const token = await claim(); await wait(() => terminal.agent.status().pairingStatus === 'paired');
    expect(cloud.store.deviceOwner(terminal.deviceId)).toBe('user-alice');
    expect(cloud.store.relayBytes('user', 'user-alice', relayPeriod())).toBeGreaterThanOrEqual(used);
    expect(await first.client.health()).toBeTruthy();
    const after = JSON.parse(await readFile(join(dir, 'terminal/svr-config.json'), 'utf8'));
    expect(after.agent.registrationToken).toBe(before.agent.registrationToken);
    expect(terminal.deviceId).toBe(first.client.expectedDeviceId ?? terminal.deviceId);
    const guest = await connect('', 'relay'), signedIn = await connect(token, 'relay');
    expect(await guest.client.health()).toBeTruthy(); expect(await signedIn.client.health()).toBeTruthy();
    await guest.close(); await signedIn.close();
    await first.close(); await wait(() => cloud.channels.channelCount() === 0);
    const member = await connect(token, 'relay'); expect(await member.client.health()).toBeTruthy();
    const result = await fetch(`${base}/api/account/me`, { headers: { authorization: `Bearer ${token}` } });
    const account = await result.json(); expect(account.member.entitlements).toMatchObject({ relayMonthlyBytes: 1024 * 1024 * 1024 });
    expect(account.usage.relay.usedBytes).toBeGreaterThan(used);
  });

  it('CLI 官方游客配置无需共享令牌，配对通过实际密钥验证后再保存', async () => {
    vi.stubEnv('ENDLESST_OFFICIAL_CLOUD_URL', base.replace('http:', 'ws:'));
    vi.stubEnv('ENDLESS_TERMINAL_CLIENT_CONFIG', join(dir, 'cli.json'));
    await writeServers({ version: 1, servers: [] });
    expect(await cloudCommand('cloud add', { name: 'cloud', official: true })).toEqual({ cloud: { name: 'cloud', official: true, hasToken: false } });
    await expect(cloudCommand('device connect', { cloud: 'cloud', device: terminal.deviceId })).rejects.toMatchObject({ code: 'TOKEN_REQUIRED' });
    await cloudCommand('device connect', { cloud: 'cloud', device: terminal.deviceId, transport: 'p2p', 'token-stdin': true });
    expect((await readServers()).servers[0]).toMatchObject({ deviceId: terminal.deviceId, token: KEY });
    const client = await resolveClient({ device: terminal.deviceId });
    try { expect(await client.health()).toBeTruthy(); } finally { await client.dispose(); }
  });

  it('月度流量和游客登记重启后保留，新的月份有独立额度', async () => {
    const deviceId = terminal.deviceId;
    cloud.store.recordRelayBytes(deviceId, 12345, relayPeriod());
    expect(cloud.store.relayBytes('device', deviceId, '1999-01')).toBe(0);
    await terminal.agent.stop(); await cloud.close();
    cloud = await startCloudServer({ configDir: join(dir, 'cloud'), port: 0, host: '127.0.0.1', version: 'test', });
    expect(cloud.store.isGuestDevice(deviceId)).toBe(true);
    expect(cloud.store.relayBytes('device', deviceId, relayPeriod())).toBe(12345);
  });

  it('官方云平台的新电脑默认以免费连接上线，无需账号也不需要审批', async () => {
    vi.stubEnv('ENDLESST_OFFICIAL_CLOUD_URL', base.replace('http:', 'ws:'));
    const configDir = join(dir, 'fresh-terminal');
    // 新电脑：没有 svr-config.json，也没有登录账号，只有启用云平台注册。
    const fresh = await startServer({ port: 0, configDir, capturesDir: join(configDir, 'captures'),
      agent: { enabled: true, mode: 'official' } });
    try {
      await wait(() => fresh.agent.status().connected && fresh.agent.status().pairingStatus === 'guest');
      expect(fresh.agent.status().lastError).toBeUndefined();
      expect(cloud.store.isGuestDevice(fresh.deviceId)).toBe(true);
      expect(cloud.store.deviceOwner(fresh.deviceId)).toBeUndefined();
      const config = await fresh.agent.readConfig();
      expect(config).toMatchObject({ mode: 'official', guestEnabled: true, registrationState: 'guest' });

      // 另一台机器的 CLI 用本机展示的设备访问秘钥即可连上，无需注册或审批。
      const guest = await createCloudDeviceClient({ cloudUrl: base.replace('http:', 'ws:'), cloudToken: '',
        deviceId: fresh.deviceId, deviceToken: fresh.generatedToken, transport: 'p2p', p2pTimeoutMs: 5000 });
      clients.push(guest);
      expect((await guest.client.capabilities()).deviceId).toBe(fresh.deviceId);
    } finally { await fresh.close(); }
  });
});

it('账号模式离线和封禁原因优先于月度额度耗尽', async () => {
  const token = await claim();
  cloud.store.recordRelayBytes(terminal.deviceId, 1024 * 1024 * 1024, relayPeriod());
  await terminal.agent.stop(); await wait(() => !cloud.registry.get(terminal.deviceId)?.online);
  await expect(connect(token, 'relay')).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
  await cloud.security.ban(terminal.deviceId, 'fixture ban', null);
  await expect(connect(token, 'relay')).rejects.toMatchObject({ code: 'DEVICE_BANNED' });
});
