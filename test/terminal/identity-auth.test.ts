import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityStore } from '../../src/terminal/config/identity-store.js';
import { AppConfigStore } from '../../src/terminal/config/store.js';
import { TokenStore } from '../../src/terminal/config/token-store.js';
import { startServer, type RunningServer } from '../../src/terminal/server.js';
import { authorizeDeviceConnection } from '../../src/terminal/api/device-rpc.js';
import { isValidDeviceId } from '../../src/common/identity.js';
import { DeviceClient } from '../../src/cli/client.js';
import { readServers, resolveClient, deviceCommand, writeServers } from '../../src/cli/servers.js';
import { startCloudDeviceFixture } from '../helpers/cloud-device-fixture.js';
import { startRpcFixture } from '../helpers/rpc-fixture.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'endlesst-identity-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function wsRequest(remoteAddress: string, headers: Record<string, string> = {}): IncomingMessage {
  return { socket: { remoteAddress }, headers, url: '/ws' } as unknown as IncomingMessage;
}

describe('IdentityStore', () => {
  it('首次生成并持久化 deviceId，重启保持不变', async () => {
    const dir = await tempDir();
    const store = new IdentityStore(dir);
    const deviceId = await store.ensure();
    expect(isValidDeviceId(deviceId)).toBe(true);
    expect(store.generated()).toBe(true);
    if (process.platform !== 'win32') expect((await stat(join(dir, 'svr-identity.json'))).mode & 0o777).toBe(0o600);

    const restarted = new IdentityStore(dir);
    expect(await restarted.ensure()).toBe(deviceId);
    expect(restarted.generated()).toBe(false);
  });

  it('迁移旧版 config.json 的 agent.deviceId 并归一化移除该字段', async () => {
    const dir = await tempDir();
    const configStore = new AppConfigStore(join(dir, 'svr-config.json'));
    await writeFile(join(dir, 'svr-config.json'), JSON.stringify({
      agent: { enabled: false, cloudUrl: '', cloudToken: '', deviceId: 'dev-0123456789abcdef', name: '' },
    }, null, 2));
    const legacy = await configStore.readLegacyDeviceId();
    expect(legacy).toBe('dev-0123456789abcdef');
    const store = new IdentityStore(dir);
    expect(await store.ensure(legacy)).toBe(legacy);
    // 迁移不算新建身份，不会在两个入口给出不同 ID。
    expect(store.generated()).toBe(false);
    await configStore.dropLegacyDeviceId();
    expect(JSON.parse(await readFile(join(dir, 'svr-config.json'), 'utf8'))).not.toHaveProperty('agent.deviceId');
    expect((await configStore.readLegacyDeviceId())).toBeUndefined();
  });

  it('身份文件损坏时直接报错，不静默更换设备 ID', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'svr-identity.json'), JSON.stringify({ version: 1, deviceId: 'dev-nope' }));
    await expect(new IdentityStore(dir).ensure()).rejects.toThrow(/身份文件无效/);
  });
});

describe('远程秘钥鉴权', () => {
  it('默认生成秘钥并要求远程携带，回环免秘钥，轮换后旧秘钥失效', async () => {
    const dir = await tempDir();
    const store = new TokenStore(dir);
    await store.initialize();
    const token = store.current()!;
    expect(store.authRequired()).toBe(true);
    expect(authorizeDeviceConnection(wsRequest('192.0.2.1'), store.current)).toBe(false);
    expect(authorizeDeviceConnection(wsRequest('192.0.2.1', { authorization: 'Bearer wrong' }), store.current)).toBe(false);
    expect(authorizeDeviceConnection(wsRequest('192.0.2.1', { authorization: `Bearer ${token}` }), store.current)).toBe(true);
    expect(authorizeDeviceConnection(wsRequest('127.0.0.1'), store.current)).toBe(true);
    // 隧道网关源地址（127.0.0.2）刻意不视为本机。
    expect(authorizeDeviceConnection(wsRequest('127.0.0.2'), store.current)).toBe(false);

    const rotated = await store.rotate();
    expect(authorizeDeviceConnection(wsRequest('192.0.2.1', { authorization: `Bearer ${token}` }), store.current)).toBe(false);
    expect(authorizeDeviceConnection(wsRequest('192.0.2.1', { authorization: `Bearer ${rotated}` }), store.current)).toBe(true);
  });

  it('--no-auth 的免密服务端允许远程直接连接', async () => {
    const dir = await tempDir();
    const store = new TokenStore(dir);
    await store.initialize({ noAuth: true });
    expect(store.current()).toBeUndefined();
    expect(authorizeDeviceConnection(wsRequest('192.0.2.1'), store.current)).toBe(true);
    expect(authorizeDeviceConnection(wsRequest('192.0.2.1', { authorization: 'Bearer anything' }), store.current)).toBe(true);
  });
});

describe('服务端身份与配对', () => {
  async function startPairingServer(configDir: string, options: Record<string, unknown> = {}): Promise<RunningServer> {
    const server = await startServer({
      port: 0,
      host: '127.0.0.1',
      configDir,
      capturesDir: await tempDir(),
      // 测试不注册云端 cloud：显式关闭 agent。
      agent: { enabled: false },
      ...options,
    });
    cleanups.push(() => server.close());
    return server;
  }

  it('默认生成秘钥并持久化身份，capabilities 一致且不泄露秘钥', async () => {
    const dir = await tempDir();
    const server = await startPairingServer(dir);
    expect(server.authRequired).toBe(true);
    expect(server.generatedToken).toMatch(/^[a-f0-9]{64}$/);
    expect(isValidDeviceId(server.deviceId)).toBe(true);

    const probe = new DeviceClient(`http://127.0.0.1:${server.port}`);
    const capabilities = await probe.capabilities();
    await probe.dispose();
    expect(capabilities.deviceId).toBe(server.deviceId);
    expect(capabilities.authRequired).toBe(true);
    expect(JSON.stringify(capabilities)).not.toContain(server.generatedToken);

    // 重启：deviceId 与秘钥保持不变，且不再重复展示秘钥。
    const restarted = await startPairingServer(dir);
    expect(restarted.deviceId).toBe(server.deviceId);
    expect(restarted.generatedToken).toBeUndefined();
    expect(restarted.authRequired).toBe(true);
    expect(JSON.parse(await readFile(join(dir, 'svr-auth.json'), 'utf8'))).toEqual({ version: 2, mode: 'token', token: server.generatedToken });
  });

  it('免密模式启动时不生成秘钥', async () => {
    const dir = await tempDir();
    const server = await startPairingServer(dir, { noAuth: true });
    expect(server.authRequired).toBe(false);
    expect(server.generatedToken).toBeUndefined();
    expect(JSON.parse(await readFile(join(dir, 'svr-auth.json'), 'utf8'))).toEqual({ version: 2, mode: 'none' });
  });

  it('--token 与 --no-auth 互斥', async () => {
    const dir = await tempDir();
    await expect(startServer({ port: 0, host: '127.0.0.1', configDir: dir, token: 'x', noAuth: true, capturesDir: await tempDir() }))
      .rejects.toThrow(/不能同时使用/);
  });

  it('本机管理界面轮换秘钥后 /ws 继续接受新连接，新秘钥立即生效', async () => {
    const dir = await tempDir();
    const server = await startPairingServer(dir);
    const first = server.generatedToken!;
    const rotated = await (await fetch(`http://127.0.0.1:${server.port}/api/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })).json() as { token: string };
    expect(rotated.token).toMatch(/^[a-f0-9]{64}$/);
    expect(rotated.token).not.toBe(first);
    // 轮换只应断开远程客户端，不能关掉整个 WebSocketServer。
    const probe = new DeviceClient(`http://127.0.0.1:${server.port}`);
    const capabilities = await probe.capabilities();
    await probe.dispose();
    expect(capabilities.deviceId).toBe(server.deviceId);
    expect(JSON.parse(await readFile(join(dir, 'svr-auth.json'), 'utf8')).token).toBe(rotated.token);
    expect(authorizeDeviceConnection(wsRequest('127.0.0.2', { authorization: `Bearer ${first}` }), rotated.token)).toBe(false);
    expect(authorizeDeviceConnection(wsRequest('127.0.0.2', { authorization: `Bearer ${rotated.token}` }), rotated.token)).toBe(true);
  });
});

describe('CLI 配对', () => {
  const DEVICE_ID = 'dev-1111111111111111';

  async function cliFixture(options: Record<string, unknown> = {}) {
    const dir = await tempDir();
    const previousConfig = process.env.ENDLESS_TERMINAL_CLIENT_CONFIG;
    const previousUrl = process.env.ENDLESS_TERMINAL_URL;
    const previousEnv = process.env.ENDLESST_PAIR_AUTH;
    const previousToken = process.env.ENDLESS_TERMINAL_TOKEN;
    process.env.ENDLESS_TERMINAL_CLIENT_CONFIG = join(dir, 'cli-servers.json');
    process.env.ENDLESST_PAIR_AUTH = 'pairing-secret';
    delete process.env.ENDLESS_TERMINAL_URL;
    delete process.env.ENDLESS_TERMINAL_TOKEN;
    cleanups.push(async () => {
      for (const [key, value] of Object.entries({
        ENDLESS_TERMINAL_CLIENT_CONFIG: previousConfig,
        ENDLESS_TERMINAL_URL: previousUrl,
        ENDLESST_PAIR_AUTH: previousEnv,
        ENDLESS_TERMINAL_TOKEN: previousToken,
      })) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    const fixture = await startRpcFixture({ deviceId: DEVICE_ID, authRequired: true, ...options });
    cleanups.push(() => fixture.close());
    const bridge=await startCloudDeviceFixture(dir,fixture.url,DEVICE_ID);
    cleanups.push(()=>bridge.close());
    await writeServers({...bridge.config,servers:[{...bridge.config.servers[0],transport:'relay',...(options.token ? {token:String(options.token)} : {})}]} as Parameters<typeof writeServers>[0]);
    return { fixture, configPath: process.env.ENDLESS_TERMINAL_CLIENT_CONFIG };
  }

  it('保存 Cloud 配对的 deviceId，后续身份不符时拒绝且配置输出不泄露秘钥', async () => {
    const {fixture,configPath}=await cliFixture({token:'pairing-secret'});
    expect(JSON.parse(await readFile(configPath,'utf8')).servers[0]).toMatchObject({name:'bench',deviceId:DEVICE_ID,cloud:'fixture'});
    expect(JSON.stringify(await deviceCommand('device list',{}))).not.toContain('pairing-secret');
    fixture.setDeviceId('dev-3333333333333333');
    await expect(resolveClient({device:DEVICE_ID})).rejects.toMatchObject({code:'DEVICE_MISMATCH'});
    expect((await readServers()).servers[0].deviceId).toBe(DEVICE_ID);
  });
  it('需要设备秘钥时拒绝缺失凭据，显式免密设备可通过 Cloud 连接', async () => {
    await cliFixture({token:'pairing-secret'});
    const config=await readServers();delete config.servers[0].token;await writeServers(config);
    await expect(resolveClient({device:DEVICE_ID})).rejects.toMatchObject({code:'AUTH_FAILED'});
    await cliFixture({authRequired:false});
    const open=await resolveClient({device:DEVICE_ID});
    try {expect((await open.capabilities()).authRequired).toBe(false);}finally{await open.dispose();}
  });
});
