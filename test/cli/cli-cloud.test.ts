import { CLOUD_PROTOCOL_VERSION } from '../../src/common/cloud/protocol.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { cloudCommand } from '../../src/cli/cloud.js';
import { deviceCommand, readServers, writeServers } from '../../src/cli/servers.js';
import { CliError } from '../../src/cli/client.js';

// 固定 token 输入，避免测试触碰 TTY/stdin；返回值须与 cloud 实际 token 一致。
vi.mock('../../src/cli/token-input.js', () => ({
  readToken: () => Promise.resolve('cloud-token-1234567890'),
  validateToken: (value: string) => value,
}));

const CLOUD_TOKEN = 'cloud-token-1234567890';
const DEVICE_ID = 'dev-0000000000000001';

const tempDirs: string[] = [];
const cleanupTasks: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const task of cleanupTasks.splice(0)) await task();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.ENDLESS_TERMINAL_CLIENT_CONFIG;
  delete process.env.ENDLESST_OFFICIAL_CLOUD_URL;
  delete process.env.ENDLESST_OFFICIAL_CLOUD_TOKEN;
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'endless-cli-cloud-test-'));
  tempDirs.push(dir);
  return dir;
}

function useClientConfig(content: unknown): void {
  const path = join(makeTempDir(), 'cli-servers.json');
  writeFileSync(path, JSON.stringify(content), { mode: 0o600 });
  process.env.ENDLESS_TERMINAL_CLIENT_CONFIG = path;
}

async function startCloudWithDevice(): Promise<{ cloud: CloudServerHandle; closeAgent: () => Promise<void> }> {
  const cloud = await startCloudServer({ port: 0,
 configDir: makeTempDir(), version: 'test', configOverrides: { token: CLOUD_TOKEN } });
  const registrationToken = await cloud.security.issueCredential(DEVICE_ID);
  cleanupTasks.push(() => cloud.close());
  const agent = new WebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
  cleanupTasks.push(() => agent.close());
  await new Promise<void>((resolve, reject) => {
    agent.on('open', () => {
      agent.send(JSON.stringify({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'agent', deviceId: DEVICE_ID, token: registrationToken }));
      agent.on('message', data => {
        const message = JSON.parse(String(data)) as Record<string, unknown>;
        if (message.type === 'helloAck') {
          agent.send(JSON.stringify({ type: 'register', deviceId: DEVICE_ID, name: 'lab-1', version: '1.0.0', capabilities: ['port.list'], p2p: false }));
        }
        if (message.type === 'registerAck') resolve();
      });
    });
    agent.on('error', reject);
  });
  return {
    cloud,
    closeAgent: () =>
      new Promise<void>(resolve => {
        agent.close();
        agent.on('close', () => resolve());
      }),
  };
}

describe('cli-servers.json cloud 配置', () => {
  it('设备条目仅使用 cloud 与 deviceId', async () => {
    useClientConfig({
      version: 1,
      clouds: [{ name: 'ecs', url: 'ws://cloud.example:38767', token: 't' }],
      servers: [
        { name: 'lab-1', cloud: 'ecs', deviceId: DEVICE_ID, transport: 'relay' },
      ],
    });
    const config = await readServers();
    expect(config.clouds).toHaveLength(1);
    expect(config.servers[0]).toMatchObject({ cloud: 'ecs', deviceId: DEVICE_ID, transport: 'relay' });
  });

  it('url 与 cloud/deviceId 混用被拒绝', async () => {
    useClientConfig({
      version: 1,
      clouds: [{ name: 'ecs', url: 'ws://cloud.example:38767' }],
      servers: [{ name: 'bad', url: 'http://127.0.0.1:38765', cloud: 'ecs', deviceId: DEVICE_ID }],
    });
    await expect(readServers()).rejects.toThrow(CliError);
  });
});

describe('cloud 命令', () => {
  it('官方 Cloud 不使用环境中的共享凭据，也不在保存配置中暴露地址', async () => {
    const { cloud } = await startCloudWithDevice();
    process.env.ENDLESST_OFFICIAL_CLOUD_URL = `ws://127.0.0.1:${cloud.port}`;
    process.env.ENDLESST_OFFICIAL_CLOUD_TOKEN = CLOUD_TOKEN;
    useClientConfig({ version: 1, servers: [] });
    await expect(cloudCommand('cloud add', { name: 'official', official: true })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect((await readServers()).clouds).toBeUndefined();
    await writeServers({ version: 1, servers: [], clouds: [{ name: 'official', official: true }] });
    const listed = await cloudCommand('cloud list', {}) as { clouds: Record<string, unknown>[] };
    expect(listed.clouds).toEqual([{ name: 'official', official: true, hasToken: false }]);
  });

  it('add/list/connect/disconnect 全流程', async () => {
    const { cloud } = await startCloudWithDevice();
    useClientConfig({ version: 1, servers: [] });

    const added = await cloudCommand('cloud add', { name: 'ecs', url: `ws://127.0.0.1:${cloud.port}`, 'token-prompt': true }) as { cloud: { hasToken: boolean } };
    expect(added.cloud.hasToken).toBe(true);

    const listed = await cloudCommand('device list', { cloud: 'ecs' }) as { devices: Array<{ deviceId: string; online: boolean; name: string }> };
    expect(listed.devices).toHaveLength(1);
    expect(listed.devices[0]).toMatchObject({ deviceId: DEVICE_ID, online: true, name: 'lab-1' });

    const connected = await cloudCommand('device connect', { device: DEVICE_ID, cloud: 'ecs', as: 'lab-1', transport: 'relay', 'stun-server': 'stun.miwifi.com:3478', 'token-prompt': true }) as { device: { name: string; hasToken: boolean } };
    expect(connected.device.name).toBe('lab-1');
    expect(connected.device.hasToken).toBe(true);

    const afterConnect = await readServers();
    expect(afterConnect.servers).toContainEqual(expect.objectContaining({ name: 'lab-1', cloud: 'ecs', deviceId: DEVICE_ID, token: CLOUD_TOKEN, stunServer: 'stun.miwifi.com:3478' }));

    await expect(cloudCommand('device connect', { device: DEVICE_ID, cloud: 'ecs', as: 'lab-1' })).resolves.toMatchObject({ device: { name: 'lab-1' } });
    expect((await readServers()).servers.filter(server => server.name === 'lab-1')).toHaveLength(1);

    const disconnected = await deviceCommand('device remove', { name: 'lab-1' }) as { removed: string };
    expect(disconnected.removed).toBe('lab-1');

    const removed = await cloudCommand('cloud remove', { name: 'ecs' }) as { removed: string };
    expect(removed.removed).toBe('ecs');
    expect((await readServers()).clouds).toHaveLength(0);
  });

  it('公网 cloud 地址拒绝明文 ws', async () => {
    useClientConfig({ version: 1, servers: [] });
    await expect(cloudCommand('cloud add', { name: 'remote', url: 'ws://cloud.example:38767' }))
      .rejects.toThrow(/wss/);
  });

  it('connect 未知设备报错；设备下线后报离线；remove 未配对条目被拒', async () => {
    const { cloud, closeAgent } = await startCloudWithDevice();
    useClientConfig({ version: 1, clouds: [{ name: 'ecs', url: `ws://127.0.0.1:${cloud.port}`, token: CLOUD_TOKEN }], servers: [] });

    await expect(cloudCommand('device connect', { device: 'dev-ffffffffffffffff', cloud: 'ecs' })).rejects.toThrow(/未在 cloud 注册过/);

    await closeAgent();
    await expect(cloudCommand('device connect', { device: DEVICE_ID, cloud: 'ecs' })).rejects.toThrow(/当前不在线/);

    await expect(deviceCommand('device remove', { name: 'direct' })).rejects.toThrow(/未添加服务端/);
  });
});
