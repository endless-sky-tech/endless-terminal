import { readFile } from 'node:fs/promises';
import { CLOUD_PROTOCOL_VERSION } from '../../src/common/cloud/protocol.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';

const CLI_TOKEN = 'cli-cloud-token';
const dirs: string[] = [];
const clouds: CloudServerHandle[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const cloud of clouds.splice(0)) await cloud.close().catch(() => {});
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function start(configDir: string): Promise<CloudServerHandle> {
  const cloud = await startCloudServer({ port: 0, host: '127.0.0.1', configDir, version: 'test', configOverrides: { token: CLI_TOKEN } });
  clouds.push(cloud);
  return cloud;
}

async function login(cloud: CloudServerHandle): Promise<string> {
  const origin = `http://127.0.0.1:${cloud.port}`;
  const password = (await readFile(cloud.security.initialPasswordPath, 'utf8')).trim();
  const first = await fetch(`${origin}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ username: 'admin', password }) });
  expect(first.status).toBe(200);
  const cookie = first.headers.get('set-cookie')!.split(';')[0];
  const csrf = (await (await fetch(`${origin}/api/admin/session`, { headers: { cookie } })).json() as { csrfToken: string }).csrfToken;
  const changed = await fetch(`${origin}/api/admin/password`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', origin }, body: JSON.stringify({ currentPassword: password, newPassword: 'new-secret-password-123' }) });
  expect(changed.status).toBe(200);
  return changed.headers.get('set-cookie')!.split(';')[0];
}

async function waitType(socket: WebSocket, type: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { socket.off('message', handler); reject(new Error(`等待 ${type} 超时`)); }, 2000);
    const handler = (data: unknown): void => {
      if ((JSON.parse(String(data)) as { type: string }).type !== type) return;
      clearTimeout(timer); socket.off('message', handler); resolve();
    };
    socket.on('message', handler);
  });
}

/** 签发凭据并通过 WS 注册一台在线设备，返回其连接。 */
async function registerOnline(cloud: CloudServerHandle, deviceId: string, name: string, close = false): Promise<WebSocket> {
  const token = randomBytes(32).toString('hex');
  await cloud.security.bindCredentialHash(deviceId, createHash('sha256').update(token).digest('hex'), true);
  const socket = new WebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  socket.send(JSON.stringify({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'agent', deviceId, token }));
  await waitType(socket, 'helloAck');
  socket.send(JSON.stringify({ type: 'register', deviceId, name, version: '3.0.2', capabilities: [], p2p: false }));
  await waitType(socket, 'registerAck');
  if (close) socket.close();
  return socket;
}

describe('Cloud SQLite 存储与分页', () => {
  it('旧 registry.json/security.json 一次性迁移进 cloud.db 并改名 .imported', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cloud-store-migrate-'));
    dirs.push(dir);
    await mkdir(dir, { recursive: true });
    const credentialHash = createHash('sha256').update('c'.repeat(64)).digest('hex');
    await writeFile(join(dir, 'registry.json'), JSON.stringify({
      version: 1,
      devices: [
        { deviceId: 'dev-1111111111111111', name: '迁移设备甲', version: '3.0.1', firstSeen: '2026-09-01T00:00:00.000Z', lastSeen: '2026-09-02T00:00:00.000Z', lastHeartbeat: '2026-09-02T00:00:00.000Z' },
        { deviceId: 'dev-2222222222222222', name: '迁移设备乙', firstSeen: '2026-09-01T01:00:00.000Z', lastSeen: '2026-09-01T02:00:00.000Z' },
      ],
    }));
    const salt = 'ab'.repeat(16);
    await writeFile(join(dir, 'security.json'), JSON.stringify({
      version: 1,
      enrollmentMode: 'auto',
      credentials: { 'dev-3333333333333333': credentialHash },
      bans: { 'dev-2222222222222222': { deviceId: 'dev-2222222222222222', reason: '迁移封禁', expiresAt: null, createdAt: '2026-09-01T02:00:00.000Z' } },
      admin: { salt, hash: scryptSync('admin123', Buffer.from(salt, 'hex'), 64).toString('hex'), mustChangePassword: true },
    }));
    const cloud = await start(dir);
    expect(cloud.registry.get('dev-1111111111111111')).toMatchObject({ name: '迁移设备甲', version: '3.0.1', lastHeartbeat: '2026-09-02T00:00:00.000Z' });
    expect(cloud.security.enrollmentMode).toBe('auto');
    expect(cloud.security.verifyDevice('dev-3333333333333333', 'c'.repeat(64))).toBe(true);
    expect(cloud.security.activeBan('dev-2222222222222222')?.reason).toBe('迁移封禁');
    const first = await fetch(`http://127.0.0.1:${cloud.port}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${cloud.port}` }, body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
    expect((await first.json() as { mustChangePassword: boolean }).mustChangePassword).toBe(true);
    expect(existsSync(join(dir, 'registry.json.imported'))).toBe(true);
    expect(existsSync(join(dir, 'security.json.imported'))).toBe(true);
    expect(existsSync(join(dir, 'registry.json'))).toBe(false);
    await cloud.close();
    const reopened = await start(dir);
    expect(reopened.store.countDevices()).toBe(2);
    expect(reopened.security.activeBan('dev-2222222222222222')?.reason).toBe('迁移封禁');
  });

  it('管理端设备分页：total、status/q 筛选与参数校验', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cloud-store-page-'));
    dirs.push(dir);
    const cloud = await start(dir);
    const cookie = await login(cloud);
    await registerOnline(cloud, 'dev-aaaaaaaaaaaaaaaa', '在线设备甲');
    await registerOnline(cloud, 'dev-bbbbbbbbbbbbbbbb', '在线设备乙');
    await cloud.security.ban('dev-bbbbbbbbbbbbbbbb', '测试封禁', null);
    await registerOnline(cloud, 'dev-cccccccccccccccc', '离线设备丙', true);
    await new Promise(resolve => setTimeout(resolve, 50));
    const fetchPage = async (query: string): Promise<{ status: number; body: { total: number; devices: { deviceId: string; online: boolean }[] } }> => {
      const response = await fetch(`http://127.0.0.1:${cloud.port}/api/admin/devices${query}`, { headers: { cookie } });
      return { status: response.status, body: await response.json() as { total: number; devices: { deviceId: string; online: boolean }[] } };
    };
    const all = await fetchPage('?limit=2');
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(3);
    expect(all.body.devices).toHaveLength(2);
    const online = await fetchPage('?status=online');
    expect(online.body.total).toBe(1);
    expect(online.body.devices[0].deviceId).toBe('dev-aaaaaaaaaaaaaaaa');
    const banned = await fetchPage('?status=banned');
    expect(banned.body.total).toBe(1);
    expect(banned.body.devices[0].deviceId).toBe('dev-bbbbbbbbbbbbbbbb');
    const offline = await fetchPage('?status=offline');
    expect(offline.body.total).toBe(1);
    expect(offline.body.devices[0].deviceId).toBe('dev-cccccccccccccccc');
    const searched = await fetchPage('?q=%E7%94%B2');
    expect(searched.body.total).toBe(1);
    expect(searched.body.devices[0].deviceId).toBe('dev-aaaaaaaaaaaaaaaa');
    expect((await fetchPage('?limit=999')).status).toBe(400);
    expect((await fetchPage('?offset=-1')).status).toBe(400);
    const overview = await (await fetch(`http://127.0.0.1:${cloud.port}/api/admin/overview`, { headers: { cookie } })).json() as { historicalDevices: number; onlineDevices: number; bannedDevices: number; offlineDevices: number };
    expect(overview).toMatchObject({ historicalDevices: 3, onlineDevices: 1, bannedDevices: 1, offlineDevices: 1 });
    expect('devices' in overview).toBe(false);
  });

  it('CLI /api/devices 分页返回 total 并尊重 limit/offset', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cloud-store-cli-'));
    dirs.push(dir);
    const cloud = await start(dir);
    await registerOnline(cloud, 'dev-aaaaaaaaaaaaaaaa', '设备甲');
    await registerOnline(cloud, 'dev-bbbbbbbbbbbbbbbb', '设备乙', true);
    await registerOnline(cloud, 'dev-cccccccccccccccc', '设备丙', true);
    await new Promise(resolve => setTimeout(resolve, 50));
    const list = async (query: string): Promise<{ total: number; devices: unknown[] }> => await (await fetch(`http://127.0.0.1:${cloud.port}/api/devices${query}`, { headers: { authorization: `Bearer ${CLI_TOKEN}` } })).json();
    expect(await list('')).toMatchObject({ total: 3 });
    expect((await list('')).devices).toHaveLength(3);
    const paged = await list('?limit=2&offset=1');
    expect(paged.total).toBe(3);
    expect(paged.devices).toHaveLength(2);
  });
});
