import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import ssh2 from 'ssh2';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { startServer, type RunningServer } from '../../src/terminal/server.js';
import { AppConfigStore } from '../../src/terminal/config/store.js';
import { createCloudDeviceClient, type CloudDeviceClient } from '../../src/cli/cloud-tunnel.js';
import { DeviceClient } from '../../src/cli/client.js';
import { resolveClient, deviceCommand } from '../../src/cli/servers.js';

function createMockSerialPort() {
  const ctor = function MockSerialPort(this: any, opts: { autoOpen: boolean }) {
    this.isOpen = true;
    this.open = (cb: (err?: Error | null) => void) => cb(null);
    this.close = (cb: () => void) => { this.isOpen = false; cb(); };
    this.write = (_data: Buffer, cb: (err?: Error | null) => void) => cb(null);
    this.on = (_event: string, _handler: (...args: unknown[]) => void) => {};
  } as any;
  ctor.list = () => Promise.resolve([{ path: 'COM3', manufacturer: 'FTDI' }]);
  return ctor;
}

vi.mock('serialport', () => ({
  SerialPort: createMockSerialPort(),
}));

const CLOUD_TOKEN = 'cloud-token-1234567890';
const SVR_TOKEN = 'svr-token-1234567890';

const tempDirs: string[] = [];
const cleanupTasks: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const task of cleanupTasks.splice(0)) await task();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.ENDLESS_TERMINAL_CLIENT_CONFIG;
  delete process.env.ENDLESS_TERMINAL_DEVICE_TOKEN;
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'endless-agent-e2e-'));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8000, intervalMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('等待条件超时');
}

describe('device-agent 端到端（cloud + svr agent + CLI 中继）', () => {
  it('agent 以唯一 ID 注册到 cloud，CLI 经中继通道操作远端能力', async () => {
    const cloud = await startCloudServer({
      port: 0,
      configDir: makeTempDir(),
      version: 'test',
      configOverrides: { token: CLOUD_TOKEN },
    });
    await cloud.security.setEnrollmentMode('auto');
    cleanupTasks.push(() => cloud.close());

    const configDir = makeTempDir();
    const configStore = new AppConfigStore(join(configDir, 'svr-config.json'));
    await configStore.writeAgentConfig({
      enabled: true,
      cloudUrl: `ws://127.0.0.1:${cloud.port}`,
      name: 'e2e-device',
    });

    const svr = await startServer({
      port: 0,
      host: '127.0.0.1',
      token: SVR_TOKEN,
      configDir,
      capturesDir: makeTempDir(),
    });
    cleanupTasks.push(() => svr.close());

    // agent 完成注册：cloud 目录出现在线设备
    await waitUntil(async () => {
      const response = await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } });
      const body = await response.json() as { devices: Array<{ online: boolean }> };
      return body.devices.length === 1 && body.devices[0].online;
    });
    const devicesResponse = await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } });
    const devices = (await devicesResponse.json()) as { devices: Array<{ deviceId: string; name: string; capabilities: string[]; p2p: boolean }> };
    const deviceId = devices.devices[0].deviceId;
    expect(deviceId).toMatch(/^dev-[0-9a-f]{16}$/);
    expect(devices.devices[0].name).toBe('e2e-device');
    expect(devices.devices[0].capabilities).toContain('port.list');
    // deviceId 由身份 provider 持久化在其身份文件，且与 system.capabilities 一致
    expect(JSON.parse(await readFile(join(configDir, 'svr-identity.json'), 'utf8')).deviceId).toBe(deviceId);

    // CLI 中继通道：远端 svr 映射为本机端点
    const device = await createCloudDeviceClient({
      cloudUrl: `ws://127.0.0.1:${cloud.port}`,
      cloudToken: CLOUD_TOKEN,
      deviceId,
      deviceToken: SVR_TOKEN,
      transport: 'relay',
    });
    cleanupTasks.push(() => device.close());
    expect(device.transport).toBe('relay');

    const capabilities = await device.client.capabilities();
    expect(capabilities.name).toBe('endlesst-terminal');
    expect(capabilities.methods).toContain('port.list');

    // 中继通道必须透明转发 canonical RPC 方法与参数。
    const ports = await device.client.call<{ ports: Array<{ path: string }> }>('port.list', {}, 15000);
    expect(ports.ports).toEqual([{ path: 'COM3', manufacturer: 'FTDI' }]);

    // 该用例验证中继；使用 RSA 避免 Ed25519 测试生成器裁掉随机公钥前导零。
    const sshServer = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('rsa', { bits: 2048 }).private] }, client => {
      client.on('error', () => { /* 主机密钥扫描会主动中止握手。 */ });
      client.on('authentication', context => {
        if (context.method === 'password' && context.password === 'secret') context.accept();
        else context.reject();
      });
      client.on('ready', () => client.on('session', accept => {
        const session = accept();
        session.on('exec', acceptExec => {
          const channel = acceptExec();
          channel.write('cloud-ssh\n');
          channel.exit(0);
          channel.end();
        });
      }));
    });
    await new Promise<void>(resolve => sshServer.listen(0, '127.0.0.1', resolve));
    cleanupTasks.push(() => new Promise<void>(resolve => sshServer.close(() => resolve())));
    const sshPort = (sshServer.address() as { port: number }).port;
    const scanned = await device.client.call<{ hostKeySha256: string }>('ssh.hostkey.scan', { host: '127.0.0.1', port: sshPort }, 15_000);
    const sshResult = await device.client.call<{ stdout: string; exitCode: number }>('ssh.exec', {
      host: '127.0.0.1', port: sshPort, username: 'tester', hostKeySha256: scanned.hostKeySha256,
      auth: { password: 'secret' }, command: 'status',
    }, 15_000);
    expect(sshResult).toMatchObject({ stdout: 'cloud-ssh\n', exitCode: 0 });

    // 设备侧 agent 状态可查询（经同一中继）
    const health = await device.client.call<{ sessions: unknown[] }>('system.health', {}, 15000);
    expect(health.sessions).toEqual([]);

    const local = new DeviceClient(svr.address);
    const opened = await local.call<{ sessionId: string }>('session.open', { port: 'COM3', baudRate: 115200 });
    const joined = await device.client.call<{ sessionId: string; mode: string }>('session.open', { port: 'COM3', baudRate: 115200 });
    expect(joined).toMatchObject({ sessionId: opened.sessionId, mode: 'writer' });
    await device.client.call('serial.write', { sessionId: joined.sessionId, data: 'cloud-shared' });
    const localRead = await local.call<{ data: string }>('serial.read', { sessionId: opened.sessionId, source: 'all' });
    expect(localRead.data).toContain('cloud-shared');
    await local.call('session.close', { sessionId: opened.sessionId });
    await expect(device.client.call('serial.write', { sessionId: joined.sessionId, data: 'still-connected' }))
      .resolves.toMatchObject({ bytesWritten: 15 });
    await local.dispose();
  }, 30000);

  it('设备离线时隧道建立快速失败并给出原因，不留挂死连接', async () => {
    const cloud = await startCloudServer({
      port: 0,
      configDir: makeTempDir(),
      version: 'test',
      configOverrides: { token: CLOUD_TOKEN },
    });
    await cloud.security.setEnrollmentMode('auto');
    cleanupTasks.push(() => cloud.close());

    const configDir = makeTempDir();
    const configStore = new AppConfigStore(join(configDir, 'svr-config.json'));
    await configStore.writeAgentConfig({ enabled: true, cloudUrl: `ws://127.0.0.1:${cloud.port}`, name: 'offline-device' });
    const svr = await startServer({
      port: 0, host: '127.0.0.1', token: SVR_TOKEN, configDir,
      capturesDir: makeTempDir(),
    });
    const deviceId = await new Promise<string>(resolve => {
      const deadline = Date.now() + 8000;
      const poll = async () => {
        const response = await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } });
        const body = await response.json() as { devices: Array<{ deviceId: string; online: boolean }> };
        if (body.devices[0]?.online) resolve(body.devices[0].deviceId);
        else if (Date.now() < deadline) setTimeout(poll, 50);
        else throw new Error('等待设备上线超时');
      };
      void poll();
    });
    await svr.close();
    // 等 cloud 标记离线。
    await waitUntil(async () => {
      const response = await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } });
      const body = await response.json() as { devices: Array<{ online: boolean }> };
      return body.devices[0] !== undefined && !body.devices[0].online;
    });

    const startedAt = Date.now();
    await expect(createCloudDeviceClient({
      cloudUrl: `ws://127.0.0.1:${cloud.port}`, cloudToken: CLOUD_TOKEN, deviceId, deviceToken: SVR_TOKEN, transport: 'auto',
    })).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    expect(Date.now() - startedAt).toBeLessThan(5000);
  }, 20000);

  it('中继隧道的 CLI 身份跨连接保留：相同 clientId 的后续连接仍是会话写入者', async () => {
    const cloud = await startCloudServer({
      port: 0,
      configDir: makeTempDir(),
      version: 'test',
      configOverrides: { token: CLOUD_TOKEN },
    });
    await cloud.security.setEnrollmentMode('auto');
    cleanupTasks.push(() => cloud.close());

    const configDir = makeTempDir();
    const configStore = new AppConfigStore(join(configDir, 'svr-config.json'));
    await configStore.writeAgentConfig({
      enabled: true,
      cloudUrl: `ws://127.0.0.1:${cloud.port}`,
      name: 'identity-device',
    });
    const svr = await startServer({
      port: 0,
      host: '127.0.0.1',
      token: SVR_TOKEN,
      configDir,
      capturesDir: makeTempDir(),
    });
    cleanupTasks.push(() => svr.close());

    await waitUntil(async () => {
      const response = await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } });
      const body = await response.json() as { devices: Array<{ online: boolean }> };
      return body.devices.length === 1 && body.devices[0].online;
    });
    const deviceId = ((await (await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } })).json()) as { devices: Array<{ deviceId: string }> }).devices[0].deviceId;

    // 第一条隧道：以固定 clientId 打开串口会话（对应 CLI 的 serial connect）。
    const persistentId = 'a'.repeat(32);
    const first = await createCloudDeviceClient({
      cloudUrl: `ws://127.0.0.1:${cloud.port}`,
      cloudToken: CLOUD_TOKEN,
      deviceId,
      deviceToken: SVR_TOKEN,
      transport: 'relay',
    });
    first.client.clientId = persistentId;
    const opened = await first.client.call<{ sessionId: string; mode: string }>('session.open', { port: 'COM3', baudRate: 115200 });
    expect(opened.mode).toBe('owner');
    await first.close();

    // 第二条隧道（新进程语义）：同一持久 clientId，应仍被识别为会话参与者。
    const second = await createCloudDeviceClient({
      cloudUrl: `ws://127.0.0.1:${cloud.port}`,
      cloudToken: CLOUD_TOKEN,
      deviceId,
      deviceToken: SVR_TOKEN,
      transport: 'relay',
    });
    second.client.clientId = persistentId;
    const health = await second.client.call<{ sessions: Array<{ port: string; mode?: string }> }>('system.health');
    const mine = health.sessions.find(session => session.port === 'COM3');
    expect(mine?.mode).toBe('owner');
    await second.close();
  });

  it('免密设备（--no-auth）经中继仍可用：不传 svrToken，鉴权由设备侧决定', async () => {
    const cloud = await startCloudServer({
      port: 0,
      configDir: makeTempDir(),
      version: 'test',
      configOverrides: { token: CLOUD_TOKEN },
    });
    await cloud.security.setEnrollmentMode('auto');
    cleanupTasks.push(() => cloud.close());

    const configDir = makeTempDir();
    const configStore = new AppConfigStore(join(configDir, 'svr-config.json'));
    await configStore.writeAgentConfig({
      enabled: true,
      cloudUrl: `ws://127.0.0.1:${cloud.port}`,
      name: 'open-device',
    });
    const svr = await startServer({
      port: 0,
      host: '127.0.0.1',
      noAuth: true,
      configDir,
      capturesDir: makeTempDir(),
    });
    cleanupTasks.push(() => svr.close());
    expect(svr.authRequired).toBe(false);

    await waitUntil(async () => {
      const response = await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } });
      const body = await response.json() as { devices: Array<{ deviceId: string; online: boolean }> };
      return body.devices.length === 1 && body.devices[0].online;
    });
    const deviceId = ((await (await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } })).json()) as { devices: Array<{ deviceId: string }> }).devices[0].deviceId;

    const device = await createCloudDeviceClient({
      cloudUrl: `ws://127.0.0.1:${cloud.port}`,
      cloudToken: CLOUD_TOKEN,
      deviceId,
      transport: 'relay',
    });
    cleanupTasks.push(() => device.close());
    // 设备未启用鉴权：CLI 不提供设备 token，仍能完成握手与设备调用。
    expect(device.transport).toBe('relay');
    expect((await device.client.capabilities()).authRequired).toBe(false);
    const ports = await device.client.call<{ ports: Array<{ path: string }> }>('port.list', {}, 15000);
    expect(ports.ports).toEqual([{ path: 'COM3', manufacturer: 'FTDI' }]);
  });

  it('resolveClient 对 cloud 设备条目走中继隧道', async () => {
    const cloud = await startCloudServer({
      port: 0,
      configDir: makeTempDir(),
      version: 'test',
      configOverrides: { token: CLOUD_TOKEN },
    });
    await cloud.security.setEnrollmentMode('auto');
    cleanupTasks.push(() => cloud.close());

    const configDir = makeTempDir();
    const configStore = new AppConfigStore(join(configDir, 'svr-config.json'));
    await configStore.writeAgentConfig({
      enabled: true,
      cloudUrl: `ws://127.0.0.1:${cloud.port}`,
      name: 'e2e-device',
    });
    const svr = await startServer({
      port: 0,
      host: '127.0.0.1',
      token: SVR_TOKEN,
      configDir,
      capturesDir: makeTempDir(),
    });
    cleanupTasks.push(() => svr.close());

    await waitUntil(async () => {
      const response = await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } });
      const body = await response.json() as { devices: Array<{ online: boolean }> };
      return body.devices.length === 1 && body.devices[0].online;
    });
    const devicesResponse = await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } });
    const deviceId = ((await devicesResponse.json()) as { devices: Array<{ deviceId: string }> }).devices[0].deviceId;

    // 写入 cli-servers.json 并通过 resolveClient 建立隧道
    const clientConfigPath = join(makeTempDir(), 'cli-servers.json');
    writeFileSync(clientConfigPath, JSON.stringify({
      version: 1,
      clouds: [{ name: 'h1', url: `ws://127.0.0.1:${cloud.port}`, token: CLOUD_TOKEN }],
      servers: [{ name: 'dev1', cloud: 'h1', deviceId }],
    }), { mode: 0o600 });
    process.env.ENDLESS_TERMINAL_CLIENT_CONFIG = clientConfigPath;
    process.env.ENDLESS_TERMINAL_DEVICE_TOKEN = SVR_TOKEN;
    const updated = await deviceCommand('device set-key', { name: 'dev1', 'token-env': 'ENDLESS_TERMINAL_DEVICE_TOKEN' }) as { device: { name: string; hasToken: boolean } };
    expect(updated.device).toMatchObject({ name: 'dev1', hasToken: true });

    const client = await resolveClient({ device: deviceId });
    const capabilities = await client.capabilities();
    expect(capabilities.name).toBe('endlesst-terminal');
  });
});
