import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SerialPortMock } from 'serialport';
import { startServer, type RunningServer } from '../../src/terminal/server.js';
import { DeviceClient } from '../../src/cli/client.js';
import { startBenchView } from '../../src/cli/bench-view.js';
import { collectRun, compareRuns, readRun, saveRun, pruneRuns } from '../../src/cli/bench.js';
import { openDirect } from '../../src/cli/direct.js';
import { resolveClient, writeServers } from '../../src/cli/servers.js';
import { decodeInvitation, directUrlSchema } from '../../src/common/device-access.js';

vi.mock('serialport', async importOriginal => {
  const original = await importOriginal<typeof import('serialport')>();
  return { ...original, SerialPort: original.SerialPortMock };
});
let dir: string, server: RunningServer, admin: DeviceClient;
const clients: DeviceClient[] = [];
const target = { id: randomUUID(), name: 'fixture', boardId: 'A', firmware: 'v1',
  serial: { port: '/dev/mockA', baudRate: 115200, serialNumber: '1' }, video: { deviceId: 'camera-A' } };
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'terminal-direct-'));
  vi.stubEnv('ENDLESS_TERMINAL_CLIENT_CONFIG', join(dir, 'client.json'));
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const cert = join(dir, 'cert.pem'), key = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=Terminal', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', cert, '-keyout', key], { stdio: 'ignore' });
  server = await startServer({ offline: true, direct: { url: 'https://127.0.0.1:' + port, cert, key }, configDir: dir, capturesDir: dir });
  admin = new DeviceClient(server.address);
  clients.push(admin);
  SerialPortMock.binding.reset();
  SerialPortMock.binding.createPort('/dev/mockA', { record: true });
  SerialPortMock.binding.createPort('/dev/mockB');
  await admin.call('config.targets.save', { target });
  await admin.call('session.open', { port: '/dev/mockA', baudRate: 115200 });
  await admin.call('session.open', { port: '/dev/mockB', baudRate: 115200 });
  const filePath = join(dir, 'capture.jpg');
  await writeFile(filePath, 'frame');
  vi.spyOn(server.videoManager, 'captureFrame').mockResolvedValue({
    filePath, captureId: randomUUID(), deviceId: 'camera-A', mimeType: 'image/jpeg', bytes: 5,
  } as never);
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.dispose()));
  await server?.close();
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});
async function invite(actions = ['serial.read', 'video.capture'], durationMs = 60000) {
  const { invitation } = await admin.call<{ invitation: string }>('access.invite.create',
    { mode: 'session', direct: true, policy: { actions, durationMs, targetId: target.id } });
  const { direct, id, deviceId, mode } = decodeInvitation(invitation);
  const access = { id, mode, clientId: randomBytes(16).toString('hex'), key: randomBytes(32).toString('hex'), expiresAt: null };
  return { name: 'bench', cloud: 'direct-' + id, deviceId, direct, access, pendingInvitation: invitation };
}

it('只连接指定私网，离线进程不激活 Cloud，观察者只能采集指定设备', async () => {
  for (const url of ['https://192.168.2.3:4430', 'https://100.64.1.1', 'https://10.0.0.1']) expect(directUrlSchema.safeParse(url).success).toBe(true);
  for (const url of ['http://127.0.0.1', 'https://example.com', 'https://8.8.8.8', 'https://127.0.0.1/?id=1']) expect(directUrlSchema.safeParse(url).success).toBe(false);
  expect(server.agent.status().enabled).toBe(false);
  await expect(admin.call('access.invite.create', { mode: 'session' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(admin.call('access.invite.create', { mode: 'session', direct: true })).rejects.toThrow();
  const entry = await invite();
  await writeServers({ version: 1, default: entry.name, servers: [entry] });
  const reader = await resolveClient({}); clients.push(reader);
  expect(reader.transport).toBe('direct');
  const health = await reader.health() as { sessions: { port: string }[] };
  expect(health.sessions.map(s => s.port)).toEqual(['/dev/mockA']);
  const sessionId = await reader.resolveSession('/dev/mockA', 'observer');
  const serial = server.manager.getSession('/dev/mockA') as unknown as { port: SerialPortMock };
  serial.port.port!.emitData('boot fault\n');
  await vi.waitFor(async () => expect(await reader.call('serial.read', { sessionId })).toMatchObject({ source: 'rx', data: 'boot fault\n' }));
  await expect(reader.call('video.capture', { deviceId: 'camera-A' })).resolves.toMatchObject({ capture: { deviceId: 'camera-A' } });
  for (const [method, params] of [['serial.write', { sessionId, data: 'test' }], ['video.capture', { deviceId: 'camera-B' }],
    ['video.capture', {}], ['host.exec', { command: 'echo denied' }], ['access.clients.list', {}],
    ['config.targets.save', { target }], ['system.history', {}]] as const) {
    await expect(reader.call(method, params)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  const second = await resolveClient({}); clients.push(second);
  expect((await second.capabilities()).methods).not.toContain('serial.write');
  await expect(openDirect({ ...entry, access: { ...entry.access, key: randomBytes(32).toString('hex') } })).rejects.toThrow();
  await expect(openDirect({ ...entry, access: { ...entry.access, clientId: randomBytes(16).toString('hex') } })).rejects.toThrow();
  expect(server.agent.status().enabled).toBe(false);
});

it('写操作核对序列号、整机权限和当前授权，撤销或到期只切断对应客户端', async () => {
  const entry = await invite(['serial.write']);
  const writer = (await openDirect(entry)).client; clients.push(writer);
  const reader = (await openDirect(await invite())).client; clients.push(reader);
  await expect(writer.resolveSession('/dev/mockA')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await writer.call('bench.control', { targetId: target.id, action: 'claim' });
  const sessionId = await writer.resolveSession('/dev/mockA');
  await expect(writer.call('serial.write', { sessionId, data: 'ok' })).resolves.toMatchObject({ bytesWritten: 2 });
  const ports = vi.spyOn(server.manager, 'listPorts').mockResolvedValue([{ path: '/dev/mockB', serialNumber: '1' }]);
  await expect(writer.call('serial.write', { sessionId, data: 'bad' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  ports.mockRestore();
  const { permissions } = await admin.call<any>('config.permissions.get');
  await admin.call('config.permissions.set', { permissions: { ...permissions, serial: false } });
  await expect(writer.call('serial.write', { sessionId, data: 'bad' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await admin.call('access.revoke', { id: entry.access.id });
  await expect(writer.capabilities()).rejects.toThrow();
  await expect(reader.capabilities()).resolves.toMatchObject({ deviceId: server.deviceId });
  const short = (await openDirect(await invite(['video.capture'], 1000))).client; clients.push(short);
  await vi.waitFor(async () => expect(short.capabilities()).rejects.toThrow(), { timeout: 4000 });
  await admin.call('config.targets.save', { target: { ...target, boardId: 'B' } });
  await expect(reader.call('video.capture', { deviceId: 'camera-A' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('断线可续读，证据有缺口时不判定恢复，浏览器不暴露控制接口', async () => {
  const entry = await invite();
  const client = (await openDirect(entry)).client; clients.push(client);
  const feed = async (data: string) => {
    const { port } = server.manager.getSession('/dev/mockA') as unknown as { port: SerialPortMock };
    port.port!.emitData(data);
    await vi.waitFor(() => expect(server.manager.getSession('/dev/mockA')!.read()).toContain(data));
  };
  await feed('boot fault <script>sample</script>');
  const before = await collectRun(client, target.id);
  const saved = await saveRun(dir, before);
  expect(await readRun(saved.file)).toEqual(before);
  expect(JSON.stringify(saved)).not.toContain('sample');
  const viewer = await startBenchView(client, target.id);
  try {
    const page = await (await fetch(viewer.url)).text();
    expect(page).toContain('&lt;script&gt;sample');
    expect(page).not.toContain('<script>');
    expect(page).not.toContain(entry.access.key);
    expect((await fetch(viewer.url, { method: 'POST' })).status).toBe(404);
    expect((await fetch(viewer.url + 'ws')).status).toBe(404);
    expect((await fetch(new URL('/', viewer.url))).status).toBe(404);
  } finally { viewer.close(); }
  await client.dispose();
  await feed('boot ok');
  await admin.call('config.targets.save', { target: { ...target, firmware: 'v2' } });
  const next = (await openDirect({ ...entry, pendingInvitation: undefined })).client; clients.push(next);
  const after = await collectRun(next, target.id, before);
  expect(after.serial?.data).toBe('boot ok');
  const report = compareRuns(before, after, 'fault');
  expect(report).toMatchObject({ firmwareChanged: true, serial: 'no-longer-observed', video: 'review-required' });
  expect(JSON.stringify(report)).not.toContain('sample');
  expect(() => compareRuns(before, { ...after, board: 'other' })).toThrow();
  const reset = await collectRun(next, target.id, { ...after, serial: { ...after.serial!, nextCursor: 'stale:3' } });
  expect(reset.serial?.gap).toBe('cursor-reset');
  expect(compareRuns(before, reset).serial).toBe('insufficient-evidence');
  vi.mocked(server.videoManager.captureFrame).mockRejectedValueOnce(new Error('offline'));
  const missing = await collectRun(next, target.id);
  expect(compareRuns(before, missing).video).toBe('insufficient-evidence');
  const { utimes } = await import('node:fs/promises');
  await utimes(saved.file, 1, 1);
  expect((await pruneRuns(dir, 1, 1, false)).files).toEqual([saved.file]);
  expect((await pruneRuns(dir, 1, 1, true)).files).toEqual([saved.file]);
  await expect(readRun(saved.file)).rejects.toThrow();
});

it('两名调试者互斥，释放后可移交，现场接管和超时均阻止迟到的写入', async () => {
  const first = (await openDirect(await invite(['serial.write']))).client; clients.push(first);
  const second = (await openDirect(await invite(['serial.write']))).client; clients.push(second);
  const control = (client: DeviceClient, action: string) => client.call('bench.control', { action, targetId: target.id, durationMs: 1000 });
  await control(first, 'claim');
  const sessionId = await first.resolveSession('/dev/mockA');
  await expect(control(second, 'claim')).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
  await expect(control(second, 'takeover')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await control(first, 'release'); await control(second, 'claim');
  await second.resolveSession('/dev/mockA');
  const write = (client: DeviceClient) => client.call('serial.write', { sessionId, data: 'test' });
  await expect(write(first)).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
  await expect(write(second)).resolves.toMatchObject({ bytesWritten: 4 });
  await control(admin, 'takeover');
  await expect(write(second)).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
  await control(admin, 'release'); await control(first, 'claim');
  await new Promise(resolve => setTimeout(resolve, 1100));
  await expect(write(first)).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('证书不符、未配对或主密钥均不能访问直连端口，握手失败不消费邀请', async () => {
  const entry = await invite();
  const cert = join(dir, 'different.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=Terminal', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', cert, '-keyout', join(dir, 'different.key')], { stdio: 'ignore' });
  const certificate = new X509Certificate(await readFile(cert)).raw.toString('base64');
  const direct = { ...entry.direct!, certificate };
  await expect(openDirect({ ...entry, direct })).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
  for (const key of [undefined, server.generatedToken]) {
    const unpaired = new DeviceClient(entry.direct!.url, key, { ca: new X509Certificate(Buffer.from(entry.direct!.certificate, 'base64')).toString() });
    clients.push(unpaired);
    await expect(unpaired.capabilities()).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  }
  const paired = await openDirect(entry); clients.push(paired.client);
  await expect(openDirect({ ...entry, direct, pendingInvitation: undefined })).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
});

it('常驻服务重启后只接入指定的唯一串口，身份变化拒绝自动打开', async () => {
  const options = { configDir: dir, capturesDir: dir, offline: true, monitor: target.id };
  const originalId = server.deviceId;
  await admin.dispose(); await server.close();
  server = await startServer(options);
  expect(server.deviceId).toBe(originalId);
  expect(server.manager.getSession('/dev/mockA')?.status).toBe('connected');
  expect(server.manager.getSession('/dev/mockB')).toBeUndefined();
  expect(server.agent.status().enabled).toBe(false);
  await server.close();
  SerialPortMock.binding.reset();
  SerialPortMock.binding.createPort('/dev/mockB');
  SerialPortMock.binding.createPort('/dev/mockA');
  await expect(startServer(options)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  server = await startServer({ ...options, monitor: undefined });
  expect(server.manager.getSession('/dev/mockA')).toBeUndefined();
});
