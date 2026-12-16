import { createServer, type Server, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TelnetCodec } from '../../src/terminal/services/telnet-codec.js';
import { createGatewayHarness, createStreamSink, type GatewayHarness } from '../helpers/gateway-harness.js';

describe('Telnet 分片与选项协商', () => {
  it('任意分片保留数据，隐藏控制字节并拒绝不支持的选项，重复协商不循环', () => {
    const replies: Buffer[] = [], codec = new TelnetCodec(24, 80, bytes => replies.push(bytes));
    const wire = Buffer.from([65, 255, 251, 1, 255, 253, 42, 255, 253, 42, 255, 255, 13, 0, 66]);
    const out = Buffer.concat([...wire].map(value => codec.receive(Buffer.from([value]))));
    expect(out).toEqual(Buffer.from([65, 255, 13, 66]));
    expect(Buffer.concat(replies)).toEqual(Buffer.from([255, 253, 1, 255, 252, 42]));
    expect(codec.remoteEcho).toBe(true);
    codec.receive(Buffer.from([255, 252, 1]));
    expect(codec.remoteEcho).toBe(false);
  });
  it('终端类型与窗口大小只在协商后发送，尺寸中的 IAC 必须转义', () => {
    const replies: Buffer[] = [], codec = new TelnetCodec(24, 255, bytes => replies.push(bytes));
    codec.resize(30, 255); expect(replies).toHaveLength(0);
    codec.receive(Buffer.from([255, 253, 31, 255, 253, 24, 255, 250, 24, 1, 255, 240]));
    expect(replies[1]).toEqual(Buffer.from([255, 250, 31, 0, 255, 255, 0, 30, 255, 240]));
    expect(replies.at(-1)?.subarray(3, -2).toString()).toBe('\0xterm-256color');
    codec.resize(40, 120);
    expect(replies.at(-1)).toEqual(Buffer.from([255, 250, 31, 0, 120, 0, 40, 255, 240]));
  });
  it('NVT 回车展开一次，跨帧 CRLF 不重复；二进制模式保留控制字节', () => {
    const codec = new TelnetCodec(24, 80, () => {});
    expect(codec.encode(Buffer.from('a\r'))).toEqual(Buffer.from('a\r\n'));
    expect(codec.encode(Buffer.from('\nb\r\n'))).toEqual(Buffer.from('b\r\n'));
    codec.receive(Buffer.from([255, 253, 0, 255, 251, 0]));
    expect(codec.encode(Buffer.from([13, 0, 255]))).toEqual(Buffer.from([13, 0, 255, 255]));
    expect(codec.receive(Buffer.from([13, 0, 255, 255]))).toEqual(Buffer.from([13, 0, 255]));
  });
  it('未结束的恶意子协商有固定内存上限', () => {
    const codec = new TelnetCodec(24, 80, () => {});
    codec.receive(Buffer.from([255, 250, 24]));
    expect(() => codec.receive(Buffer.alloc(4097, 1))).toThrow('exceeds limit');
  });
  it('输入上限包括转义后的字节，拒绝写入不改变换行状态', () => {
    const codec = new TelnetCodec(24, 80, () => {});
    expect(() => codec.encode(Buffer.from([255, 13]), 3)).toThrow('queue is full');
    expect(codec.encode(Buffer.from('\n'))).toEqual(Buffer.from('\n'));
  });
});

describe('内置 Telnet gateway', () => {
  let server: Server, harness: GatewayHarness, port: number;
  const sockets = new Set<Socket>();
  let received: Buffer[];
  beforeEach(async () => {
    received = [];
    server = createServer(socket => {
      sockets.add(socket); socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.write(Buffer.from([255, 251, 1, 255, 253, 31]));
      socket.write('ready>\r\n');
      socket.on('data', data => {
        received.push(Buffer.from(data));
        if (data.includes(Buffer.from('ping'))) socket.write('pong\r\n');
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    harness = await createGatewayHarness();
  });
  afterEach(async () => {
    await harness.close(); for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const actor = 'local:telnet-test';
  const open = () => harness.gateway.invoke('telnet.shell.open', { host: '127.0.0.1', port, rows: 24, cols: 80 }, { actor }) as Promise<{ streamId: string }>;
  const frame = (streamId: string, sequence = 1) => ({ streamId, sequence, payloadId: randomUUID(), direction: 'tx' as const, payload: Buffer.from('ping\r') });

  it('使用真实 TCP 协商、收发、调整尺寸，并拒绝越权和重复输入帧', async () => {
    const { streamId } = await open(), sink = createStreamSink();
    harness.gateway.attachStream(streamId, actor, sink.sink);
    await expect.poll(() => Buffer.concat(sink.frames.map(frame => frame.payload)).toString()).toContain('ready>');
    await expect(harness.gateway.writeStreamFrame(frame(streamId), 'local:other')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await harness.gateway.writeStreamFrame(frame(streamId), actor)).toBe(5);
    await expect(harness.gateway.writeStreamFrame(frame(streamId), actor)).rejects.toMatchObject({ code: 'INVALID_FRAME' });
    await expect.poll(() => Buffer.concat(sink.frames.map(frame => frame.payload)).toString()).toContain('pong');
    await harness.gateway.invoke('telnet.shell.resize', { streamId, rows: 30, cols: 120 }, { actor });
    await expect.poll(() => Buffer.concat(received).includes(Buffer.from([255, 250, 31, 0, 120, 0, 30, 255, 240]))).toBe(true);
    await harness.gateway.invoke('telnet.shell.close', { streamId }, { actor });
    expect(harness.gateway.getStream(streamId)).toBeUndefined();
    await expect.poll(() => sockets.size).toBe(0);
  });
  it('network 权限限制新建和现有连接，远程不能打开被关闭的能力', async () => {
    const { streamId } = await open();
    const { permissions } = await harness.gateway.invoke('config.permissions.get', {}, { actor }) as { permissions: Record<string, boolean> };
    await harness.gateway.invoke('config.permissions.set', { permissions: { ...permissions, network: false } }, { actor });
    expect(harness.gateway.getStream(streamId)).toBeUndefined();
    await expect(open()).rejects.toMatchObject({ code: 'FORBIDDEN', data: { capability: 'network' } });
    await expect.poll(() => sockets.size).toBe(0);
  });
  it('分离后可由原用户恢复；其他用户和已附着的会话不能抢占', async () => {
    const { streamId } = await open(), sink = createStreamSink();
    harness.gateway.attachStream(streamId, actor, sink.sink);
    await expect(harness.gateway.invoke('telnet.shell.attach', { streamId }, { actor })).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    harness.gateway.releaseStream(streamId, sink.sink);
    await expect(harness.gateway.invoke('telnet.shell.attach', { streamId }, { actor: 'local:other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(harness.gateway.invoke('telnet.shell.attach', { streamId }, { actor })).resolves.toMatchObject({ status: 'attached' });
    harness.gateway.attachStream(streamId, actor, sink.sink);
    await harness.gateway.writeStreamFrame(frame(streamId), actor);
    await expect.poll(() => Buffer.concat(sink.frames.map(frame => frame.payload)).toString()).toContain('pong');
  });
  it('连接失败不泄露 stream，非法主机和端口在连接前拒绝', async () => {
    await expect(harness.gateway.invoke('telnet.shell.open', { host: 'bad host', port }, { actor })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(harness.gateway.invoke('telnet.shell.open', { host: '127.0.0.1', port: 0 }, { actor })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await new Promise<void>(resolve => server.close(() => resolve()));
    await expect(open()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(sockets.size).toBe(0);
  });
});
