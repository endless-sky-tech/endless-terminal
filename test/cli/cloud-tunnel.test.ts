import { afterEach, expect, it, vi } from 'vitest';
import net from 'node:net';
import { WebSocketServer } from 'ws';
import { DeviceClient } from '../../src/cli/client.js';
import { createCloudDeviceClient, type CloudDeviceClient } from '../../src/cli/cloud-tunnel.js';

const peers = vi.hoisted(() => [] as Array<{ closed: boolean }>);
vi.mock('../../src/common/cloud/p2p.js', () => ({
  bridgeDataChannel: vi.fn(),
  P2PPeer: class {
    closed = false;
    constructor() { peers.push(this); }
    offer() {}
    connected() { return !this.closed; }
    candidateTypes() { return { local: 'host', remote: 'host' }; }
    close() { this.closed = true; }
  },
}));

let cloud: WebSocketServer, tunnel: CloudDeviceClient | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await tunnel?.close(); tunnel = undefined;
  for (const client of cloud.clients) client.terminate();
  await new Promise<void>(resolve => cloud.close(() => resolve()));
  peers.length = 0;
});

async function fixture(rejection?: { phase: 'hello' | 'channel.open'; code: string; details?: unknown; afterOpen?: number }) {
  cloud = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => cloud.once('listening', resolve));
  let channelId = 0, opens = 0;
  const requests: string[] = [];
  cloud.on('connection', ws => ws.on('message', raw => {
    const message = JSON.parse(raw.toString());
    requests.push(message.type);
    if (message.type === 'channel.open') opens++;
    if (rejection && message.type === rejection.phase && opens >= (rejection.afterOpen ?? 0)) {
      ws.send(JSON.stringify(rejection.phase === 'hello'
        ? { type: 'helloAck', ok: false, code: rejection.code, error: rejection.code }
        : { type: 'channel.opened', requestId: message.requestId, ok: false, error: rejection.code, errorDetails: rejection.details }));
      return;
    }
    if (message.type === 'hello') ws.send(JSON.stringify({ type: 'helloAck', ok: true }));
    if (message.type === 'channel.open') ws.send(JSON.stringify({ type: 'channel.opened', requestId: message.requestId,
      ok: true, channelId: ++channelId, transport: 'p2p', iceServers: [{ urls: ['stun:127.0.0.1:3478'] }] }));
  }));
  return { cloudUrl: `ws://127.0.0.1:${(cloud.address() as net.AddressInfo).port}`, cloudToken: 'fixture',
    deviceId: 'dev-0000000000000042', transport: 'p2p' as const, requests };
}

it.each((['hello', 'channel.open'] as const).flatMap(phase => [
  { code: 'GUEST_NOT_REGISTERED', hint: 'not registered for device-key access' },
  { code: 'DEVICE_GUEST_DISABLED', hint: 'disabled device-key access' },
  { code: 'DEVICE_OFFLINE', hint: 'Terminal is offline' },
  { code: 'DEVICE_BANNED', hint: 'device is blocked' },
  { code: 'RELAY_ACCOUNT_REQUIRED', hint: 'bind this device in Terminal > Account' },
  { code: 'ACCESS_REVOKED', hint: 'revoked this client or ended this assistance' },
  { code: 'DEVICE_AUTH_TIMEOUT', hint: 'timeout does not mean the key is wrong' },
  { code: 'AGENT_TIMEOUT', hint: 'confirm channel creation within 10 seconds' },
  { code: 'IDENTITY_UNAVAILABLE', hint: 'account service could not be reached' },
  { code: 'FUTURE_CLOUD_ERROR', hint: 'Keep this error code' },
].map(value => ({ phase, ...value }))))('$phase 的 $code 保留错误码和操作提示，不重试或回落传输', async ({ phase, code, hint }) => {
  const options = await fixture({ phase, code });
  await expect(createCloudDeviceClient({ ...options, cloudToken: '', deviceToken: 'fixture-key', transport: 'auto' }))
    .rejects.toMatchObject({ code, message: expect.stringContaining(hint) });
  expect(options.requests).toEqual(phase === 'hello' ? ['hello'] : ['hello', 'channel.open']);
  expect(peers).toHaveLength(0);
});

it('上一轮监听器延迟关闭不能清理重试建立的新 P2P 通道', async () => {
  const options = await fixture();
  const firstProbe = Promise.withResolvers<Awaited<ReturnType<DeviceClient['capabilities']>>>();
  const secondProbe = Promise.withResolvers<Awaited<ReturnType<DeviceClient['capabilities']>>>();
  const probe = vi.spyOn(DeviceClient.prototype, 'capabilities')
    .mockReturnValueOnce(firstProbe.promise).mockReturnValueOnce(secondProbe.promise);
  const originalClose = net.Server.prototype.close;
  let finishFirstClose: (() => void) | undefined;
  vi.spyOn(net.Server.prototype, 'close').mockImplementationOnce(function (callback) {
    return originalClose.call(this, () => { finishFirstClose = () => callback?.(); });
  });
  const connecting = createCloudDeviceClient(options);
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  for (const client of cloud.clients) client.send(JSON.stringify({ type: 'channel.closed', channelId: 1, reason: 'fixture close' }));
  await vi.waitFor(() => expect(finishFirstClose).toBeTypeOf('function'));
  firstProbe.reject(new Error('fixture interrupted probe'));
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
  // 精确控制旧关闭回调晚于新 Peer 的建立；不依赖网络时序或固定等待。
  finishFirstClose!();
  await new Promise<void>(resolve => setImmediate(resolve));
  secondProbe.resolve({ name: 'fixture', version: 'test', apiVersion: 1, protocol: 'fixture', methods: [] });
  tunnel = await connecting;
  expect(tunnel.transport).toBe('p2p');
  expect(peers.map(peer => peer.closed)).toEqual([true, false]);
});

it('三次强制直连失败保留底层原因，便于诊断而不改写用户错误码', async () => {
  const options = await fixture();
  const cause = new Error('fixture data channel failure');
  vi.spyOn(DeviceClient.prototype, 'capabilities').mockRejectedValue(cause);
  await expect(createCloudDeviceClient(options)).rejects.toMatchObject({ code: 'P2P_UNAVAILABLE', cause });
  expect(peers).toHaveLength(3);
  expect(peers.every(peer => peer.closed)).toBe(true);
});

it('中继额度错误保留用量、月份和重置时间，普通消息同样可读', async () => {
  const details = { scope: 'account', period: '2026-10', usedBytes: 1073741900, limitBytes: 1073741824, resetsAt: '2026-11-01T00:00:00.000Z' };
  const options = await fixture({ phase: 'channel.open', code: 'RELAY_QUOTA_EXCEEDED', details });
  const error = await createCloudDeviceClient({ ...options, transport: 'relay' }).catch(error => error);
  expect(error).toMatchObject({ code: 'RELAY_QUOTA_EXCEEDED', data: { ...details, deviceId: options.deviceId, stage: 'channel-open', attemptedTransport: 'relay' } });
  expect(error.message).toContain('1073741900 / 1073741824 bytes');
  expect(error.message).toContain(details.resetsAt); expect(error.message).toContain('--transport p2p');
});

it('中继预检通过但实际 RPC 通道被拒绝时保留拒绝原因，不退化为本地握手错误', async () => {
  const options = await fixture({ phase: 'channel.open', code: 'RELAY_QUOTA_EXCEEDED', afterOpen: 2 });
  await expect(createCloudDeviceClient({ ...options, transport: 'relay' })).rejects.toMatchObject({ code: 'RELAY_QUOTA_EXCEEDED' });
});

it('网络连接被拒绝时返回底层原因与 Cloud 握手阶段', async () => {
  const options = await fixture();
  const unused = net.createServer(); await new Promise<void>(resolve => unused.listen(0, '127.0.0.1', resolve));
  const port = (unused.address() as net.AddressInfo).port; await new Promise<void>(resolve => unused.close(() => resolve()));
  await expect(createCloudDeviceClient({ ...options, cloudUrl: `ws://127.0.0.1:${port}` })).rejects.toMatchObject({
    code: 'CONNECTION_FAILED', message: expect.stringContaining('ECONNREFUSED'), data: { causeCode: 'ECONNREFUSED', stage: 'cloud-handshake' },
  });
});
