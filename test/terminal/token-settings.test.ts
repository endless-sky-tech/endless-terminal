import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenStore } from '../../src/terminal/config/token-store.js';
import { registerTokenRoutes } from '../../src/terminal/api/token.js';
import { createAuthHook } from '../../src/terminal/api/auth.js';
import { authorizeDeviceConnection } from '../../src/terminal/api/device-rpc.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function tempDir(prefix = 'endlesst-cli-auth-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture() {
  const dir = await tempDir();
  const store = new TokenStore(dir);
  await store.initialize({ token: 'initial' });
  const app = Fastify();
  app.addHook('onRequest', createAuthHook(store.current));
  let rotations = 0;
  registerTokenRoutes(app, store, () => { rotations++; });
  app.get('/protected', async () => ({ ok: true }));
  cleanups.push(() => app.close());
  return { app, store, dir, rotations: () => rotations };
}

describe('TokenStore 鉴权状态', () => {
  it('首次启动生成 64 位 hex 秘钥并持久化，重启不更换', async () => {
    const dir = await tempDir();
    const store = new TokenStore(dir);
    await store.initialize();
    const token = store.current();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(store.generatedToken).toBe(token);
    expect(store.authRequired()).toBe(true);
    expect(store.mode()).toBe('token');
    if (process.platform !== 'win32') expect((await stat(join(dir, 'svr-auth.json'))).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(join(dir, 'svr-auth.json'), 'utf8'))).toEqual({ version: 2, mode: 'token', token });

    const restarted = new TokenStore(dir);
    await restarted.initialize();
    expect(restarted.current()).toBe(token);
    // 秘钥只在首次生成时返回，重启不重复展示。
    expect(restarted.generatedToken).toBeUndefined();
  });

  it('--no-auth 持久化免密模式，重启后仍免密且不生成秘钥', async () => {
    const dir = await tempDir();
    const store = new TokenStore(dir);
    await store.initialize({ noAuth: true });
    expect(store.current()).toBeUndefined();
    expect(store.authRequired()).toBe(false);
    expect(store.mode()).toBe('none');
    expect(JSON.parse(await readFile(join(dir, 'svr-auth.json'), 'utf8'))).toEqual({ version: 2, mode: 'none' });

    const restarted = new TokenStore(dir);
    await restarted.initialize();
    expect(restarted.authRequired()).toBe(false);
    expect(restarted.generatedToken).toBeUndefined();

    // 本机管理界面生成秘钥后立即转为鉴权模式，并覆盖免密状态。
    const token = await store.rotate();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(store.authRequired()).toBe(true);
    const rotated = new TokenStore(dir);
    await rotated.initialize();
    expect(rotated.current()).toBe(token);
  });

  it('--token 与 --no-auth 冲突或秘钥非法时拒绝启动', async () => {
    const dir = await tempDir();
    const store = new TokenStore(dir);
    await expect(store.initialize({ token: 'x', noAuth: true })).rejects.toThrow(/不能同时使用/);
    await expect(store.initialize({ token: 'with space' })).rejects.toThrow(/无效/);
    await expect(store.initialize({ token: '' })).rejects.toThrow(/无效/);
    expect(store.authRequired()).toBe(false);
  });

  it('读取旧版 { version: 1, token } 文件，无效配置不静默降级为无鉴权', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'svr-auth.json'), JSON.stringify({ version: 1, token: 'a'.repeat(64) }));
    const store = new TokenStore(dir);
    await store.initialize();
    expect(store.current()).toBe('a'.repeat(64));
    expect(store.authRequired()).toBe(true);
    expect(store.generatedToken).toBeUndefined();

    const broken = await tempDir();
    await writeFile(join(broken, 'svr-auth.json'), '{}');
    await expect(new TokenStore(broken).initialize()).rejects.toThrow(/鉴权配置无效/);
    await writeFile(join(broken, 'svr-auth.json'), JSON.stringify({ version: 2, mode: 'token' }));
    await expect(new TokenStore(broken).initialize()).rejects.toThrow(/鉴权配置无效/);
  });

  it('显式传入 --token 时启用并持久化该秘钥', async () => {
    const dir = await tempDir();
    const store = new TokenStore(dir);
    await store.initialize({ token: 'mysecret123' });
    expect(store.current()).toBe('mysecret123');
    expect(store.generatedToken).toBeUndefined();
    if (process.platform !== 'win32') expect((await stat(join(dir, 'svr-auth.json'))).mode & 0o777).toBe(0o600);
  });

  it('写入采用临时文件原子替换，不遗留临时文件', async () => {
    const dir = await tempDir();
    const store = new TokenStore(dir);
    await store.initialize();
    await store.rotate();
    expect(await readdir(dir)).toEqual(['svr-auth.json']);
  });

  it('持久化失败不更换当前秘钥', async () => {
    const dir = await tempDir();
    const store = new TokenStore(dir);
    await store.initialize();
    const token = store.current();
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, 'not-a-directory');
    await expect(store.rotate()).rejects.toThrow();
    expect(store.current()).toBe(token);
    expect(store.authRequired()).toBe(true);
  });
});

describe('服务端 token 管理', () => {
  it('只返回状态，生成随机值并即时轮换 HTTP、视频与 WS 鉴权，重启加载已保存值', async () => {
    const { app, store, dir, rotations } = await fixture();
    expect((await app.inject('/api/auth/status')).json()).toEqual({ enabled: true, mode: 'token', token: 'initial' });
    const generated = await app.inject({ method: 'POST', url: '/api/auth/token', payload: {} });
    expect(generated.statusCode).toBe(200);
    expect(generated.headers['cache-control']).toBe('no-store');
    const token = generated.json().token;
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(rotations()).toBe(1);
    for (const credential of ['initial', token]) {
      const headers = { authorization: `Bearer ${credential}` };
      expect((await app.inject({ url: '/protected', remoteAddress: '192.0.2.1', headers })).statusCode).toBe(credential === token ? 200 : 401);
      // 远程 /ws 只接受 Bearer 头；URL 查询参数里的 token 一律无效。
      const request = { socket: { remoteAddress: '192.0.2.1' }, headers, url: '/ws' } as any;
      expect(authorizeDeviceConnection(request, store.current)).toBe(credential === token);
      expect(authorizeDeviceConnection({ ...request, headers: {}, url: `/ws?token=${credential}` } as any, store.current)).toBe(false);
      expect(authorizeDeviceConnection({ ...request, socket: { remoteAddress: '127.0.0.1' }, headers: {} } as any, store.current)).toBe(true);
    }
    expect((await app.inject('/protected')).statusCode).toBe(200);
    const reloaded = new TokenStore(dir);
    await reloaded.load();
    expect(reloaded.current()).toBe(token);
    if (process.platform !== 'win32') expect((await stat(join(dir, 'svr-auth.json'))).mode & 0o777).toBe(0o600);
    expect(await store.rotate()).not.toBe(token);
  });

  it('拒绝远程、跨站、伪造 Host 和表单生成请求', async () => {
    const { app, rotations } = await fixture();
    for (const request of [
      { remoteAddress: '192.0.2.1', headers: { authorization: 'Bearer initial' } },
      { headers: { origin: 'https://attacker.invalid' } },
      { headers: { 'sec-fetch-site': 'cross-site' } },
      { headers: { host: 'attacker.invalid' } },
    ]) expect((await app.inject({ method: 'POST', url: '/api/auth/token', payload: {}, ...request })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/auth/token', headers: { 'content-type': 'text/plain' }, payload: '{}' })).statusCode).toBe(415);
    expect(rotations()).toBe(0);
  });
});
