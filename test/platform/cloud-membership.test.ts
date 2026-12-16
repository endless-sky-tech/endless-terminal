import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { MembershipService } from '../../src/cloud/membership.js';
import { membershipConfigSchema } from '../../src/cloud/membership-config.js';
import { cloudCommand } from '../../src/cli/cloud.js';
import { readServers, writeServers, cloudConnection, deviceCommand } from '../../src/cli/servers.js';
import { CLOUD_PROTOCOL_VERSION, encodeDataFrame } from '../../src/common/cloud/protocol.js';
import { casdoorFixture } from '../fixtures/casdoor.js';

class Socket {
  readonly ws: WebSocket;
  private messages: Record<string, unknown>[] = [];
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on('message', (data, binary) => { if (!binary) this.messages.push(JSON.parse(String(data))); });
    this.ws.on('error', () => {});
  }
  async open() { await new Promise<void>((resolve, reject) => { this.ws.once('open', resolve); this.ws.once('error', reject); }); }
  send(message: unknown) { this.ws.send(JSON.stringify(message)); }
  async next(type: string, timeoutMs = 3000): Promise<Record<string, unknown>> {
    for (let i = 0; i < timeoutMs / 10; i++) {
      const index = this.messages.findIndex(message => message.type === type);
      if (index >= 0) return this.messages.splice(index, 1)[0];
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Missing ${type}`);
  }
}
let fixture: Awaited<ReturnType<typeof casdoorFixture>>, cloud: CloudServerHandle, dir: string, base: string;
const sockets: Socket[] = [];
const DEVICE = 'dev-1234567890abcdef', OTHER = 'dev-abcdef1234567890';
beforeEach(async () => {
  vi.stubEnv('ENDLESST_CASDOOR_TEST_SECRET', 'fixture-secret');
  fixture = await casdoorFixture();
  dir = await mkdtemp(join(process.cwd(), 'test/.tmp-endlesst-membership-'));
  cloud = await startCloudServer({ port: 0, host: '127.0.0.1', version: 'test', configDir: dir,
    configOverrides: { token: 'shared-token', membership: fixture.config, stunAddr: '127.0.0.1' }, });
  base = `http://127.0.0.1:${cloud.port}`;
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.ws.terminate();
  await cloud?.close(); await fixture?.close();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
async function socket(role: string, token?: string, deviceId?: string) {
  const conn = new Socket(`${base.replace('http:', 'ws:')}/cloud`); sockets.push(conn); await conn.open();
  let client;
  if (role === 'cli' && token?.includes('.')) {
    const subject = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
    client = cloud.store.issueAccountClient(subject, 'Test client');
  }
  conn.send({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role, ...(client ? { client } : {}), ...(token ? { token } : {}), ...(deviceId ? { deviceId } : {}) });
  const hello = await conn.next('helloAck'); return { conn, hello };
}
async function request(path: string, token?: string, body?: unknown, extra: Record<string, string> = {}) {
  return fetch(`${base}${path}`, { method: body ? 'POST' : 'GET', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...extra }, ...(body ? { body: JSON.stringify(body) } : {}) });
}
async function pair(token: string, deviceId = DEVICE, p2p = false) {
  const { conn } = await socket('enroll');
  conn.send({ type: 'enroll.request', deviceId, name: 'fixture device', credentialHash: 'a'.repeat(64), pairingCode: 'A1B2C3D4' });
  expect((await conn.next('enroll.result')).status).toBe('pending');
  const result = await request('/api/account/devices/claim', token, { deviceId, pairingCode: 'A1B2C3D4' });
  expect(result.status).toBe(200); expect((await conn.next('enroll.result')).status).toBe('approved');
  // 测试 agent 使用签发的新凭据，设备归属保持不变。
  const credential = await cloud.security.issueCredential(deviceId);
  const { conn: agent, hello } = await socket('agent', credential, deviceId); expect(hello.ok).toBe(true);
  agent.send({ type: 'register', deviceId, name: 'fixture device', version: 'test', capabilities: [], p2p });
  expect((await agent.next('registerAck')).ok).toBe(true);
  agent.ws.on('message', (data, binary) => { if (!binary) { const message = JSON.parse(String(data)); if (message.type === 'channel.open') agent.send({ type: 'channel.openAck', channelId: message.channelId, ok: true }); } });
  return agent;
}

describe('Casdoor membership cloud', () => {
  it('rejects shared, wrong organization, ID and expired tokens', async () => {
    for (const token of ['shared-token', await fixture.token('alice', { owner: 'other' }), await fixture.token('alice', { tokenType: 'id-token' }), await fixture.token('alice', { exp: 1 })]) {
      const result = await request('/api/devices', token); expect(result.status).toBe(401);
      expect((await socket('cli', token)).hello.ok).toBe(false);
    }
  });
  it('grants only active, started, unexpired subscriptions for the matching user and plan', async () => {
    const token = await fixture.token('alice'), membership = new MembershipService(fixture.config);
    for (const changes of [{ state: 'Pending' }, { state: 'Suspended' }, { state: 'Expired' }, { startTime: new Date(Date.now() + 3600_000).toISOString() }, { endTime: 'invalid' }, { user: 'bob' }, { plan: 'unknown' }]) {
      fixture.subscribe('alice', changes); expect((await membership.access(token, true)).planId).toBe('free');
    }
    fixture.subscribe('alice'); expect((await membership.access(token, true)).planId).toBe('monthly');
    const end = Date.now() + 1000; fixture.subscribe('alice', { endTime: new Date(end).toISOString() }); await membership.access(token, true);
    vi.spyOn(Date, 'now').mockReturnValue(end + 1);
    expect((await membership.access(token)).planId).toBe('free');
  });
  it('免费账号可绑定多台设备，归属原子保存且隔离其他账号', async () => {
    const alice = await fixture.token('alice'), bob = await fixture.token('bob'); await pair(alice);
    expect((await (await request('/api/devices', alice)).json()).total).toBe(1);
    expect((await (await request('/api/devices', bob)).json()).total).toBe(0);
    const { conn } = await socket('enroll'); conn.send({ type: 'enroll.request', deviceId: OTHER, name: 'other', pairingCode: '1234ABCD', credentialHash: 'b'.repeat(64) }); await conn.next('enroll.result');
    const over = await request('/api/account/devices/claim', alice, { deviceId: OTHER, pairingCode: '1234ABCD' });
    expect(over.status).toBe(200); expect(cloud.security.hasCredential(OTHER)).toBe(true);
    expect(cloud.store.ownedDevices('user-alice')).toHaveLength(2);
    const wrong = await request('/api/account/devices/claim', bob, { deviceId: OTHER, pairingCode: 'BAD0C0DE' }); expect(wrong.status).toBe(404);
    expect(cloud.store.deviceOwner(DEVICE)).toBe('user-alice');
    await cloud.close();
    cloud = await startCloudServer({ port: 0, host: '127.0.0.1', version: 'test', configDir: dir, });
    expect(cloud.store.deviceOwner(DEVICE)).toBe('user-alice');
  });
  it('设备重新入网后以最新配对码绑定，旧码不再有效', async () => {
    fixture.subscribe('alice');
    const alice = await fixture.token('alice');
    const first = await socket('enroll');
    first.conn.send({ type: 'enroll.request', deviceId: DEVICE, name: 'fixture device', credentialHash: 'a'.repeat(64), pairingCode: 'A1B2C3D4' });
    expect((await first.conn.next('enroll.result')).status).toBe('pending');
    // Terminal 重启或“重试添加当前设备”会重新提交申请并生成新配对码，界面显示的是新码。
    const second = await socket('enroll');
    second.conn.send({ type: 'enroll.request', deviceId: DEVICE, name: 'renamed device', credentialHash: 'a'.repeat(64), pairingCode: '5E6F7A8B' });
    expect((await second.conn.next('enroll.result')).status).toBe('pending');
    expect((await request('/api/account/devices/claim', alice, { deviceId: DEVICE, pairingCode: 'A1B2C3D4' })).status).toBe(404);
    const claimed = await request('/api/account/devices/claim', alice, { deviceId: DEVICE, pairingCode: '5E6F7A8B' });
    expect(claimed.status).toBe(200);
    expect((await second.conn.next('enroll.result')).status).toBe('approved');
    expect(cloud.store.deviceOwner(DEVICE)).toBe('user-alice');
  });
  it('免费账号支持多个同时建立的连接，中继载荷和账号归属保持隔离', async () => {
    const alice = await fixture.token('alice'), bob = await fixture.token('bob'), agent = await pair(alice);
    const first = (await socket('cli', alice)).conn, second = (await socket('cli', alice)).conn;
    first.send({ type: 'channel.open', requestId: 'request-0001', deviceId: DEVICE, transport: 'relay' });
    second.send({ type: 'channel.open', requestId: 'request-0002', deviceId: DEVICE, transport: 'relay' });
    const replies = await Promise.all([first.next('channel.opened'), second.next('channel.opened')]);
    expect(replies.filter(value => value.ok)).toHaveLength(2);
    const ownerSocket = replies[0].ok ? first : second, opened = replies.find(value => value.ok)!;
    const frame = new Promise<Buffer>(resolve => agent.ws.once('message', (data, binary) => { if (binary) resolve(data as Buffer); }));
    const data = encodeDataFrame(opened.channelId as number, Buffer.from('opaque device payload'));
    ownerSocket.ws.send(data); expect(await frame).toEqual(data);
    const attacker = (await socket('cli', bob)).conn;
    attacker.send({ type: 'channel.open', requestId: 'request-0003', deviceId: DEVICE, transport: 'relay' });
    expect((await attacker.next('channel.opened')).error).toBe('DEVICE_NOT_OWNED');
  });
  it('中继额度为零只拒绝中继，多路直连仍可使用', async () => {
    fixture.config.plans[0].relayMonthlyBytes = 0;
    await cloud.close(); cloud = await startCloudServer({ port: 0, host: '127.0.0.1', version: 'test', configDir: dir, configOverrides: { membership: fixture.config }, }); base = `http://127.0.0.1:${cloud.port}`;
    fixture.subscribe('alice'); const token = await fixture.token('alice'); await pair(token, DEVICE, true);
    const conn = (await socket('cli', token)).conn;
    conn.send({ type: 'channel.open', requestId: 'request-0001', deviceId: DEVICE, transport: 'relay' }); expect((await conn.next('channel.opened')).error).toBe('RELAY_QUOTA_EXCEEDED');
    conn.send({ type: 'channel.open', requestId: 'request-0002', deviceId: DEVICE, transport: 'p2p' }); expect((await conn.next('channel.opened')).transport).toBe('p2p');
    conn.send({ type: 'channel.open', requestId: 'request-0003', deviceId: DEVICE, transport: 'p2p' }); expect((await conn.next('channel.opened')).transport).toBe('p2p');
  });
  it('suspension and identity outages never reuse stale paid allowance', async () => {
    fixture.subscribe('alice'); const token = await fixture.token('alice'), membership = new MembershipService(fixture.config);
    expect((await membership.access(token)).planId).toBe('monthly');
    fixture.subscribe('alice', { state: 'Suspended' }); expect((await membership.access(token, true)).planId).toBe('free');
    fixture.unavailable(true); await expect(membership.access(token, true)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    fixture.unavailable(false); fixture.disabled.add('alice'); await expect(membership.access(token, true)).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });
  it('套餐到期保留已有连接，解除绑定仍撤销账号归属', async () => {
    const end = Date.now() + 2000;
    fixture.subscribe('alice', { endTime: new Date(end).toISOString() });
    const token = await fixture.token('alice'); await pair(token);
    const conn = (await socket('cli', token)).conn;
    conn.send({ type: 'channel.open', requestId: 'request-0001', deviceId: DEVICE, transport: 'relay' });
    expect((await conn.next('channel.opened')).ok).toBe(true);
    vi.spyOn(Date, 'now').mockReturnValue(end + 1);
    await new Promise(resolve => setTimeout(resolve, 5200));
    expect(cloud.channels.channelCount()).toBe(1);
    const result = await fetch(`${base}/api/account/devices/${DEVICE}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
    expect(result.status).toBe(200); expect(cloud.store.deviceOwner(DEVICE)).toBeUndefined(); expect(cloud.security.hasCredential(DEVICE)).toBe(false);
  }, 10000);
  it('browser login uses one-time device authorization, HttpOnly cookie, origin and CSRF guards', async () => {
    const startResponse = await request('/api/account/login/start', undefined, { kind: 'browser' }, { origin: base }); const start = await startResponse.json();
    fixture.approveAll(); await new Promise(resolve => setTimeout(resolve, 1050));
    const result = await request('/api/account/login/poll', undefined, { pollCode: start.pollCode }, { origin: base });
    expect(result.status).toBe(200); const login = await result.json(); expect(login.accessToken).toBeUndefined();
    const setCookie = result.headers.get('set-cookie')!; expect(setCookie).toContain('HttpOnly'); expect(setCookie).toContain('SameSite=Strict');
    const cookie = setCookie.split(';')[0];
    expect((await request('/api/account/login/poll', undefined, { pollCode: start.pollCode }, { origin: base })).status).toBe(401);
    expect((await request('/api/account/logout', undefined, {}, { cookie, origin: base })).status).toBe(403);
    expect((await request('/api/account/logout', undefined, {}, { cookie, origin: 'https://attacker.example', 'x-csrf-token': login.csrfToken })).status).toBe(403);
    expect((await request('/api/account/logout', undefined, {}, { cookie, origin: base, 'x-csrf-token': login.csrfToken })).status).toBe(200);
    expect((await request('/api/account/me', undefined, undefined, { cookie })).status).toBe(401);
  });
  it('CLI login, refresh, account and logout never print or list member secrets', async () => {
    vi.stubEnv('ENDLESS_TERMINAL_CLIENT_CONFIG', join(dir, 'cli-servers.json'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const loginPromise = cloudCommand('cloud login', { name: 'cloud', url: base.replace('http:', 'ws:') });
    for (let i = 0; i < 100 && log.mock.calls.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    fixture.approveAll(); const result = await loginPromise;
    const config = await readServers(); const entry = config.clouds![0];
    expect(entry.auth?.accessToken).toBeTruthy();
    if (process.platform !== 'win32') expect((await stat(join(dir, 'cli-servers.json'))).mode & 0o777).toBe(0o600);
    const allOutput = JSON.stringify([result, log.mock.calls, await cloudCommand('cloud list', {}), await deviceCommand('device list', {})]);
    expect(allOutput).not.toContain(entry.auth!.accessToken); expect(allOutput).not.toContain(entry.auth!.refreshToken);
    expect(entry.client).toBeTruthy(); expect(allOutput).not.toContain(entry.client!.key);
    entry.auth!.expiresAt = 1; await writeServers(config);
    const connections = await Promise.all([cloudConnection(entry), cloudConnection(entry)]);
    expect(connections[0].token).toBe(connections[1].token); expect((await readServers()).clouds![0].auth!.expiresAt).toBeGreaterThan(Date.now());
    expect((await cloudCommand('cloud account', { cloud: 'cloud' }) as { authenticated: boolean }).authenticated).toBe(true);
    await cloudCommand('cloud logout', { name: 'cloud' }); expect((await readServers()).clouds![0].auth).toBeUndefined();
  });
  it('免费账号授权客户端不受旧的 100 个上限限制', () => {
    const clients = Array.from({ length: 101 }, (_, index) => cloud.store.issueAccountClient('user-alice', `Fixture ${index}`));
    expect(cloud.store.accountClients('user-alice')).toHaveLength(101);
    expect(cloud.store.verifyAccountClient('user-alice', clients[100])).toBe(true);
  });
  it('rejects external checkout links and plaintext non-local identity endpoints', () => {
    expect(membershipConfigSchema.safeParse({ ...fixture.config, issuer: 'http://casdoor.example' }).success).toBe(false);
    expect(membershipConfigSchema.safeParse({ ...fixture.config, plans: [{ ...fixture.config.plans[0], checkoutUrl: 'https://attacker.example/pay' }] }).success).toBe(false);
  });
});
