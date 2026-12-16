import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { DEVICE_PROTOCOL } from '../../src/common/device/protocol.js';
import { connectableHost, readRuntimeEndpoint, removeRuntimeEndpoint, runtimeEndpointPath, writeRuntimeEndpoint } from '../../src/common/runtime.js';
import { startServer, type RunningServer } from '../../src/terminal/server.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'endlesst-runtime-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const endpoint = {
  version: 1 as const,
  port: 54321,
  host: '127.0.0.1',
  pid: 4242,
  deviceId: 'dev-0000000000000042',
  startedAt: '2026-09-22T00:00:00.000Z',
};

describe('运行时端点文件', () => {
  it('原子写入并可读取，仅在 pid 匹配时删除', async () => {
    const dir = await tempDir();
    await writeRuntimeEndpoint(endpoint, dir);
    expect(await readRuntimeEndpoint(dir)).toEqual(endpoint);
    if (process.platform !== 'win32') expect((await stat(runtimeEndpointPath(dir))).mode & 0o777).toBe(0o600);

    await removeRuntimeEndpoint(9999, dir);
    expect(await readRuntimeEndpoint(dir)).toEqual(endpoint);
    await removeRuntimeEndpoint(4242, dir);
    expect(await readRuntimeEndpoint(dir)).toBeUndefined();
  });

  it('文件缺失或格式非法时返回 undefined', async () => {
    const dir = await tempDir();
    expect(await readRuntimeEndpoint(dir)).toBeUndefined();
    await writeFile(runtimeEndpointPath(dir), '{"version":1,"port":0}', 'utf8');
    expect(await readRuntimeEndpoint(dir)).toBeUndefined();
  });
});

describe('端口随机化与端点文件联动', () => {
  it('本机 UI 的 WebSocket 保持连接时仍能关闭服务并清理端点', async () => {
    const dir = await tempDir();
    const server = await startServer({ port: 0, configDir: dir, capturesDir: join(dir, 'captures'), agent: { enabled: false } });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, DEVICE_PROTOCOL);
    try {
      await once(socket, 'open');
      const disconnected = once(socket, 'close');
      await server.close();
      await disconnected;
      expect(await readRuntimeEndpoint(dir)).toBeUndefined();
      expect(socket.readyState).toBe(WebSocket.CLOSED);
    } finally {
      socket.terminate();
      await server.close();
    }
  });

  it('默认启动只绑回环并写入真实端口，关闭后清理端点文件', async () => {
    const dir = await tempDir();
    const server: RunningServer = await startServer({
      configDir: dir,
      capturesDir: join(dir, 'captures'),
      agent: { enabled: false },
    });
    try {
      expect(server.port).toBeGreaterThan(0);
      const written = await readRuntimeEndpoint(dir);
      expect(written).toMatchObject({ version: 1, port: server.port, host: '127.0.0.1', pid: process.pid, deviceId: server.deviceId });
    } finally {
      await server.close();
    }
    expect(await readRuntimeEndpoint(dir)).toBeUndefined();
  });
});

describe('connectableHost', () => {
  it('通配绑定地址改写为回环，其余原样返回', () => {
    expect(connectableHost('0.0.0.0')).toBe('127.0.0.1');
    expect(connectableHost('::')).toBe('127.0.0.1');
    expect(connectableHost('')).toBe('127.0.0.1');
    expect(connectableHost('192.168.1.5')).toBe('192.168.1.5');
  });
});
