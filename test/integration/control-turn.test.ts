import { afterEach, describe, expect, it, vi } from 'vitest';
import '../helpers/p2p-diagnostics.js';
import { DeviceClient } from '../../src/cli/client.js';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { casdoorFixture } from '../fixtures/casdoor.js';
import { relayPeriod } from '../../src/common/cloud/guest.js';
import { startCoturnFixture } from '../helpers/coturn-fixture.js';
import { startCloudServer } from '../../src/cloud/server.js';
import { startServer } from '../../src/terminal/server.js';
import { createCloudDeviceClient, type CloudDeviceClient } from '../../src/cli/cloud-tunnel.js';

const closes: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});

async function fixture(metered = false) {
  const identity = metered ? await casdoorFixture() : undefined;
  if (identity) { vi.stubEnv('ENDLESST_CASDOOR_TEST_SECRET', 'fixture-secret'); closes.push(identity.close); }
  const coturn = await startCoturnFixture(); closes.push(coturn.close);
  const cloud = await startCloudServer({ configDir: join(coturn.directory, 'cloud'), host: '127.0.0.1', port: 0, version: 'test',
    configOverrides: { token: 'control-test', stunAddr: '127.0.0.1', stunPort: coturn.stunPort, turn: coturn.config, ...(identity ? { membership: identity.config } : {}) } });
  closes.push(() => cloud.close()); await cloud.security.setEnrollmentMode('auto');
  const server = await startServer({ configDir: join(coturn.directory, 'terminal'),
    capturesDir: join(coturn.directory, 'captures'), agent: { enabled: false } });
  closes.push(() => server.close());
  const cloudUrl = `ws://127.0.0.1:${cloud.port}`;
  // 独立 fixture agent 仅连接本次启动的回环 Cloud。
  await server.agent.configure({ enabled: true, guestEnabled: metered, mode: 'custom', cloudUrl });
  await expect.poll(() => server.agent.status().connected, { timeout: 5000 }).toBe(true);
  const connect = async (transport: 'auto' | 'p2p' | 'turn' | 'relay', turnTimeoutMs = 5000, token = server.generatedToken) => {
    const client = await createCloudDeviceClient({ cloudUrl, cloudToken: metered ? '' : 'control-test', deviceId: server.deviceId,
      deviceToken: token, transport, p2pTimeoutMs: 400, turnTimeoutMs });
    closes.push(() => client.close()); return client;
  };
  const users = () => {
    const db = new DatabaseSync(coturn.config.userdb, { readOnly: true });
    try { return db.prepare("SELECT COUNT(*) AS count FROM turnusers_lt WHERE name GLOB 'cloud-*'").get()!.count; }
    finally { db.close(); }
  };
  return { coturn, cloud, server, connect, users };
}

describe.skipIf(!process.env.ENDLESST_TEST_TURNSERVER)('真实 coturn 控制通道', () => {
  it('强制 TURN 使用双 relay 候选，传输大 RPC 并在关闭时撤销凭据', async () => {
    const { cloud, server, connect, users } = await fixture();
    const forwarded = vi.spyOn(cloud.channels, 'routeFrame');
    const device = await connect('turn');
    expect(device.transport).toBe('turn');
    expect(device.client.connectionDiagnostics!()).toMatchObject({ turnAttempts: 1, iceCandidates: { local: 'relay', remote: 'relay' } });
    expect((await device.client.capabilities()).deviceId).toBe(server.deviceId);
    const executable = "'" + process.execPath.replace(/'/g, "'\\''") + "'";
    const output = await device.client.call('host.exec', { command: `${executable} -e 'process.stdout.write("x".repeat(600000))'` });
    expect(output).toMatchObject({ stdout: 'x'.repeat(600000), exitCode: 0 });
    expect(forwarded).not.toHaveBeenCalled(); expect(users()).toBe(1);
    expect(cloud.metrics.snapshot(cloud.channels.activeUsage()).connections).toMatchObject({ turn: 1, activeTurn: 1, p2p: 0, relay: 0 });
    await device.close(); await expect.poll(users).toBe(0);
  }, 20_000);

  it('绑定前拒绝 TURN 且不发凭据，绑定后免 CLI 登录计入账号流量', async () => {
    const { cloud, server, connect, users } = await fixture(true);
    for (const transport of ['turn', 'relay'] as const) await expect(connect(transport)).rejects.toMatchObject({ code: 'RELAY_ACCOUNT_REQUIRED' });
    expect(users()).toBe(0); expect(cloud.channels.countIncludingPending()).toBe(0);
    const local = new DeviceClient(server.address);
    try { await local.call('account.login', { username: 'alice', password: 'FixturePassword8!' }); } finally { await local.dispose(); }
    const opened = await connect('turn');
    expect(await opened.client.call('host.exec', { command: 'printf traffic-fixture' })).toMatchObject({ stdout: 'traffic-fixture' });
    await expect.poll(() => cloud.store.relayBytes('user', 'user-alice', relayPeriod())).toBeGreaterThan(0);
    const usage = cloud.metrics.snapshot(cloud.channels.activeUsage()).relay;
    expect(usage.usedBytes).toBeGreaterThan(0);
    cloud.store.recordRelayBytes(server.deviceId, 1024 * 1024 * 1024, relayPeriod());
    expect(await opened.client.health()).toBeTruthy();
    await expect(connect('turn')).rejects.toMatchObject({ code: 'RELAY_QUOTA_EXCEEDED' });
    await expect(connect('relay')).rejects.toMatchObject({ code: 'RELAY_QUOTA_EXCEEDED' });
    const direct = await connect('p2p');
    // 等待最后一个 TURN 响应被记账，再验证直连流量不改变账本。
    await opened.close(); await new Promise(resolve => setTimeout(resolve, 100));
    const before = cloud.store.relayBytes('user', 'user-alice', relayPeriod());
    expect(await direct.client.health()).toBeTruthy();
    expect(cloud.store.relayBytes('user', 'user-alice', relayPeriod())).toBe(before);
  }, 20_000);

  it('auto 直连无法协商时优先使用 TURN，Cloud 不转发 RPC 数据', async () => {
    const { cloud, connect, users } = await fixture();
    const directIds = new Set<number>(), originalOpen = cloud.channels.openChannel.bind(cloud.channels), originalSignal = cloud.channels.routeSignal.bind(cloud.channels);
    vi.spyOn(cloud.channels, 'openChannel').mockImplementation((agent, message, cli) => {
      if (message.transport === 'p2p') directIds.add(message.channelId);
      return originalOpen(agent, message, cli);
    });
    // 只阻断直连信令，不替换 TURN 候选或数据面。
    vi.spyOn(cloud.channels, 'routeSignal').mockImplementation((conn, message) => directIds.has(message.channelId) ? true : originalSignal(conn, message));
    const forwarded = vi.spyOn(cloud.channels, 'routeFrame');
    const device = await connect('auto');
    expect(device.transport).toBe('turn');
    expect(device.client.connectionDiagnostics!()).toMatchObject({ p2pAttempts: 3, turnAttempts: 1, fallbackReason: 'ICE_TIMEOUT', iceCandidates: { local: 'relay', remote: 'relay' } });
    expect(forwarded).not.toHaveBeenCalled(); expect(users()).toBe(1);
  }, 20_000);

  it('coturn 暂停且直连不可用时 auto 回落 Cloud，强制 TURN 明确失败', async () => {
    const { coturn, cloud, connect, users } = await fixture();
    vi.spyOn(cloud.channels, 'routeSignal').mockReturnValue(true);
    coturn.child.kill('SIGSTOP');
    try {
      const device = await connect('auto', 400);
      expect(device.transport).toBe('relay');
      expect(device.client.connectionDiagnostics!()).toMatchObject({ p2pAttempts: 3, turnAttempts: 3, fallbackReason: 'TURN_FAILED' });
      expect((await device.client.capabilities()).deviceId).toBeDefined();
      await expect.poll(users).toBe(0);
      await expect(connect('turn', 400)).rejects.toMatchObject({ code: 'TURN_UNAVAILABLE' });
      await expect.poll(users).toBe(0);
    } finally { coturn.child.kill('SIGCONT'); }
  }, 20_000);

  it('TURN 上的设备鉴权失败直接拒绝，不回落 Cloud 绕过鉴权', async () => {
    const { cloud, connect, users } = await fixture();
    const forwarded = vi.spyOn(cloud.channels, 'routeFrame');
    await expect(connect('turn', 5000, 'wrong-device-token')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(forwarded).not.toHaveBeenCalled(); await expect.poll(users).toBe(0);
  }, 20_000);
});
