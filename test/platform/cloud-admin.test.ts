import { readFile } from 'node:fs/promises';
import { CLOUD_PROTOCOL_VERSION } from '../../src/common/cloud/protocol.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { DatabaseSync } from 'node:sqlite';
import { startCloudServer, type CloudServerHandle } from '../../src/cloud/server.js';
import { DEFAULT_CLOUD_LIMITS, type CloudLimits } from '../../src/cloud/config.js';

const DEVICE_ID = 'dev-1234567890abcdef';
const OTHER_ID = 'dev-abcdef0123456789';
const CLI_TOKEN = 'cli-cloud-token';
const sockets: WebSocket[] = [];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const task of cleanup.splice(0).reverse()) await task();
});

async function cloudFixture(limits: Partial<CloudLimits> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-admin-'));
  let cloud = await startCloudServer({ port: 0, host: '127.0.0.1', configDir: dir, version: 'test', configOverrides: { token: CLI_TOKEN, limits: { ...DEFAULT_CLOUD_LIMITS, ...limits } } });
  cleanup.push(async () => { await cloud.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, get cloud() { return cloud; }, restart: async () => { await cloud.close(); cloud = await startCloudServer({ port: 0, host: '127.0.0.1', configDir: dir, version: 'test' }); } };
}

async function connect(cloud: CloudServerHandle): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${cloud.port}/cloud`);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  return socket;
}

function waitMessage(socket: WebSocket, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off('message', handler); reject(new Error(`等待 ${type} 超时`)); }, 2000);
    const handler = (data: unknown) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message.type !== type) return;
      clearTimeout(timer); socket.off('message', handler); resolve(message);
    };
    socket.on('message', handler);
  });
}

async function send(socket: WebSocket, message: unknown, result: string): Promise<Record<string, unknown>> {
  const pending = waitMessage(socket, result);
  socket.send(JSON.stringify(message));
  return pending;
}

async function agent(cloud: CloudServerHandle, deviceId: string, token: string): Promise<WebSocket> {
  const socket = await connect(cloud);
  expect((await send(socket, { type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'agent', deviceId, token }, 'helloAck')).ok).toBe(true);
  expect((await send(socket, { type: 'register', deviceId, name: '现场设备', version: '3.0.2', capabilities: [], p2p: true }, 'registerAck')).ok).toBe(true);
  return socket;
}

function adminRequest(cloud: CloudServerHandle, path: string, options: { method?: string; body?: unknown; cookie?: string; csrf?: string; originHeader?: string } = {}) {
  const origin = `http://127.0.0.1:${cloud.port}`;
  return fetch(`${origin}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.method && options.method !== 'GET' ? { origin: options.originHeader ?? origin, 'content-type': 'application/json' } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.csrf ? { 'x-csrf-token': options.csrf } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function login(cloud: CloudServerHandle): Promise<{ cookie: string; csrf: string }> {
  const password = (await readFile(cloud.security.initialPasswordPath, 'utf8')).trim();
  const first = await adminRequest(cloud, '/api/admin/login', { method: 'POST', body: { username: 'admin', password } });
  expect(first.status).toBe(200);
  expect((await first.json() as { mustChangePassword: boolean }).mustChangePassword).toBe(true);
  const cookie = first.headers.get('set-cookie')!.split(';')[0];
  const session = await adminRequest(cloud, '/api/admin/session', { cookie });
  const csrf = (await session.json() as { csrfToken: string }).csrfToken;
  const changed = await adminRequest(cloud, '/api/admin/password', { method: 'POST', cookie, csrf, body: { currentPassword: password, newPassword: 'new-secret-password-123' } });
  expect(changed.status).toBe(200);
  return { cookie: changed.headers.get('set-cookie')!.split(';')[0], csrf: (await changed.json() as { csrfToken: string }).csrfToken };
}

describe('Cloud 管理鉴权与设备封禁', () => {
  it('初始密码按部署生成，重启保留，首次改密后清除', async () => {
    const first = await cloudFixture();
    const second = await cloudFixture();
    const path = first.cloud.security.initialPasswordPath;
    const password = (await readFile(path, 'utf8')).trim();
    expect(password).toHaveLength(32);
    expect(second.cloud.security.verifyAdmin('admin', password)).toBe(false);
    await first.restart();
    expect(first.cloud.security.verifyAdmin('admin', password)).toBe(true);
    await login(first.cloud);
    expect(first.cloud.security.verifyAdmin('admin', password)).toBe(false);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('管理页独立鉴权、首登改密、Cookie 与来源校验', async () => {
    const { cloud } = await cloudFixture();
    expect((await adminRequest(cloud, '/admin')).status).toBe(200);
    expect((await adminRequest(cloud, '/api/admin/overview')).status).toBe(401);
    const bad = await adminRequest(cloud, '/api/admin/login', { method: 'POST', body: { username: 'admin', password: CLI_TOKEN } });
    expect(bad.status).toBe(401);
    const { cookie, csrf } = await login(cloud);
    expect((await adminRequest(cloud, '/api/admin/overview', { cookie })).status).toBe(200);
    expect((await adminRequest(cloud, '/api/admin/enrollment-mode', { method: 'PUT', cookie, body: { mode: 'auto' } })).status).toBe(403);
    expect((await adminRequest(cloud, '/api/admin/enrollment-mode', { method: 'PUT', cookie, csrf, originHeader: 'http://evil.example', body: { mode: 'auto' } })).status).toBe(403);
    expect((await adminRequest(cloud, '/api/admin/enrollment-mode', { method: 'PUT', cookie, csrf, body: { mode: 'manual' } })).status).toBe(200);
    expect(cloud.security.enrollmentMode).toBe('manual');
  });

  it('配置 HTTPS 反代来源后按该来源校验并签发 Secure Cookie', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cloud-admin-origin-'));
    const cloud = await startCloudServer({ port: 0, host: '127.0.0.1', configDir: dir, version: 'test', configOverrides: { token: CLI_TOKEN, adminOrigin: 'https://cloud.example.test' } });
    cleanup.push(async () => { await cloud.close(); await rm(dir, { recursive: true, force: true }); });
    const payload = JSON.stringify({ username: 'admin', password: (await readFile(cloud.security.initialPasswordPath, 'utf8')).trim() });
    const request = (origin: string, forwardedProto?: string) => new Promise<http.IncomingMessage>((resolve, reject) => {
      // 使用独立连接，避免环境代理按模拟 Host 将本机 fixture 请求发送到公网。
      const call = http.request({ agent: false, hostname: '127.0.0.1', port: cloud.port, path: '/api/admin/login', method: 'POST', headers: { Host: 'cloud.example.test', Origin: origin, ...(forwardedProto ? { 'X-Forwarded-Proto': forwardedProto } : {}), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, resolve);
      call.once('error', reject);
      call.end(payload);
    });
    const plain = await request('https://cloud.example.test');
    expect(plain.statusCode).toBe(403);
    plain.resume();
    const wrong = await request('https://other.example.test', 'https');
    expect(wrong.statusCode).toBe(403);
    wrong.resume();
    const valid = await request('https://cloud.example.test', 'https');
    expect(valid.statusCode).toBe(200);
    expect(valid.headers['set-cookie']?.[0]).toContain('; Secure');
    valid.resume();
  });

  it('封禁在线设备立即断开通道，重启保留，解封后原凭据可用且不能换 ID', async () => {
    const fixture = await cloudFixture();
    const { cookie, csrf } = await login(fixture.cloud);
    const issued = await adminRequest(fixture.cloud, `/api/admin/devices/${DEVICE_ID}/credential`, { method: 'POST', cookie, csrf, body: {} });
    expect(issued.status).toBe(200);
    const token = (await issued.json() as { credential: string }).credential;
    const target = await agent(fixture.cloud, DEVICE_ID, token);
    target.send(JSON.stringify({ type: 'heartbeat', ts: Date.now() }));
    const cli = await connect(fixture.cloud);
    expect((await send(cli, { type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'cli', token: CLI_TOKEN }, 'helloAck')).ok).toBe(true);
    target.on('message', data => { const message = JSON.parse(String(data)) as { type: string; channelId?: number }; if (message.type === 'channel.open') target.send(JSON.stringify({ type: 'channel.openAck', channelId: message.channelId, ok: true })); });
    const opened = await send(cli, { type: 'channel.open', requestId: 'request-0001', deviceId: DEVICE_ID, transport: 'relay' }, 'channel.opened');
    expect(opened.ok).toBe(true);
    const closed = waitMessage(cli, 'channel.closed');
    const ban = await adminRequest(fixture.cloud, `/api/admin/devices/${DEVICE_ID}/ban`, { method: 'POST', cookie, csrf, body: { reason: '测试封禁', expiresAt: null } });
    expect(ban.status).toBe(200);
    expect((await closed).channelId).toBe(opened.channelId);
    const overview = await adminRequest(fixture.cloud, '/api/admin/overview', { cookie });
    expect(await overview.json()).toMatchObject({ onlineDevices: 0, historicalDevices: 1, activeChannels: 0 });
    expect((await (await fetch(`http://127.0.0.1:${fixture.cloud.port}/api/devices`, { headers: { authorization: `Bearer ${CLI_TOKEN}` } })).json() as { devices: unknown[] }).devices).toHaveLength(0);
    const audit = new DatabaseSync(join(fixture.dir, 'cloud.db'), { readOnly: true });
    expect(audit.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'device.banned'").get()!.n).toBeGreaterThan(0);
    audit.close();
    await fixture.restart();
    expect(fixture.cloud.security.activeBan(DEVICE_ID)).toBeTruthy();
    expect(fixture.cloud.registry.get(DEVICE_ID)).toMatchObject({ version: '3.0.2', online: false });
    expect(fixture.cloud.registry.get(DEVICE_ID)?.lastHeartbeat).toBeTruthy();
    const banned = await connect(fixture.cloud);
    expect((await send(banned, { type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'agent', deviceId: DEVICE_ID, token }, 'helloAck')).code).toBe('DEVICE_BANNED');
    const denied = await connect(fixture.cloud);
    expect((await send(denied, { type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'agent', deviceId: OTHER_ID, token }, 'helloAck')).ok).toBe(false);
    const newLogin = await adminRequest(fixture.cloud, '/api/admin/login', { method: 'POST', body: { username: 'admin', password: 'new-secret-password-123' } });
    const newCookie = newLogin.headers.get('set-cookie')!.split(';')[0];
    const newCsrf = (await newLogin.json() as { csrfToken: string }).csrfToken;
    expect((await adminRequest(fixture.cloud, `/api/admin/devices/${DEVICE_ID}/ban`, { method: 'DELETE', cookie: newCookie, csrf: newCsrf })).status).toBe(200);
    await agent(fixture.cloud, DEVICE_ID, token);
  });

  it('默认申请待审；批准后绑定凭据，自动入网模式单独启用', async () => {
    const { cloud } = await cloudFixture();
    const { cookie, csrf } = await login(cloud);
    const token = 'a'.repeat(64);
    const enrollment = await connect(cloud);
    expect((await send(enrollment, { type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'enroll' }, 'helloAck')).ok).toBe(true);
    const request = await send(enrollment, { type: 'enroll.request', deviceId: DEVICE_ID, name: '待审批设备', credentialHash: createHash('sha256').update(token).digest('hex'), pairingCode: 'ABCDEF12' }, 'enroll.result');
    expect(request.status).toBe('pending');
    const overview = await adminRequest(cloud, '/api/admin/overview', { cookie });
    expect((await overview.json() as { enrollments: unknown[] }).enrollments).toHaveLength(1);
    const approved = waitMessage(enrollment, 'enroll.result');
    expect((await adminRequest(cloud, `/api/admin/enrollments/${request.requestId}/approve`, { method: 'POST', cookie, csrf })).status).toBe(200);
    expect((await approved).status).toBe('approved');
    await agent(cloud, DEVICE_ID, token);
    expect((await adminRequest(cloud, '/api/admin/enrollment-mode', { method: 'PUT', cookie, csrf, body: { mode: 'auto' } })).status).toBe(200);
    const auto = await connect(cloud);
    await send(auto, { type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'enroll' }, 'helloAck');
    expect((await send(auto, { type: 'enroll.request', deviceId: OTHER_ID, name: '自动设备', credentialHash: createHash('sha256').update('b'.repeat(64)).digest('hex'), pairingCode: '12345678' }, 'enroll.result')).status).toBe('approved');
    await agent(cloud, OTHER_ID, 'b'.repeat(64));
  });

  it('同一设备和客户端可超过旧连接上限，封禁到期后同凭据可注册', async () => {
    const { cloud } = await cloudFixture();
    const token = await cloud.security.issueCredential(DEVICE_ID);
    const target = await agent(cloud, DEVICE_ID, token);
    target.on('message', data => { const message = JSON.parse(String(data)) as { type: string; channelId?: number }; if (message.type === 'channel.open') target.send(JSON.stringify({ type: 'channel.openAck', channelId: message.channelId, ok: true })); });
    const cli = await connect(cloud);
    await send(cli, { type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'cli', token: CLI_TOKEN }, 'helloAck');
    const first = await send(cli, { type: 'channel.open', requestId: 'request-0001', deviceId: DEVICE_ID, transport: 'relay' }, 'channel.opened');
    expect(first.ok).toBe(true);
    for (let i = 1; i < 66; i++) {
      const opened = await send(cli, { type: 'channel.open', requestId: `request-${i.toString().padStart(4, '0')}`, deviceId: DEVICE_ID, transport: 'relay' }, 'channel.opened');
      expect(opened.ok).toBe(true);
    }
    expect(cloud.channels.channelCount()).toBe(66);
    await cloud.security.ban(DEVICE_ID, '限时封禁', new Date(Date.now() + 30).toISOString());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(cloud.security.activeBan(DEVICE_ID)).toBeUndefined();
    expect(cloud.security.verifyDevice(DEVICE_ID, token)).toBe(true);
    const closed = new Promise<void>(resolve => target.once('close', () => resolve()));
    target.close();
    await closed;
    await agent(cloud, DEVICE_ID, token);
  });
});
