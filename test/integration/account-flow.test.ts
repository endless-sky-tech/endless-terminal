import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer, type RunningServer } from '../../src/terminal/server.js';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { DeviceClient } from '../../src/cli/client.js';
import { createCloudDeviceClient } from '../../src/cli/cloud-tunnel.js';
import { cloudCommand } from '../../src/cli/cloud.js';
import { resolveClient, writeServers, readServers } from '../../src/cli/servers.js';
import { casdoorFixture } from '../fixtures/casdoor.js';

vi.mock('serialport', () => ({ SerialPort: Object.assign(function () {}, { list: async () => [] }) }));
vi.mock('../../src/cli/token-input.js', () => ({ readToken: async () => 'account-fixture-device-key' }));
let dir: string, base: string, fixture: Awaited<ReturnType<typeof casdoorFixture>>, cloud: CloudServerHandle;
const terminals: RunningServer[] = [], clients: DeviceClient[] = [];
beforeEach(async () => {
  vi.stubEnv('ENDLESST_CASDOOR_TEST_SECRET', 'fixture-secret'); fixture = await casdoorFixture();
  fixture.config.paymentsEnabled = false;
  fixture.config.free = { relayMonthlyBytes: 1024 * 1024 * 1024 };
  dir = await mkdtemp(join(process.cwd(), 'test/.tmp-account-test-'));
  vi.stubEnv('ENDLESS_TERMINAL_CLIENT_CONFIG', join(dir, 'cli.json'));
  cloud = await startCloudServer({ port: 0, host: '127.0.0.1', configDir: join(dir, 'cloud'), configOverrides: { membership: fixture.config } });
  base = `http://127.0.0.1:${cloud.port}`;
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.dispose();
  for (const terminal of terminals.splice(0)) await terminal.close();
  await cloud?.close(); await fixture?.close(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true });
});
async function terminal(name = 'office') {
  const configDir = join(dir, name);
  const server = await startServer({ configDir, capturesDir: join(configDir, 'captures'), token: 'account-fixture-device-key', agent: { enabled: false, cloudUrl: base.replace('http:', 'ws:') } });
  terminals.push(server); const client = new DeviceClient(server.address); clients.push(client);
  await client.call('config.agent.set', { enabled: false, cloudUrl: base.replace('http:', 'ws:'), name });
  return { server, client, configDir };
}
const login = (client: DeviceClient, username = 'alice') => client.call<any>('account.login', { username, password: 'FixturePassword8!' }, 30000);
const post = (path: string, body: unknown, origin: string | null = base) => fetch(`${base}/api/account/${path}`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });

describe('网页注册与 Terminal 自动设备归属', () => {
  it('真实 CLI 登录签发客户端，直接选择唯一设备，刷新后保存新令牌，退出立即撤销', async () => {
    const { client } = await terminal(); await login(client);
    const output = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const pending = cloudCommand('cloud login', { url: base.replace('http:', 'ws:') });
      await expect.poll(() => output.mock.calls.length).toBeGreaterThan(0); fixture.approveAll(); await pending;
      const config = await readServers(), credential = config.clouds![0].client!;
      const oldRefresh = config.clouds![0].auth!.refreshToken;
      config.clouds![0].auth!.expiresAt = 1; await writeServers(config);
      expect(await cloudCommand('device connect', { transport: 'relay' })).toMatchObject({ device: { name: 'terminal', hasToken: false } });
      const saved = await readServers(); expect(saved.clouds![0].auth!.refreshToken).not.toBe(oldRefresh);
      expect(saved.clouds![0].client).toEqual(credential); expect(saved.servers[0].token).toBeUndefined();
      await expect.poll(() => cloud.channels.channelCount()).toBe(0);
      const remote = await resolveClient({ transport: 'relay' });
      try {
        expect(await remote.health()).toBeTruthy(); await cloudCommand('cloud logout', {});
        await expect.poll(() => cloud.channels.channelCount()).toBe(0);
        expect(cloud.store.verifyAccountClient('user-alice', credential)).toBe(false);
        expect((await readServers()).clouds![0].client).toBeUndefined();
      } finally { await remote.dispose(); }
    } finally { output.mockRestore(); }
  }, process.platform === 'win32' ? 15_000 : 5_000);
  it('网页登录撤销必须验证同源和 CSRF，拒绝请求保留客户端授权', async () => {
    const credential = cloud.store.issueAccountClient('user-alice', 'Laptop');
    const response = await post('login/password', { username: 'alice', password: 'FixturePassword8!', kind: 'browser' });
    const session = await response.json(), cookie = response.headers.get('set-cookie')!.split(';')[0];
    const url = `${base}/api/account/clients/${credential.id}`;
    for (const headers of [{ cookie, origin: base }, { cookie, origin: 'https://wrong.example', 'x-csrf-token': session.csrfToken }]) {
      expect((await fetch(url, { method: 'DELETE', headers })).status).toBe(403);
      expect(cloud.store.verifyAccountClient('user-alice', credential)).toBe(true);
    }
    expect((await fetch(url, { method: 'DELETE', headers: { cookie, origin: base, 'x-csrf-token': session.csrfToken } })).status).toBe(200);
    expect(cloud.store.verifyAccountClient('user-alice', credential)).toBe(false);
  });
  it('网页一次注册建立 HttpOnly 会话，不返回令牌，不绑定设备且保留支付关闭', async () => {
    const response = await post('register', { username: 'newmember', password: 'StrongPassword8!', confirmPassword: 'StrongPassword8!' });
    expect(response.status).toBe(200); const result = await response.json();
    expect(result).toMatchObject({ authenticated: true, member: { username: 'newmember', planId: 'free' } });
    expect(JSON.stringify(result)).not.toMatch(/accessToken|refreshToken|StrongPassword/);
    expect(response.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict/);
    expect(cloud.store.ownedDevices(result.member.userId)).toEqual([]);
    expect((await (await fetch(base + '/api/account/plans')).json()).paymentsEnabled).toBe(false);
  });
  it('注册拒绝错误来源、确认密码错误与额外权限字段，不创建账号', async () => {
    const body = { username: 'newmember', password: 'StrongPassword8!', confirmPassword: 'StrongPassword8!' };
    for (const origin of [null, 'https://attacker.example']) expect((await post('register', body, origin)).status).toBe(403);
    for (const invalid of [{ ...body, confirmPassword: 'Different8!' }, { ...body, isAdmin: true }, { ...body, username: 'a' }, { ...body, password: 'short', confirmPassword: 'short' }]) expect((await post('register', invalid)).status).toBe(400);
    expect(fixture.passwords.has('newmember')).toBe(false);
  });
  it('重复注册返回固定错误码，不能泄露密码或改变原账号', async () => {
    const response = await post('register', { username: 'alice', password: 'AnotherPassword8!', confirmPassword: 'AnotherPassword8!' });
    expect(response.status).toBe(400); expect(await response.json()).toEqual({ error: 'USERNAME_TAKEN' });
    expect(fixture.passwords.get('alice')).toBe('FixturePassword8!');
  });
  it('网页登录不跳转，终端令牌响应禁止由浏览器来源请求', async () => {
    const body = { username: 'alice', password: 'FixturePassword8!', kind: 'browser' };
    expect((await post('login/password', body)).status).toBe(200);
    for (const kind of ['terminal', 'cli']) expect((await post('login/password', { ...body, kind })).status).toBe(403);
    expect((await post('login/password', { ...body, password: 'wrong' })).status).toBe(401);
  });
  it('登录自动绑定，重复登录不新增设备，密码和令牌不进入界面、配置与审计', async () => {
    const { server, client, configDir } = await terminal(); expect(server.agent.status().enabled).toBe(false);
    expect(await client.call('account.status')).toEqual({ authenticated: false });
    const first = await login(client); expect(first).toMatchObject({ authenticated: true, currentDevice: { name: 'office', bound: true } });
    const before = JSON.parse(await readFile(join(configDir, 'svr-config.json'), 'utf8'));
    expect((await login(client)).usage.devices).toBe(1);
    const after = JSON.parse(await readFile(join(configDir, 'svr-config.json'), 'utf8'));
    expect(after.agent.registrationToken).toBe(before.agent.registrationToken);
    expect(cloud.store.ownedDevices('user-alice')).toEqual([server.deviceId]);
    expect(JSON.stringify(first)).not.toMatch(/accessToken|refreshToken|FixturePassword/);
    expect(await readFile(join(configDir, 'svr-config.json'), 'utf8')).not.toContain('FixturePassword8!');
    const session = await readFile(join(configDir, 'account.json'), 'utf8'); expect(session).not.toContain('FixturePassword8!');
    if (process.platform !== 'win32') expect((await stat(join(configDir, 'account.json'))).mode & 0o777).toBe(0o600);
    const history = await client.call<{ events: { method: string }[] }>('system.history');
    expect(history.events.some(event => event.method === 'account.login')).toBe(true);
    expect(JSON.stringify(history)).not.toMatch(/FixturePassword8|accessToken|refreshToken/);
    await expect(stat(join(configDir, 'logs/rpc.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('免费账号可添加第二台设备，保留第一台设备与原凭据', async () => {
    const first = await terminal('office'); await login(first.client);
    const before = await readFile(join(first.configDir, 'svr-config.json'), 'utf8');
    const second = await terminal('home'); const result = await login(second.client);
    expect(result).toMatchObject({ authenticated: true, currentDevice: { name: 'home', bound: true } });
    expect(second.server.agent.status().enabled).toBe(true);
    expect(cloud.store.ownedDevices('user-alice')).toEqual(expect.arrayContaining([first.server.deviceId, second.server.deviceId]));
    expect(await readFile(join(first.configDir, 'svr-config.json'), 'utf8')).toBe(before);
  }, process.platform === 'win32' ? 15_000 : 5_000);
  it('账号切换不会接管其他账号的设备，原连接保持可用', async () => {
    const { server, client } = await terminal(); await login(client);
    const result = await login(client, 'bob');
    expect(result).toMatchObject({ authenticated: true, bindingError: 'DEVICE_ALREADY_CLAIMED', currentDevice: { bound: false } });
    expect(cloud.store.deviceOwner(server.deviceId)).toBe('user-alice'); expect(server.agent.status().connected).toBe(true);
  });
  it('解除绑定后可重试自动加入，保留设备身份和注册凭据', async () => {
    const { server, client, configDir } = await terminal(); await login(client);
    const before = JSON.parse(await readFile(join(configDir, 'svr-config.json'), 'utf8'));
    const token = await fixture.token('alice');
    expect((await fetch(`${base}/api/account/devices/${server.deviceId}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect(await client.call('account.bind', {}, 30000)).toMatchObject({ currentDevice: { bound: true } });
    expect(JSON.parse(await readFile(join(configDir, 'svr-config.json'), 'utf8')).agent.registrationToken).toBe(before.agent.registrationToken);
  });
  // Windows 上本用例包含登录 RPC（30 秒预算）、服务重启和令牌刷新。
  it('会话跨重启保存并刷新，退出只清除本机登录，不删除设备归属', async () => {
    const { server, client, configDir } = await terminal(); await login(client);
    const path = join(configDir, 'account.json'), saved = JSON.parse(await readFile(path, 'utf8')); saved.expiresAt = 1; await writeFile(path, JSON.stringify(saved), { mode: 0o600 });
    expect(await client.call('account.status')).toMatchObject({ authenticated: true });
    expect(JSON.parse(await readFile(path, 'utf8')).refreshToken).not.toBe(saved.refreshToken);
    await client.dispose(); await server.close(); clients.splice(clients.indexOf(client), 1); terminals.splice(terminals.indexOf(server), 1);
    const restarted = await startServer({ configDir, capturesDir: join(configDir, 'captures'), agent: { enabled: false } }); terminals.push(restarted);
    const next = new DeviceClient(restarted.address); clients.push(next);
    expect(await next.call('account.status')).toMatchObject({ authenticated: true, currentDevice: { bound: true } });
    expect(await next.call('account.logout')).toEqual({ authenticated: false }); expect(JSON.parse(await readFile(path, 'utf8'))).toBeNull();
    expect(cloud.store.deviceOwner(restarted.deviceId)).toBe('user-alice');
  }, process.platform === 'win32' ? 45_000 : 5_000);
  it('远程通道不能读取、登录或退出本机账号', async () => {
    const { server, client } = await terminal(); await login(client);
    const remote = await createCloudDeviceClient({ cloudUrl: base.replace('http:', 'ws:'), cloudToken: await fixture.token('alice'), memberClient: cloud.store.issueAccountClient('user-alice', 'Test client'), deviceId: server.deviceId, transport: 'relay' });
    try { for (const method of ['account.status', 'account.logout', 'account.bind']) await expect(remote.client.call(method)).rejects.toMatchObject({ code: 'FORBIDDEN' }); }
    finally { await remote.close(); }
    expect(await client.call('account.status')).toMatchObject({ authenticated: true });
  });
  it('按设备名称建立 CLI 配对并用保存的名称连接，内部仍校验设备 ID', async () => {
    const { server, client } = await terminal('office'); await login(client);
    const tokens = await fixture.tokens('alice');
    await writeServers({ version: 1, servers: [], clouds: [{ name: 'cloud', url: base.replace('http:', 'ws:'), client: cloud.store.issueAccountClient('user-alice', 'Test client'), auth: { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: Date.now() + 3600_000 } }] });
    expect(await cloudCommand('device connect', { cloud: 'cloud', 'device-name': 'office', as: 'office', transport: 'relay' })).toMatchObject({ device: { name: 'office', deviceId: server.deviceId, hasToken: false } });
    const connected = await resolveClient({ device: 'office', transport: 'relay' });
    try { expect((await connected.capabilities()).deviceId).toBe(server.deviceId); } finally { await connected.dispose(); }
  });
  it('无需设备 ID 或密钥连接唯一设备，并记为默认设备，重复连接保持一个条目', async () => {
    const { server, client } = await terminal(); await login(client);
    const tokens = await fixture.tokens('alice');
    await writeServers({ version: 1, servers: [], clouds: [{ name: 'cloud', url: base.replace('http:', 'ws:'), client: cloud.store.issueAccountClient('user-alice', 'Laptop'), auth: { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: Date.now() + 3600_000 } }] });
    for (let i = 0; i < 2; i++) {
      expect(await cloudCommand('device connect', { transport: 'relay' })).toMatchObject({ device: { deviceId: server.deviceId, hasToken: false } });
      await expect.poll(() => cloud.channels.channelCount()).toBe(0);
    }
    const saved = await readServers(); expect(saved.servers).toHaveLength(1); expect(saved.default).toBe(saved.servers[0].name);
    const connected = await resolveClient({ transport: 'relay' });
    try { expect((await connected.capabilities()).deviceId).toBe(server.deviceId); } finally { await connected.dispose(); }
  });
  it('撤销只影响指定客户端，跨账号不能撤销，旧凭据不能再次连接', async () => {
    const { server, client } = await terminal(); await login(client);
    const memberClient = cloud.store.issueAccountClient('user-alice', 'Laptop'), token = await fixture.token('alice');
    const options = { cloudUrl: base.replace('http:', 'ws:'), cloudToken: token, memberClient, deviceId: server.deviceId, transport: 'relay' as const };
    const remote = await createCloudDeviceClient(options);
    try {
      expect((await remote.client.capabilities()).deviceId).toBe(server.deviceId);
      const url = `${base}/api/account/clients/${memberClient.id}`;
      expect((await fetch(url, { method: 'DELETE', headers: { authorization: `Bearer ${await fixture.token('bob')}` } })).status).toBe(404);
      expect(await remote.client.health()).toBeTruthy();
      expect((await fetch(url, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
      await expect.poll(() => cloud.channels.channelCount()).toBe(0);
      await expect(createCloudDeviceClient(options)).rejects.toMatchObject({ code: 'CLIENT_ACCESS_REVOKED' });
      const next = await createCloudDeviceClient({ ...options, memberClient: cloud.store.issueAccountClient('user-alice', 'Other laptop') });
      try { expect(await next.client.health()).toBeTruthy(); } finally { await next.close(); }
      const publicAccount = await (await fetch(base + '/api/account/me', { headers: { authorization: `Bearer ${token}` } })).json();
      expect(publicAccount.clients.find((value: { id: string }) => value.id === memberClient.id).revokedAt).toBeTruthy();
      expect(JSON.stringify(publicAccount)).not.toContain(memberClient.key);
    } finally { await remote.close(); }
  }, process.platform === 'win32' ? 15_000 : 5_000);
  it('客户端凭据不能跨账号使用，也不能绕过设备归属', async () => {
    const { server, client } = await terminal(); await login(client);
    const options = { cloudUrl: base.replace('http:', 'ws:'), cloudToken: await fixture.token('bob'), deviceId: server.deviceId, transport: 'relay' as const };
    await expect(createCloudDeviceClient({ ...options, memberClient: cloud.store.issueAccountClient('user-alice', 'Alice laptop') })).rejects.toMatchObject({ code: 'CLIENT_ACCESS_REVOKED' });
    await expect(createCloudDeviceClient({ ...options, memberClient: cloud.store.issueAccountClient('user-bob', 'Bob laptop') })).rejects.toMatchObject({ code: 'DEVICE_NOT_OWNED' });
  });
  it('账号服务故障不会创建登录会话或启用 Terminal', async () => {
    const { server, client, configDir } = await terminal(); fixture.unavailable(true);
    await expect(login(client)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(server.agent.status().enabled).toBe(false);
    await expect(readFile(join(configDir, 'account.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('注册和密码登录分别限速，拒绝请求不能绕过上限创建用户', async () => {
    for (let index = 0; index < 5; index++) expect((await post('register', { username: `member${index}`, password: 'StrongPassword8!', confirmPassword: 'StrongPassword8!' })).status).toBe(200);
    const limited = await post('register', { username: 'overlimit', password: 'StrongPassword8!', confirmPassword: 'StrongPassword8!' });
    expect(limited.status).toBe(429); expect(fixture.passwords.has('overlimit')).toBe(false);
    for (let index = 0; index < 10; index++) expect((await post('login/password', { username: 'alice', password: 'wrong', kind: 'browser' })).status).toBe(401);
    expect((await post('login/password', { username: 'alice', password: 'FixturePassword8!', kind: 'browser' })).status).toBe(429);
  });
  it('账号禁用后清除本机会话，切换 Cloud 不沿用原账号令牌', async () => {
    const { client, configDir } = await terminal(); await login(client); fixture.disabled.add('alice');
    await expect(client.call('account.status')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(JSON.parse(await readFile(join(configDir, 'account.json'), 'utf8'))).toBeNull();
    fixture.disabled.delete('alice'); await login(client);
    await client.call('config.agent.set', { enabled: false, cloudUrl: 'wss://example.com', name: 'office' });
    expect(await client.call('account.status')).toEqual({ authenticated: false });
    expect(JSON.parse(await readFile(join(configDir, 'account.json'), 'utf8'))).toBeNull();
  });
});
