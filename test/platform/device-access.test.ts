import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../helpers/p2p-diagnostics.js';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { startServer, type RunningServer } from '../../src/terminal/server.js';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { createCloudDeviceClient, type CloudDeviceClient } from '../../src/cli/cloud-tunnel.js';
import { DeviceClient } from '../../src/cli/client.js';
import { openCloudDevice, readServers, resolveClient, deviceCommand, writeServers } from '../../src/cli/servers.js';
import { daemonCommand, readDaemonState } from '../../src/cli/daemon.js';
import { decodeInvitation, type AccessCredential, type AccessInvitation } from '../../src/common/device-access.js';
import { relayPeriod } from '../../src/common/cloud/guest.js';
import { shutdownP2PRuntime } from '../../src/common/cloud/p2p.js';
import { casdoorFixture } from '../fixtures/casdoor.js';

vi.mock('serialport', () => ({ SerialPort: Object.assign(function () {}, { list: async () => [] }) }));
let dir: string, cloud: CloudServerHandle, terminal: RunningServer, local: DeviceClient, fixture: Awaited<ReturnType<typeof casdoorFixture>>, cloudUrl: string;
const clients: CloudDeviceClient[] = [];
async function wait(check: () => boolean | Promise<boolean>) { for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); } throw new Error('Condition timed out'); }
beforeEach(async () => {
  vi.stubEnv('ENDLESST_CASDOOR_TEST_SECRET', 'fixture-secret'); fixture = await casdoorFixture();
  fixture.config.free = { relayMonthlyBytes: 1024 * 1024 * 1024 };
  dir = await mkdtemp(join(process.cwd(), 'test/.tmp-device-access-'));
  vi.stubEnv('ENDLESS_TERMINAL_CLIENT_CONFIG', join(dir, 'cli.json'));
  cloud = await startCloudServer({ configDir: join(dir, 'cloud'), port: 0, host: '127.0.0.1', version: 'test', configOverrides: { membership: fixture.config, stunAddr: '127.0.0.1' } });
  cloudUrl = `ws://127.0.0.1:${cloud.port}`;
  terminal = await startServer({ port: 0, configDir: join(dir, 'terminal'), capturesDir: join(dir, 'captures'), token: 'fixture-master-key', agent: { enabled: false } });
  local = new DeviceClient(`http://127.0.0.1:${terminal.port}`);
  await terminal.agent.configure({ enabled: true, guestEnabled: true, mode: 'custom', cloudUrl });
  await wait(() => terminal.agent.status().connected);
});
afterEach(async () => {
  vi.restoreAllMocks(); for (const client of clients.splice(0)) await client.close();
  await local?.dispose(); await terminal?.close(); await cloud?.close(); await fixture?.close();
  vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
afterAll(async () => { await shutdownP2PRuntime(); }, 30000);
async function invitation(mode: 'session' | 'persistent' = 'persistent', policy?: import('../../src/common/device-access.js').AccessPolicy) {
  const result = await local.call('access.invite.create', { mode, policy }) as { invitation: string };
  const invite = decodeInvitation(result.invitation);
  const credential: AccessCredential = { id: invite.id, clientId: randomBytes(16).toString('hex'), key: randomBytes(32).toString('hex'), mode, expiresAt: null };
  return { invite, credential, encoded: result.invitation };
}
async function connect(credential: AccessCredential, invite?: AccessInvitation, transport: 'relay' | 'p2p' | 'turn' | 'auto' = 'p2p') {
  const opened = await createCloudDeviceClient({ cloudUrl, cloudToken: '', deviceId: terminal.deviceId, accessCredential: credential, invitation: invite, transport,
    clientName: 'Fixture Agent', p2pTimeoutMs: 5000, onAuthorized: async grant => { Object.assign(credential, grant); } });
  clients.push(opened); return opened;
}
async function close(opened: CloudDeviceClient) { await opened.close(); await wait(() => cloud.channels.countIncludingPending() === 0); }
async function login() {
  return local.call('account.login', { username: 'alice', password: 'FixturePassword8!' });
}

it('本次协助可重连，结束后已有连接和后续连接失效，邀请不能二次兑换', async () => {
  const item = await invitation('session'); let opened = await connect(item.credential, item.invite);
  expect((await opened.client.capabilities()).deviceId).toBe(terminal.deviceId);
  await expect(opened.client.call('access.invite.create', { mode: 'persistent' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await close(opened); opened = await connect(item.credential);
  expect((await opened.client.call('host.exec', { command: 'echo assistance' }) as { stdout: string }).stdout.trim()).toBe('assistance');
  await local.call('access.revoke', { id: item.credential.id });
  await wait(() => cloud.channels.countIncludingPending() === 0);
  await expect(opened.client.capabilities()).rejects.toThrow();
  await expect(connect(item.credential)).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  await expect(connect({ ...item.credential, clientId: randomBytes(16).toString('hex') }, item.invite)).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
}, 20000);

it.each(['relay', 'p2p'] as const)('%s：绑定账号保留通道及设备授权，重连共享账号额度', async transport => {
  const item = await invitation();
  if (transport === 'relay') await expect(connect(item.credential, item.invite, transport)).rejects.toMatchObject({ code: 'RELAY_ACCOUNT_REQUIRED' });
  let opened = await connect(item.credential, transport === 'p2p' ? item.invite : undefined, 'p2p');
  await login(); await wait(() => terminal.agent.status().pairingStatus === 'paired');
  expect((await opened.client.capabilities()).deviceId).toBe(terminal.deviceId);
  const second = await invitation();
  const concurrent = await connect(second.credential, second.invite, transport);
  expect((await concurrent.client.capabilities()).deviceId).toBe(terminal.deviceId);
  await concurrent.close(); await wait(() => cloud.channels.channelCount() === 1);
  await close(opened); await local.call('account.logout'); opened = await connect(item.credential, undefined, transport);
  expect((await opened.client.call('host.exec', { command: 'echo account-independent' }) as { stdout: string }).stdout.trim()).toBe('account-independent');
  if (transport === 'relay') expect(cloud.store.relayBytes('user', 'user-alice', relayPeriod())).toBeGreaterThan(0);
  await local.call('access.revoke', { id: item.credential.id }); await wait(() => cloud.channels.countIncludingPending() === 0);
  await expect(connect(item.credential, undefined, transport)).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
}, 30000);

it('中继计入所属账号，达到账号额度只拒绝中继，P2P 仍可连接', async () => {
  await login(); const item = await invitation(); let opened = await connect(item.credential, item.invite, 'relay'); await close(opened);
  cloud.store.recordRelayBytes(terminal.deviceId, 1024 * 1024 * 1024, relayPeriod());
  await expect(connect(item.credential, undefined, 'relay')).rejects.toMatchObject({ code: 'RELAY_QUOTA_EXCEEDED', data: { scope: 'account', period: relayPeriod(), limitBytes: 1024 * 1024 * 1024, resetsAt: expect.stringMatching(/T00:00:00.000Z$/) }, message: expect.stringContaining('bytes; period:') });
  opened = await connect(item.credential, undefined, 'p2p'); expect(opened.transport).toBe('p2p');
}, 20000);

it('设备已消费邀请但客户端保存回执失败时可用预先保存的密钥恢复，不能重复消费', async () => {
  const item = await invitation();
  await expect(createCloudDeviceClient({ cloudUrl, cloudToken: '', deviceId: terminal.deviceId, accessCredential: item.credential, invitation: item.invite, transport: 'p2p',
    onAuthorized: async () => { throw new Error('Fixture disk failure'); } })).rejects.toThrow('Fixture disk failure');
  const reopened = await openCloudDevice({ cloudUrl, cloudToken: '', deviceId: terminal.deviceId, accessCredential: item.credential, invitation: item.invite, transport: 'p2p' }); clients.push(reopened);
  expect((await reopened.client.capabilities()).deviceId).toBe(terminal.deviceId); await close(reopened);
  await expect(connect({ ...item.credential, clientId: 'e'.repeat(32), key: 'f'.repeat(64) }, item.invite)).rejects.toMatchObject({ code: 'INVITE_USED' });
});

it('未登录设备可同时授权多个客户端，撤销一个不影响另一个', async () => {
  const first = await invitation(), second = await invitation();
  const a = await connect(first.credential, first.invite), b = await connect(second.credential, second.invite);
  expect(cloud.channels.channelCount()).toBe(2);
  await local.call('access.revoke', { id: first.credential.id });
  await wait(() => cloud.channels.channelCount() === 1);
  await expect(a.client.capabilities()).rejects.toThrow();
  expect((await b.client.capabilities()).deviceId).toBe(terminal.deviceId);
});

it('账号不可用只拒绝新的账号额度中继，设备授权直连仍可使用', async () => {
  await login(); const item = await invitation(); fixture.disabled.add('alice');
  await expect(connect(item.credential, item.invite, 'relay')).rejects.toMatchObject({ code: 'OWNER_UNAVAILABLE' });
  const direct = await connect(item.credential, undefined, 'p2p');
  expect(await direct.client.health()).toBeTruthy();
  fixture.disabled.delete('alice'); fixture.unavailable(true);
  await expect(connect(item.credential, undefined, 'relay')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  await new Promise(resolve => setTimeout(resolve, 5200));
  expect(await direct.client.health()).toBeTruthy();
  fixture.unavailable(false); const opened = await connect(item.credential, undefined, 'relay');
  expect((await opened.client.capabilities()).deviceId).toBe(terminal.deviceId);
}, 20000);

it('通道确认期间撤销授权，不交付迟到的通道', async () => {
  const item = await invitation(); const opened = await connect(item.credential, item.invite); await close(opened);
  const gate = Promise.withResolvers<void>(), original = cloud.channels.openChannel.bind(cloud.channels); let confirmed = false;
  vi.spyOn(cloud.channels, 'openChannel').mockImplementationOnce(async (...args) => { const result = await original(...args); confirmed = true; await gate.promise; return result; });
  const connecting = connect(item.credential).catch(error => error);
  try { await wait(() => confirmed); await local.call('access.revoke', { id: item.credential.id }); }
  finally { gate.resolve(); }
  expect(await connecting).toBeInstanceOf(Error); await wait(() => cloud.channels.countIncludingPending() === 0);
});

it('CLI 标准输入接受邀请并保存，普通命令重连，列表和命令输出不泄漏密钥', async () => {
  const item = await invitation();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'device', 'connect', '--invite-stdin', '--transport', 'p2p', '--as', 'bench', '--json'], { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = ''; child.stdout.on('data', value => output += value); child.stderr.on('data', value => errors += value);
  const exited = new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); }); child.stdin.end(item.encoded + '\n');
  expect(await exited, errors).toBe(0);
  const saved = await readServers(), entry = saved.servers[0];
  expect(entry.pendingInvitation).toBeUndefined(); expect(entry.access?.mode).toBe('persistent'); expect(saved.default).toBe('bench');
  const publicView = JSON.stringify(await deviceCommand('device list', {}));
  for (const value of [item.invite.secret, entry.access!.key, item.encoded]) { expect(publicView).not.toContain(value); expect(output + errors).not.toContain(value); }
  if (process.platform !== 'win32') expect((await stat(join(dir, 'cli.json'))).mode & 0o777).toBe(0o600);
  await wait(() => cloud.channels.countIncludingPending() === 0);
  const client = await resolveClient({}); try { expect((await client.capabilities()).deviceId).toBe(terminal.deviceId); } finally { await client.dispose(); }
  const audit = await readFile(join(dir, 'terminal/device-access.json'), 'utf8'); expect(audit).not.toContain(item.invite.secret);
}, 30000);

it('常驻连接使用设备授权而不刷新无关账号，撤销后停止重试', async () => {
  const item = await invitation(); const opened = await connect(item.credential, item.invite); await close(opened);
  await writeServers({ version: 1, default: 'bench', servers: [{ name: 'bench', deviceId: terminal.deviceId, cloud: 'fixture', transport: 'p2p', access: item.credential }],
    clouds: [{ name: 'fixture', url: cloudUrl, auth: { accessToken: 'unrelated-expired-account', expiresAt: 1 } }] });
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', '__connection-worker', 'bench'], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = ''; child.stderr.on('data', value => errors += value);
  let exited = false; const exit = new Promise<void>(resolve => child.once('exit', () => { exited = true; resolve(); }));
  try {
    await wait(async () => Boolean((await readDaemonState())?.tunnels.bench));
    const client = await resolveClient({});
    try { expect((await client.capabilities()).deviceId).toBe(terminal.deviceId); expect(client.connectionDiagnostics?.().source).toBe('daemon'); }
    finally { await client.dispose(); }
    await local.call('access.revoke', { id: item.credential.id });
    await wait(() => exited); expect(child.exitCode, errors).toBe(0);
    expect(errors).not.toContain(item.credential.key);
  } finally { if (!exited) { child.kill(); await exit; } }
}, 20000);

it.each(['relay', 'turn'] as const)('未绑定设备的 %s 明确要求绑定，设备授权继续用于免费直连', async transport => {
  const item = await invitation();
  await expect(connect(item.credential, item.invite, transport)).rejects.toMatchObject({
    code: 'RELAY_ACCOUNT_REQUIRED', data: { deviceId: terminal.deviceId, attemptedTransport: transport, stage: 'channel-open' },
    message: expect.stringContaining('An authorized Agent does not need a separate sign-in'),
  });
  expect(cloud.channels.countIncludingPending()).toBe(0);
  const direct = await connect(item.credential);
  expect(await direct.client.health()).toBeTruthy();
  expect(cloud.store.relayBytes('device', terminal.deviceId, relayPeriod())).toBe(0);
});

it('自动连接直连失败后返回中继准入原因，同时保留直连失败诊断', async () => {
  const item = await invitation(), original = cloud.channels.routeSignal.bind(cloud.channels);
  const signals = vi.spyOn(cloud.channels, 'routeSignal').mockImplementation((conn, message) =>
    message.type === 'p2p.offer' || message.type === 'p2p.answer' || message.type === 'p2p.candidate' ? true : original(conn, message));
  try {
    await expect(createCloudDeviceClient({ cloudUrl, cloudToken: '', deviceId: terminal.deviceId, accessCredential: item.credential,
      invitation: item.invite, transport: 'auto', p2pTimeoutMs: 100 })).rejects.toMatchObject({
      code: 'RELAY_ACCOUNT_REQUIRED', data: { p2pAttempts: 3, turnAttempts: 0, fallbackReason: 'ICE_TIMEOUT', attemptedTransport: 'turn' },
      message: expect.stringContaining('Direct connection was not established (ICE_TIMEOUT)'),
    });
    await wait(() => cloud.channels.countIncludingPending() === 0);
  } finally { signals.mockRestore(); }
});

async function cli(args: string[], input?: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', ...args], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = ''; child.stdout.on('data', value => output += value); child.stderr.on('data', value => errors += value);
  child.stdin.end(input);
  const code = await new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
  return { code, output, errors };
}

it('CLI 管道默认输出、显式 JSON 和后台连接均保留具体拒绝，不泄漏邀请或授权密钥', async () => {
  const item = await invitation();
  const rejected = await cli(['device', 'connect', '--invite-stdin', '--transport', 'relay', '--as', 'bench', '--json'], item.encoded + '\n');
  expect(rejected.code).toBe(3);
  const error = JSON.parse(rejected.output).error;
  expect(error).toMatchObject({ code: 'RELAY_ACCOUNT_REQUIRED', data: { deviceId: terminal.deviceId, attemptedTransport: 'relay' } });
  expect(rejected.errors).toBe(''); expect(error.message).toContain('Terminal > Account');
  const saved = (await readServers()).servers[0]; expect(saved.access).toBeDefined();
  const plain = await cli(['device', 'status', '--device', terminal.deviceId]);
  expect(plain.code).toBe(3); expect(JSON.parse(plain.output).error.code).toBe('RELAY_ACCOUNT_REQUIRED');
  try {
    const background = await cli(['connection', 'start', '--device', 'bench', '--json']);
    expect(background.code).toBe(3);
    expect(JSON.parse(background.output).error).toMatchObject({ code: 'RELAY_ACCOUNT_REQUIRED', data: { deviceId: terminal.deviceId } });
    const status = await daemonCommand('connection status', {});
    expect(status).toMatchObject({ errors: { bench: { code: 'RELAY_ACCOUNT_REQUIRED' } } });
    for (const secret of [item.encoded, item.invite.secret, saved.access!.key]) {
      expect(rejected.output + rejected.errors + plain.output + plain.errors + background.output + background.errors + JSON.stringify(status)).not.toContain(secret);
    }
  } finally { await daemonCommand('connection stop', {}); }
  // 中继失败已保存设备授权，绑定后无需兑换新邀请或登录 Agent。
  await login(); const client = await resolveClient({ device: terminal.deviceId });
  try { expect((await client.capabilities()).deviceId).toBe(terminal.deviceId); } finally { await client.dispose(); }
}, 30000);

it('Terminal 本机服务错误保留稳定错误码与底层失败详情', async () => {
  await login(); const item = await invitation();
  vi.spyOn(cloud.channels, 'openChannel').mockResolvedValueOnce({ ok: false, transport: 'relay', error: 'connect ECONNREFUSED 127.0.0.1:12345' });
  await expect(connect(item.credential, item.invite, 'relay')).rejects.toMatchObject({
    code: 'AGENT_UNAVAILABLE', message: expect.stringContaining('Server detail: connect ECONNREFUSED'),
    data: { serverMessage: 'connect ECONNREFUSED 127.0.0.1:12345', stage: 'channel-open' },
  });
});

it('Cloud 配对保持档案范围、期限与重新连接后的只读权限', async () => {
  const target = { id: randomUUID(), name: 'A', serial: { port: 'fixture', baudRate: 115200 } };
  await local.call('config.targets.save', { target });
  const item = await invitation('session', { targetId: target.id, actions: ['serial.read'], durationMs: 60000 });
  let opened = await connect(item.credential, item.invite);
  expect(item.credential.expiresAt).toBeGreaterThan(Date.now());
  expect((await opened.client.capabilities()).methods).not.toContain('host.exec');
  await close(opened);
  opened = await connect(item.credential);
  await expect(opened.client.call('host.exec', { command: 'echo denied' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(opened.client.call('config.targets.list')).resolves.toMatchObject({ targets: [target] });
}, 20000);
