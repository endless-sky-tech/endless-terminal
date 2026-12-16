import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import {
  DEVICE_PROTOCOL,
  deviceClientProtocol,
  decodeDeviceDataFrame,
  encodeDeviceDataFrame,
  rpcRequest,
} from '../../src/common/device/protocol.js';
import { setupDeviceRpc, authorizeDeviceConnection, authorizeDeviceOrigin } from '../../src/terminal/api/device-rpc.js';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';

const serialPorts = vi.hoisted(() => new Map<string, { emitData: (data: string) => void }>());

function createMockSerialPort() {
  const ctor = function MockSerialPort(this: any, options: { path: string }) {
    const handlers = new Map<string, (...args: any[]) => void>();
    this.path = options.path;
    this.isOpen = true;
    this.open = (cb: (err?: Error | null) => void) => cb(null);
    this.close = (cb: () => void) => { this.isOpen = false; cb(); };
    this.write = (_data: Buffer, cb: (err?: Error | null) => void) => cb(null);
    this.on = (event: string, handler: (...args: unknown[]) => void) => { handlers.set(event, handler); };
    this.removeListener = () => {};
    serialPorts.set(this.path, { emitData: (data: string) => handlers.get('data')?.(Buffer.from(data, 'utf-8')) });
  } as any;
  ctor.list = () => Promise.resolve([{ path: 'COM3', manufacturer: 'FTDI' }]);
  return ctor;
}

vi.mock('serialport', () => ({ SerialPort: createMockSerialPort() }));

interface WsClientMessage { jsonrpc: string; id?: unknown; result?: any; error?: any; method?: string; params?: any }

function connect(url: string, subprotocols?: string | string[]): Promise<WebSocket> {
  const socket = new WebSocket(url, subprotocols, { handshakeTimeout: 2000 });
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

function collect(socket: WebSocket) {
  const messages: WsClientMessage[] = [];
  const frames: Buffer[] = [];
  socket.on('message', (raw, isBinary) => {
    if (isBinary) frames.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
    else messages.push(JSON.parse(String(raw)));
  });
  return {
    messages,
    frames,
    async waitFor(predicate: () => boolean, timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      throw new Error('等待 WS 消息超时');
    },
  };
}

describe('/ws 设备 RPC 传输', () => {
  let harness: GatewayHarness;
  let app: ReturnType<typeof Fastify>;
  let wsUrl: string;
  let rpcTransport: ReturnType<typeof setupDeviceRpc>;
  let token: string | undefined;

  beforeEach(async () => {
    serialPorts.clear();
    token = undefined;
    harness = await createGatewayHarness();
    app = Fastify();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${port}/ws`;
    rpcTransport = setupDeviceRpc(app.server, harness.gateway, () => token);
  });

  afterEach(async () => {
    await rpcTransport.close();
    await app.close();
    await harness.close();
    vi.restoreAllMocks();
  });

  it('未带 endlesst.device.v1 子协议时拒绝连接', async () => {
    const socket = new WebSocket(wsUrl);
    const closed = await new Promise<number>(resolve => {
      socket.once('close', code => resolve(code));
      socket.once('error', () => { /* 握手失败时仍以 close 事件为准 */ });
    });
    expect([1002, 1006]).toContain(closed);
  });

  it('JSON-RPC 响应和错误都使用协议 envelope', async () => {
    const socket = await connect(wsUrl, DEVICE_PROTOCOL);
    const collector = collect(socket);
    socket.send(JSON.stringify({ ...rpcRequest('1', 'port.list'), deadlineMs: 5000 }));
    await collector.waitFor(() => collector.messages.length === 1);
    expect(collector.messages[0].result.ports).toEqual([{ path: 'COM3', manufacturer: 'FTDI' }]);

    socket.send(JSON.stringify(rpcRequest('2', 'serial.list', {})));
    await collector.waitFor(() => collector.messages.length === 2);
    expect(collector.messages[1].error).toMatchObject({ code: 'METHOD_NOT_FOUND' });

    // 旧 action 名称不符合方法名规范，直接被协议层拒绝。
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 'legacy', method: 'serial_list', params: {} }));
    await collector.waitFor(() => collector.messages.length === 3);
    expect(collector.messages[2].error.code).toBe('INVALID_REQUEST');

    socket.send(JSON.stringify(rpcRequest('3', 'session.open', { port: 'COM3' })));
    await collector.waitFor(() => collector.messages.length === 4);
    expect(collector.messages[3].error.code).toBe('INVALID_ARGUMENT');

    socket.send('{ not json');
    await collector.waitFor(() => collector.messages.length === 5);
    expect(collector.messages[4]).toMatchObject({ id: null, error: { code: 'PARSE_ERROR' } });
    socket.close();
  });

  it('无效二进制帧返回 INVALID_FRAME，未知 stream 的帧收到结构化回执', async () => {
    const socket = await connect(wsUrl, DEVICE_PROTOCOL);
    const collector = collect(socket);
    socket.send(Buffer.from('not-a-frame'));
    await collector.waitFor(() => collector.messages.length === 1);
    expect(collector.messages[0].error.code).toBe('INVALID_FRAME');

    socket.send(encodeDeviceDataFrame({
      streamId: '11111111-1111-4111-8111-111111111111',
      payloadId: '22222222-2222-4222-8222-222222222222',
      sequence: 1,
      direction: 'tx',
      payload: Buffer.from('x'),
    }));
    await collector.waitFor(() => collector.messages.length === 2);
    expect(collector.messages[1]).toMatchObject({
      method: 'stream.ack',
      params: { streamId: '11111111-1111-4111-8111-111111111111', sequence: 1, error: { code: 'STREAM_NOT_FOUND' } },
    });
    socket.close();
  });

  it('本机浏览器只允许当前来源，拒绝跨站 WebSocket 握手', async () => {
    const address = new URL(wsUrl);
    const request = (origin: string, host = address.host) => ({
      headers: { origin, host }, socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as IncomingMessage;
    expect(authorizeDeviceOrigin(request(`http://${address.host}`))).toBe(true);
    expect(authorizeDeviceOrigin(request('https://attacker.example'))).toBe(false);
    expect(authorizeDeviceOrigin(request('http://attacker.example', 'attacker.example'))).toBe(false);
    const status = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(wsUrl, DEVICE_PROTOCOL, { headers: { Origin: 'https://attacker.example' } });
      socket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
      socket.once('open', () => { socket.close(); reject(new Error('跨站连接被接受')); });
      socket.once('error', () => {});
    });
    expect(status).toBe(403);
  });

  it('回环上的不同客户端共享写入会话并各自收到串口数据', async () => {
    const owner = await connect(wsUrl, [DEVICE_PROTOCOL, deviceClientProtocol('1'.repeat(32))]);
    const other = await connect(wsUrl, [DEVICE_PROTOCOL, deviceClientProtocol('2'.repeat(32))]);
    const first = collect(owner);
    const second = collect(other);
    owner.send(JSON.stringify(rpcRequest('1', 'session.open', { port: 'COM3', baudRate: 115200 })));
    await first.waitFor(() => first.messages.length === 1);
    const sessionId = first.messages[0].result.sessionId as string;
    expect(first.messages[0].result.owner).not.toContain('1'.repeat(32));
    other.send(JSON.stringify(rpcRequest('1', 'session.open', { port: 'COM3', baudRate: 115200 })));
    await second.waitFor(() => second.messages.length === 1);
    expect(second.messages[0].result).toMatchObject({ sessionId, mode: 'writer' });
    owner.send(JSON.stringify(rpcRequest('2', 'stream.open', { sessionId, source: 'rx' })));
    other.send(JSON.stringify(rpcRequest('2', 'stream.open', { sessionId, source: 'rx' })));
    await first.waitFor(() => first.messages.some(message => message.id === '2'));
    await second.waitFor(() => second.messages.some(message => message.id === '2'));
    other.send(JSON.stringify(rpcRequest('3', 'serial.write', { sessionId, data: 'x' })));
    await second.waitFor(() => second.messages.some(message => message.id === '3'));
    expect(second.messages.find(message => message.id === '3')?.result).toMatchObject({ bytesWritten: 1 });
    serialPorts.get('COM3')!.emitData('reply');
    await first.waitFor(() => first.frames.length === 1);
    await second.waitFor(() => second.frames.length === 1);
    expect(Buffer.from(decodeDeviceDataFrame(first.frames[0]).payload).toString()).toBe('reply');
    expect(Buffer.from(decodeDeviceDataFrame(second.frames[0]).payload).toString()).toBe('reply');
    owner.send(JSON.stringify(rpcRequest('4', 'session.close', { sessionId })));
    await first.waitFor(() => first.messages.some(message => message.id === '4'));
    expect(first.messages.find(message => message.id === '4')?.result.status).toBe('detached');
    other.send(JSON.stringify(rpcRequest('4', 'serial.write', { sessionId, data: 'y' })));
    await second.waitFor(() => second.messages.some(message => message.id === '4'));
    expect(second.messages.find(message => message.id === '4')?.result.bytesWritten).toBe(1);
    owner.close();
    other.close();
  });

  it('同一客户端的不同连接也不能取消彼此的同名请求', async () => {
    const protocols = [DEVICE_PROTOCOL, deviceClientProtocol('3'.repeat(32))];
    const owner = await connect(wsUrl, protocols);
    const other = await connect(wsUrl, protocols);
    const first = collect(owner);
    const second = collect(other);
    owner.send(JSON.stringify(rpcRequest('open', 'session.open', { port: 'COM3', baudRate: 115200 })));
    await first.waitFor(() => first.messages.some(message => message.id === 'open'));
    const sessionId = first.messages.find(message => message.id === 'open')!.result.sessionId as string;
    owner.send(JSON.stringify(rpcRequest('shared', 'serial.wait', { sessionId, pattern: 'done', timeoutMs: 1000 })));
    other.send(JSON.stringify(rpcRequest('cancel', 'operation.cancel', { requestId: 'shared' })));
    await second.waitFor(() => second.messages.some(message => message.id === 'cancel'));
    expect(second.messages.find(message => message.id === 'cancel')!.result.active).toBe(false);
    serialPorts.get('COM3')!.emitData('done');
    await first.waitFor(() => first.messages.some(message => message.id === 'shared'));
    expect(first.messages.find(message => message.id === 'shared')!.result.matched).toBe(true);
    owner.close();
    other.close();
  });

  it('stream.open 后按序收到 stream.event 与二进制帧，credit 控制发送', async () => {
    const socket = await connect(wsUrl, DEVICE_PROTOCOL);
    const collector = collect(socket);
    socket.send(JSON.stringify(rpcRequest('1', 'session.open', { port: 'COM3', baudRate: 115200 })));
    await collector.waitFor(() => collector.messages.length === 1);
    const sessionId = collector.messages[0].result.sessionId as string;

    socket.send(JSON.stringify(rpcRequest('2', 'stream.open', { sessionId, source: 'rx', credits: 1 })));
    await collector.waitFor(() => collector.messages.length === 2);
    const streamId = collector.messages[1].result.streamId as string;

    serialPorts.get('COM3')!.emitData('hello');
    serialPorts.get('COM3')!.emitData('again');
    await collector.waitFor(() => collector.frames.length === 1);
    const frame = decodeDeviceDataFrame(collector.frames[0]);
    expect(frame).toMatchObject({ streamId, sequence: 1, direction: 'rx' });
    expect(Buffer.from(frame.payload).toString('utf8')).toBe('hello');
    const event = collector.messages.find(message => message.method === 'stream.event');
    expect(event!.params).toMatchObject({ streamId, sequence: 1, byteLength: 5, direction: 'rx' });
    expect(event!.params.payloadId).toBe(frame.payloadId);

    socket.send(JSON.stringify(rpcRequest('3', 'stream.credit', { streamId, credits: 5 })));
    await collector.waitFor(() => collector.frames.length === 2);
    expect(Buffer.from(decodeDeviceDataFrame(collector.frames[1]).payload).toString('utf8')).toBe('again');

    socket.send(JSON.stringify(rpcRequest('4', 'stream.close', { streamId })));
    await collector.waitFor(() => collector.messages.some(message => message.id === '4'));
    serialPorts.get('COM3')!.emitData('after-close');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(collector.frames).toHaveLength(2);
    socket.close();
  });

  it('连接关闭时释放该连接打开的 stream，但保留 session', async () => {
    const socket = await connect(wsUrl, DEVICE_PROTOCOL);
    const collector = collect(socket);
    socket.send(JSON.stringify(rpcRequest('1', 'session.open', { port: 'COM3', baudRate: 115200 })));
    await collector.waitFor(() => collector.messages.length === 1);
    const sessionId = collector.messages[0].result.sessionId as string;
    socket.send(JSON.stringify(rpcRequest('2', 'stream.open', { sessionId, source: 'rx' })));
    await collector.waitFor(() => collector.messages.length === 2);
    const streamId = collector.messages[1].result.streamId as string;

    socket.close();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(harness.gateway.getStream(streamId)).toBeUndefined();
    expect(harness.gateway.broker.getSession(sessionId)).toBeDefined();
  });

  it('视频经 WebSocket 保留整张 JPEG，包括大于 4 MiB 发送窗口的图片', async () => {
    let deliver!: (frame: Buffer) => void;
    vi.spyOn(harness.gateway.video, 'require').mockReturnValue({
      getStreamStatus: () => ({ active: true }),
      ensureStream: async () => {},
      setSessionOwner: () => {},
      addStreamFrameListener: (_deviceId: string, listener: typeof deliver) => { deliver = listener; return () => {}; },
    } as never);
    const socket = await connect(wsUrl, DEVICE_PROTOCOL);
    try {
      const collector = collect(socket);
      socket.send(JSON.stringify(rpcRequest('video-open', 'stream.open', { kind: 'video', deviceId: 'camera-one' })));
      await collector.waitFor(() => collector.messages.some(message => message.id === 'video-open'));
      for (const size of [300 * 1024, 5 * 1024 * 1024]) {
        const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(size), Buffer.from([0xff, 0xd9])]);
        const before = collector.frames.length;
        deliver(jpeg);
        await collector.waitFor(() => collector.frames.length > before);
        expect(collector.frames).toHaveLength(before + 1);
        expect(Buffer.from(decodeDeviceDataFrame(collector.frames[before]).payload).equals(jpeg)).toBe(true);
      }
    } finally {
      socket.close();
    }
  });

  it('operation.cancel 取消后不再返回被取消请求的响应', async () => {
    const socket = await connect(wsUrl, DEVICE_PROTOCOL);
    const collector = collect(socket);
    socket.send(JSON.stringify(rpcRequest('1', 'session.open', { port: 'COM3', baudRate: 115200 })));
    await collector.waitFor(() => collector.messages.length === 1);
    const sessionId = collector.messages[0].result.sessionId as string;

    socket.send(JSON.stringify(rpcRequest('wait-1', 'serial.wait', { sessionId, pattern: 'never', timeoutMs: 30000 })));
    socket.send(JSON.stringify(rpcRequest('cancel-1', 'operation.cancel', { requestId: 'wait-1' })));
    await collector.waitFor(() => collector.messages.some(message => message.id === 'cancel-1'));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(collector.messages.some(message => message.id === 'wait-1')).toBe(false);
    socket.close();
  });

  it('已配置 token 时，回环免 token，远程必须带 Bearer 且不接受 URL 参数', () => {
    const request = (authorization?: string, address = '192.0.2.9', url = '/ws') => ({
      headers: authorization ? { authorization } : {},
      socket: { remoteAddress: address },
      url,
    }) as unknown as IncomingMessage;

    expect(authorizeDeviceConnection(request(), undefined)).toBe(true);
    expect(authorizeDeviceConnection(request(), 'secret')).toBe(false);
    expect(authorizeDeviceConnection(request('Bearer secret'), 'secret')).toBe(true);
    expect(authorizeDeviceConnection(request('Bearer wrong'), 'secret')).toBe(false);
    expect(authorizeDeviceConnection(request(undefined, '192.0.2.9', '/ws?token=secret'), 'secret')).toBe(false);
    expect(authorizeDeviceConnection(request(undefined, '127.0.0.1'), 'secret')).toBe(true);
    expect(authorizeDeviceConnection(request(undefined, '127.0.0.2'), 'secret')).toBe(false);
  });
});
