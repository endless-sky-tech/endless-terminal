import { randomBytes, createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { transferFixture } from '../helpers/transfer-fixture.js';
import { mockCuaDriver } from '../helpers/cua-driver.js';
import { startRpcMultiplexer } from '../../src/cli/rpc-multiplexer.js';
import { CliError, DeviceClient } from '../../src/cli/client.js';
import { transferFile } from '../../src/cli/files.js';
import { execute } from '../../src/cli/execute.js';
import { createCloudDeviceClient } from '../../src/cli/cloud-tunnel.js';
import { startCloudDeviceFixture } from '../helpers/cloud-device-fixture.js';
import { DEFAULT_CLOUD_LIMITS } from '../../src/cloud/config.js';
import { DEFAULT_MEDIA_CONFIG } from '../../src/common/device/media.js';
import { desktopCaptureResult } from '../../src/common/device/desktop.js';
import { WindowsDesktopService } from '../../src/terminal/windows-desktop/service.js';
import { RemoteStream } from '../../src/cli/streams.js';

it('多命令、二进制文件与 stdin 共用一条上游 WebSocket，关闭一个客户端不影响其他客户端', async () => {
  const fixture = await transferFixture(); let connections = 0;
  fixture.app.server.on('upgrade', () => connections++);
  const proxy = await startRpcMultiplexer(fixture.client), first = new DeviceClient(proxy.url, proxy.token), second = new DeviceClient(proxy.url, proxy.token);
  try {
    await Promise.all([first.capabilities(), second.capabilities(), first.health()]);
    expect(connections).toBe(1);
    const data = randomBytes(1024 * 1024), source = join(fixture.dir, 'source'), remote = join(fixture.dir, 'remote'); await writeFile(source, data);
    const [transfer, result] = await Promise.all([transferFile(first, 'host', 'put', { source, destination: remote }), execute(second, 'host', { shell: 'none', program: process.execPath, args: ['-e', "process.stdin.pipe(process.stdout)"], stdinFile: source, outputEncoding: 'base64' })]);
    expect(transfer.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    expect(createHash('sha256').update(Buffer.from(result.stdout!, 'base64')).digest('hex')).toBe(transfer.sha256);
    await first.dispose(); expect(await second.health()).toMatchObject({ status: 'ok' }); expect(connections).toBe(1);
  } finally { await first.dispose(); await second.dispose(); await proxy.close(); await fixture.gateway.jobs.drained(); await fixture.close(); }
}, 15000);

it('真实 relay 支持 daemon 复用与独立客户端同时连接', async () => {
  const fixture = await transferFixture();
  const cloud = await startCloudDeviceFixture(join(fixture.dir, 'cloud-fixture'), fixture.client.url.toString(), fixture.gateway.identity.deviceId, DEFAULT_CLOUD_LIMITS);
  const options = { cloudUrl: cloud.cloudUrl, cloudToken: cloud.cloudToken, deviceId: cloud.deviceId, transport: 'relay' as const };
  const device = await createCloudDeviceClient(options), proxy = await startRpcMultiplexer(device.client);
  const clients = Array.from({ length: 3 }, () => new DeviceClient(proxy.url, proxy.token));
  try {
    await Promise.all(clients.map(client => execute(client, 'host', { command: 'printf relay-ok' })));
    expect(cloud.channelCount()).toBe(1);
    const second = await createCloudDeviceClient(options);
    try { expect(await second.client.health()).toMatchObject({ status: 'ok' }); expect(cloud.channelCount()).toBe(2); }
    finally { await second.close(); }
  } finally { await Promise.all(clients.map(client => client.dispose())); await proxy.close(); await device.close(); await cloud.close(); await fixture.close(); }
}, 15000);

it.each([true, false])('只在读端已经收到 EOF 时忽略迟到的额度请求失败，EOF = %s', async ended => {
  const client = new DeviceClient('http://127.0.0.1');
  const credit = Promise.withResolvers<void>();
  let receive!: Parameters<DeviceClient['subscribeStream']>[1];
  vi.spyOn(client, 'subscribeStream').mockImplementation((_, listener) => {
    receive = listener;
    return () => {};
  });
  vi.spyOn(client, 'call').mockResolvedValue(undefined).mockReturnValueOnce(credit.promise);
  const stream = new RemoteStream(client, { streamId: 'one', chunkBytes: 64, window: 1 });
  const failure = new CliError('CONNECTION_CLOSED', 'RPC connection closed.', 3);
  const errors: Error[] = [];
  stream.on('error', error => errors.push(error));
  try {
    if (ended) receive({ method: 'stream.eof', params: { streamId: 'one' } });
    credit.reject(failure);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(errors).toEqual(ended ? [] : [failure]);
    expect(stream.destroyed).toBe(!ended);
  } finally { stream.destroy(); await client.dispose(); }
});

it('常驻 RPC 代理把截图与输入后回帧分派给对应客户端', async () => {
  const fixture = await transferFixture();
  const image = randomBytes(76_000);
  const bounds = { x: 0, y: 0, width: 320, height: 200 };
  const target = { processId: 42, threadId: 12, monitor: 'DISPLAY', dpi: 96 };
  const capture = { windowId: '1234', target, bounds, windowBounds: bounds, width: 320, height: 200, mimeType: 'image/jpeg', captureMs: 1, encodeMs: 1 };
  const { open } = mockCuaDriver(target.processId, capture.windowId, 320, 200);
  fixture.gateway.windowsDesktop = new WindowsDesktopService({
    async invoke(method) {
      if (method === 'capture') return { value: capture, image };
      if (method === 'inspect') return { value: { windowId: capture.windowId, target, bounds, title: '', elements: [], truncated: false } };
      throw new Error('不应调用前台输入');
    },
    close() {},
  }, fixture.gateway.reliable);
  const proxy = await startRpcMultiplexer(fixture.client);
  const client = new DeviceClient(proxy.url, proxy.token);
  const other = new DeviceClient(proxy.url, proxy.token);
  try {
    const handle = desktopCaptureResult.parse(await client.call('desktop.capture'));
    await expect(other.call('stream.credit', { streamId: handle.streamId, credits: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const download = async (handle: ReturnType<typeof desktopCaptureResult.parse>) => {
      const chunks: Buffer[] = [];
      const stream = new RemoteStream(client, handle);
      try { for await (const chunk of stream) chunks.push(chunk); }
      finally { stream.destroy(); }
      return Buffer.concat(chunks);
    };
    expect(await download(handle)).toEqual(image);
    const response = await client.call<Record<string, unknown>>('desktop.input', {
      windowId: '1234', action: { kind: 'scroll', captureId: handle.capture.captureId, x: 10, y: 10, ticks: -1 }, afterCapture: true,
    });
    const { applied, applyMs, effect, ...returned } = response;
    expect(applied).toBe(true);
    expect(applyMs).toBeGreaterThanOrEqual(0);
    expect(effect).toBe('unverified');
    const frame = desktopCaptureResult.parse(returned);
    await expect(other.call('stream.credit', { streamId: frame.streamId, credits: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await download(frame)).toEqual(image);
  } finally { open.mockRestore(); await client.dispose(); await other.dispose(); await proxy.close(); await fixture.close(); }
});

it('播放器本机连接断开后释放媒体源，保留同一上游连接的其他会话', async () => {
  const fixture = await transferFixture();
  await fixture.config.writeMedia({ ...DEFAULT_MEDIA_CONFIG, sources: ['one', 'two'].map(id => ({
    id, name: id, audio: { kind: 'alsa', path: `fixture-${id}`, channels: 1, bitrate: 32000 },
  })) });
  const proxy = await startRpcMultiplexer(fixture.client);
  const first = new DeviceClient(proxy.url, proxy.token);
  const second = new DeviceClient(proxy.url, proxy.token);
  const open = async (client: DeviceClient, sourceId: string) => (
    await client.call<{ session: { sessionId: string } }>('media.session.open', { sourceId, tracks: ['audio'] })
  ).session.sessionId;
  try {
    const firstId = await open(first, 'one');
    const secondId = await open(second, 'two');
    await expect(second.call('media.session.close', { sessionId: firstId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(open(second, 'one')).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    await first.dispose();
    await vi.waitFor(async () => {
      await expect(fixture.client.call('media.session.status', { sessionId: firstId })).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    });
    expect(await second.call('media.session.status', { sessionId: secondId })).toMatchObject({ session: { sessionId: secondId } });
    await second.call('media.session.close', { sessionId: await open(second, 'one') });
    await second.call('media.session.close', { sessionId: secondId });
  } finally { await first.dispose(); await second.dispose(); await proxy.close(); await fixture.close(); }
}, 15000);

it('常驻代理在本地客户端断开时保留 Shell，另一客户端重新附着后仍可主动关闭', async () => {
  const fixture = await transferFixture();
  const proxy = await startRpcMultiplexer(fixture.client);
  const first = new DeviceClient(proxy.url, proxy.token), next = new DeviceClient(proxy.url, proxy.token);
  try {
    const { streamId } = await first.call<{ streamId: string }>('host.shell.open');
    const state = () => fixture.gateway.broker.stream(streamId);
    expect(state()?.sink).toBeDefined();
    await expect(next.call('stream.detach', { streamId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await first.dispose();
    // 先等代理完成清理，避免 Cloud 重启与错误的 stream.close 互相掩盖。
    await vi.waitFor(() => expect(state()?.sink).toBeUndefined());
    expect(state()?.kind).toBe('host');
    await expect(next.call('host.shell.attach', { streamId })).resolves.toMatchObject({ streamId });
    expect(state()?.sink).toBeDefined();
    await next.call('host.shell.close', { streamId });
    expect(state()).toBeUndefined();
  } finally { await first.dispose(); await next.dispose(); await proxy.close(); await fixture.close(); }
});
