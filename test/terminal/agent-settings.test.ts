import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { AgentManager } from '../../src/terminal/agent/manager.js';
import { AppConfigStore, DEFAULT_AGENT_CONFIG } from '../../src/terminal/config/store.js';
import { TokenStore } from '../../src/terminal/config/token-store.js';
import { registerAgentRoutes } from '../../src/terminal/api/agent-rest.js';
import { generateDeviceId } from '../../src/common/identity.js';
import { startServer } from '../../src/terminal/server.js';

const CLOUD_TOKEN = 'cloud-token-agent-settings';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const task of cleanups.splice(0).reverse()) await task();
  delete process.env.ENDLESST_OFFICIAL_CLOUD_URL;
  delete process.env.ENDLESST_OFFICIAL_CLOUD_TOKEN;
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'endlesst-agent-settings-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeManager(configDir: string): Promise<{ manager: AgentManager; configStore: AppConfigStore }> {
  const configStore = new AppConfigStore(join(configDir, 'svr-config.json'));
  const tokenStore = new TokenStore(configDir);
  await tokenStore.initialize();
  const manager = new AgentManager({
    configStore,
    tokenStore,
    deviceId: generateDeviceId(),
    mainPort: () => 38765,
    configDir,
    version: 'test',
    capabilities: () => ['port.list'],
  });
  cleanups.push(() => manager.stop());
  return { manager, configStore };
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('等待条件超时');
}

async function cloudDevices(cloud: CloudServerHandle): Promise<Array<{ deviceId: string; online: boolean }>> {
  const response = await fetch(`http://127.0.0.1:${cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLOUD_TOKEN}` } });
  return ((await response.json()) as { devices: Array<{ deviceId: string; online: boolean }> }).devices;
}

describe('cloud 注册默认配置', () => {
  it('首次启动可选择不注册，已保存的配置优先', async () => {
    const dir = await tempDir();
    const store = new AppConfigStore(join(dir, 'svr-config.json'));
    const previous = process.env.ENDLESS_TERMINAL_AUTO_REGISTER;
    process.env.ENDLESS_TERMINAL_AUTO_REGISTER = '0';
    try {
      expect(await store.readAgentConfig()).toEqual(DEFAULT_AGENT_CONFIG);
      await store.writeAgentConfig({ enabled: true, mode: 'custom', cloudUrl: 'ws://127.0.0.1:38767' });
      expect((await store.readAgentConfig()).enabled).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.ENDLESS_TERMINAL_AUTO_REGISTER;
      else process.env.ENDLESS_TERMINAL_AUTO_REGISTER = previous;
    }
  });

  it('新安装首次启动默认注册云平台，已有配置不回溯', async () => {
    expect(DEFAULT_AGENT_CONFIG.enabled).toBe(false);
    expect(DEFAULT_AGENT_CONFIG.mode).toBe('official');
    expect(DEFAULT_AGENT_CONFIG.cloudUrl).toBe('');
    expect(DEFAULT_AGENT_CONFIG.registrationToken).toBe('');
    expect(DEFAULT_AGENT_CONFIG.registrationState).toBe('unpaired');

    const dir = await tempDir();
    const store = new AppConfigStore(join(dir, 'svr-config.json'));
    // 尚无 svr-config.json：装完即上线，无需用户先勾选。
    expect(await store.readAgentConfig()).toEqual({ ...DEFAULT_AGENT_CONFIG, enabled: true });

    // 已存在的配置保留用户此前的关闭选择。
    await writeFile(join(dir, 'svr-config.json'), JSON.stringify({ agent: { enabled: false } }));
    expect(await store.readAgentConfig()).toEqual(DEFAULT_AGENT_CONFIG);
  });
});

describe('AgentManager 状态与配置语义', () => {
  it('未启用时不建立连接，restart 后仍保持关闭', async () => {
    const dir = await tempDir();
    const { manager, configStore } = await makeManager(dir);
    await configStore.writeAgentConfig({ enabled: false, cloudUrl: '', registrationToken: '', name: '' });

    await manager.start();
    expect(manager.status().enabled).toBe(false);

    await manager.restart();
    expect(manager.status().enabled).toBe(false);
    expect(manager.status().connected).toBe(false);
  });

  it('启用但缺少设备凭据时自动生成待配对凭据', async () => {
    const dir = await tempDir();
    const { manager, configStore } = await makeManager(dir);
    await configStore.writeAgentConfig({ enabled: true, cloudUrl: 'ws://127.0.0.1:1', registrationToken: '', name: '' });

    await expect(manager.start()).resolves.toBeUndefined();
    const status = manager.status();
    expect(status.enabled).toBe(true);
    expect(status.connected).toBe(false);
    expect(status.pairingStatus).toBe('unpaired');
    expect((await configStore.readAgentConfig()).registrationToken).toMatch(/^[0-9a-f]{64}$/);
  });

  it('configure 拒绝非法 cloud 地址且不落盘', async () => {
    const dir = await tempDir();
    const { manager } = await makeManager(dir);
    await expect(manager.configure({ enabled: true, cloudUrl: 'http://example.com' })).rejects.toThrow(/ws:\/\/ 或 wss:\/\//);
    await expect(readFile(join(dir, 'svr-config.json'), 'utf8')).rejects.toThrow();
  });
});

describe('cloud 注册 REST 管理', () => {
  async function fixture() {
    const cloud = await startCloudServer({
      port: 0,
      configDir: await tempDir(),
      version: 'test',
      configOverrides: { token: CLOUD_TOKEN },
    });
    await cloud.security.setEnrollmentMode('auto');
    cleanups.push(() => cloud.close());
    const configDir = await tempDir();
    const { manager, configStore } = await makeManager(configDir);
    await configStore.writeAgentConfig({ enabled: false, cloudUrl: '', registrationToken: '', name: '' });
    const app = Fastify();
    registerAgentRoutes(app, manager, undefined);
    cleanups.push(() => app.close());
    return { app, cloud, manager, configDir };
  }

  it('本机读取配置与状态，保存后立即按新配置注册到 cloud', async () => {
    const { app, cloud, configDir } = await fixture();

    const initial = await app.inject({ url: '/api/agent/config' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().enabled).toBe(false);
    expect(initial.json().status.connected).toBe(false);

    const saved = await app.inject({
      method: 'POST',
      url: '/api/agent/config',
      payload: { enabled: true, cloudUrl: `ws://127.0.0.1:${cloud.port}`, name: 'ui-device' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().enabled).toBe(true);

    const onDisk = JSON.parse(await readFile(join(configDir, 'svr-config.json'), 'utf8')) as { agent: Record<string, unknown> };
    expect(onDisk.agent.enabled).toBe(true);
    expect(onDisk.agent.cloudUrl).toBe(`ws://127.0.0.1:${cloud.port}`);
    expect(onDisk.agent.registrationToken).toMatch(/^[0-9a-f]{64}$/);
    expect(onDisk.agent.name).toBe('ui-device');

    const deviceId = (await app.inject({ url: '/api/agent/status' })).json().deviceId as string;
    await waitUntil(async () => (await cloudDevices(cloud)).some(device => device.online && device.deviceId === deviceId));

    // 部分更新：只关闭启用，其余字段保留。
    const disabled = await app.inject({ method: 'POST', url: '/api/agent/config', payload: { enabled: false } });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().enabled).toBe(false);
    expect(disabled.json().cloudUrl).toBe(`ws://127.0.0.1:${cloud.port}`);
  }, 20000);

  it('官方模式只使用内置地址注册，响应和配置不暴露 CLI 凭据', async () => {
    const { app, cloud, configDir } = await fixture();
    process.env.ENDLESST_OFFICIAL_CLOUD_URL = `ws://127.0.0.1:${cloud.port}`;
    process.env.ENDLESST_OFFICIAL_CLOUD_TOKEN = CLOUD_TOKEN;

    const saved = await app.inject({ method: 'POST', url: '/api/agent/config', payload: { enabled: true, mode: 'official', name: 'official-device' } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().mode).toBe('official');
    expect(saved.json().status).not.toHaveProperty('cloudUrl');
    expect(saved.body).not.toContain(CLOUD_TOKEN);
    expect(saved.body).not.toContain(`127.0.0.1:${cloud.port}`);
    const onDisk = JSON.parse(await readFile(join(configDir, 'svr-config.json'), 'utf8')) as { agent: Record<string, unknown> };
    expect(onDisk.agent).toMatchObject({ mode: 'official', cloudUrl: '' });
    expect(onDisk.agent).not.toHaveProperty('cloudToken');

    const deviceId = saved.json().status.deviceId as string;
    await waitUntil(async () => (await cloudDevices(cloud)).some(device => device.online && device.deviceId === deviceId));
    const status = (await app.inject({ url: '/api/agent/status' })).json();
    expect(status.connected).toBe(true);
    expect(status).not.toHaveProperty('cloudUrl');
  });

  it('远程、跨站、非 JSON 与非法地址被拒绝', async () => {
    const { app } = await fixture();
    const remote = { remoteAddress: '192.0.2.1' };

    expect((await app.inject({ url: '/api/agent/config', ...remote })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/agent/config', payload: { enabled: false }, ...remote })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/agent/config', payload: {}, headers: { 'sec-fetch-site': 'cross-site' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/agent/config', headers: { 'content-type': 'text/plain' }, payload: '{}' })).statusCode).toBe(415);

    const invalid = await app.inject({ method: 'POST', url: '/api/agent/config', payload: { enabled: true, cloudUrl: 'http://example.com' } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toContain('ws://');
  });
});

describe('服务端启动参数', () => {
  it('显式 Cloud 地址自动选择自定义模式', async () => {
    const cloud = await startCloudServer({ port: 0, configDir: await tempDir(), version: 'test', configOverrides: { token: CLOUD_TOKEN } });
    await cloud.security.setEnrollmentMode('auto');
    cleanups.push(() => cloud.close());
    const configDir = await tempDir();
    const server = await startServer({
      port: 0,
      configDir,
      capturesDir: join(configDir, 'captures'),
      agent: { enabled: false, cloudUrl: `ws://127.0.0.1:${cloud.port}` },
    });
    cleanups.push(() => server.close());
    expect((await new AppConfigStore(join(configDir, 'svr-config.json')).readAgentConfig()).mode).toBe('custom');
    await server.agent.configure({ enabled: true });
    await waitUntil(async () => (await cloudDevices(cloud)).some(device => device.online && device.deviceId === server.deviceId));
  });

  it('官方云平台默认启用免费连接并自动上线，不需要账号或审批', async () => {
    const cloud = await startCloudServer({ port: 0, configDir: await tempDir(), version: 'test', configOverrides: { token: CLOUD_TOKEN } });
    await cloud.security.setEnrollmentMode('auto');
    cleanups.push(() => cloud.close());
    process.env.ENDLESST_OFFICIAL_CLOUD_URL = `ws://127.0.0.1:${cloud.port}`;
    const configDir = await tempDir();
    const server = await startServer({
      port: 0,
      configDir,
      capturesDir: join(configDir, 'captures'),
      agent: { enabled: true, mode: 'official' },
    });
    cleanups.push(() => server.close());

    await waitUntil(async () => (await cloudDevices(cloud)).some(device => device.online && device.deviceId === server.deviceId));
    expect(server.agent.status().connected).toBe(true);
    expect((await new AppConfigStore(join(configDir, 'svr-config.json')).readAgentConfig()).guestEnabled).toBe(true);
  });
});
