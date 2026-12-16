import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceMethodNamesList } from '../../src/common/device/methods.js';
import {
  MAX_DEVICE_FRAME_BYTES, MAX_SERIAL_FRAME_BYTES, MAX_SERIAL_STREAM_QUEUE_BYTES, MAX_SERIAL_STREAM_QUEUE_FRAMES,
} from '../../src/common/limits.js';
import { createGatewayHarness, createStreamSink, type GatewayHarness } from '../helpers/gateway-harness.js';

const serialPorts = vi.hoisted(() => new Map<string, {
  writes: Buffer[];
  emitData: (data: string) => void;
  emitBytes: (data: Buffer) => void;
  closePort: () => void;
}>());

function createMockSerialPort() {
  const ctor = function MockSerialPort(this: any, options: { path: string }) {
    const handlers = new Map<string, (...args: any[]) => void>();
    this.path = options.path;
    this.writes = [];
    this.isOpen = true;
    this.open = (cb: (err?: Error | null) => void) => cb(null);
    this.close = (cb: () => void) => { this.isOpen = false; cb(); this.emitPort('close'); };
    this.write = (data: Buffer, cb: (err?: Error | null) => void) => {
      this.writes.push(Buffer.from(data));
      cb(null);
      if (data.toString('utf8').includes('show version')) this.emitData('version 1.0\r\nroot@board:~# ');
      if (data.toString('utf8').includes('quiet')) { /* 不产生输出，用于超时和取消 */ }
    };
    this.on = (event: string, handler: (...args: unknown[]) => void) => { handlers.set(event, handler); };
    this.removeListener = (event: string) => { handlers.delete(event); };
    this.emitData = (data: string) => { handlers.get('data')?.(Buffer.from(data, 'utf-8')); };
    this.emitPort = (event: string) => { handlers.get(event)?.(); };
    serialPorts.set(this.path, {
      writes: this.writes,
      emitData: this.emitData,
      emitBytes: (data: Buffer) => handlers.get('data')?.(data),
      closePort: () => { this.isOpen = false; this.emitPort('close'); },
    });
  } as any;
  ctor.list = () => Promise.resolve([{ path: 'COM3', manufacturer: 'FTDI' }]);
  const original = ctor;
  ctor.prototype = {};
  Object.defineProperty(original, 'name', { value: 'SerialPort' });
  return original;
}

vi.mock('serialport', () => ({ SerialPort: createMockSerialPort() }));

async function openSerialSession(harness: GatewayHarness, actor: string, port = 'COM3') {
  return harness.gateway.invoke('session.open', { port, baudRate: 115200 }, { actor, requestId: `open-${actor}` }) as Promise<{
    sessionId: string;
    generation: number;
    mode: string;
    status: string;
  }>;
}

describe('RpcGateway 治理与设备语义', () => {
  let harness: GatewayHarness;

  beforeEach(async () => {
    serialPorts.clear();
    harness = await createGatewayHarness();
  });

  afterEach(async () => {
    await harness.close();
    vi.restoreAllMocks();
  });

  it('capabilities 只返回 canonical method，method 只允许设备方法', async () => {
    const result = await harness.gateway.invoke('system.capabilities', {}, { actor: 'local:test' }) as {
      protocol: string;
      wireProtocol: string;
      methods: string[];
    };
    expect(result.protocol).toBe('endlesst.device/1');
    expect(result.wireProtocol).toBe('endlesst.device.v1');
    expect(result.methods).toEqual(deviceMethodNamesList('desktop').filter(name => !name.startsWith('desktop.') && !name.startsWith('system.desktop.') && !name.startsWith('system.update.')));
    expect(result.methods).not.toContain('serial_list');
  });

  it('未知方法和非法参数返回结构化协议错误', async () => {
    await expect(harness.gateway.invoke('serial_list', {}, { actor: 'a' })).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
    await expect(harness.gateway.invoke('session.open', { port: 'COM3' }, { actor: 'a' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(harness.gateway.invoke('session.open', { port: 'COM3', baudRate: 9600, nope: 1 }, { actor: 'a' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(harness.gateway.invoke('session.inspect', { sessionId: 'not-a-uuid' }, { actor: 'a' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('多个写入者共享端口和收发流，退出时只移除当前参与者', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    expect(opened).toMatchObject({ mode: 'owner', generation: 1, status: 'connected' });

    const asOwner = await harness.gateway.invoke('session.inspect', { sessionId: opened.sessionId }, { actor: 'local:a' }) as { mode?: string };
    expect(asOwner.mode).toBe('owner');
    const asOther = await harness.gateway.invoke('session.inspect', { sessionId: opened.sessionId }, { actor: 'local:b' }) as { mode?: string };
    expect(asOther.mode).toBeUndefined();

    const attach = await harness.gateway.invoke('session.attach', { sessionId: opened.sessionId }, { actor: 'local:c' }) as { mode: string };
    expect(attach.mode).toBe('observer');
    await expect(harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'x' }, { actor: 'local:b' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'x' }, { actor: 'local:c' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    const joined = await harness.gateway.invoke('session.open', { port: 'COM3', baudRate: 115200 }, { actor: 'local:b' }) as { sessionId: string; mode: string };
    expect(joined).toMatchObject({ sessionId: opened.sessionId, mode: 'writer' });
    const firstStream = await harness.gateway.invoke('stream.open', { sessionId: opened.sessionId, source: 'all' }, { actor: 'local:a' }) as { streamId: string };
    const secondStream = await harness.gateway.invoke('stream.open', { sessionId: opened.sessionId, source: 'all' }, { actor: 'local:b' }) as { streamId: string };
    const firstSink = createStreamSink();
    const secondSink = createStreamSink();
    harness.gateway.attachStream(firstStream.streamId, 'local:a', firstSink.sink);
    harness.gateway.attachStream(secondStream.streamId, 'local:b', secondSink.sink);
    await harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'a' }, { actor: 'local:a' });
    await harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'b' }, { actor: 'local:b' });
    serialPorts.get('COM3')!.emitData('answer');
    expect(firstSink.frames.map(frame => frame.direction)).toEqual(['tx', 'tx', 'rx']);
    expect(secondSink.frames.map(frame => frame.direction)).toEqual(['tx', 'tx', 'rx']);
    expect(secondSink.frames.map(frame => frame.payload.toString('utf8'))).toEqual(['a', 'b', 'answer']);

    await expect(harness.gateway.invoke('session.open', { port: 'COM3', baudRate: 9600 }, { actor: 'local:d' }))
      .rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    await expect(harness.gateway.invoke('session.close', { sessionId: opened.sessionId }, { actor: 'local:a' }))
      .resolves.toMatchObject({ status: 'detached' });
    expect(harness.gateway.getStream(firstStream.streamId)).toBeUndefined();
    expect(harness.manager.getSession('COM3')?.status).toBe('connected');
    expect(await harness.gateway.invoke('session.inspect', { sessionId: opened.sessionId }, { actor: 'local:b' }))
      .toMatchObject({ mode: 'owner' });
    await harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'after' }, { actor: 'local:b' });
    expect(secondSink.frames.at(-1)?.payload.toString('utf8')).toBe('after');
    await expect(harness.gateway.invoke('session.close', { sessionId: opened.sessionId }, { actor: 'local:b' }))
      .resolves.toMatchObject({ status: 'closed' });
    expect(harness.manager.getSession('COM3')).toBeUndefined();
  });

  it('秘钥轮换关闭远程持有的 session，本机回环会话保留', async () => {
    const remote = await openSerialSession(harness, 'token:0c04fd1b99ccea8f', 'COM3');
    const local = await openSerialSession(harness, 'local:127.0.0.1', 'COM_HID');

    const closed = await harness.gateway.invalidateRemoteSessions();
    expect(closed).toEqual([remote.sessionId]);
    await expect(harness.gateway.invoke('session.inspect', { sessionId: remote.sessionId }, { actor: 'token:0c04fd1b99ccea8f' }))
      .rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    await expect(harness.gateway.invoke('session.inspect', { sessionId: local.sessionId }, { actor: 'local:127.0.0.1' }))
      .resolves.toMatchObject({ sessionId: local.sessionId, status: 'connected' });
    // 端口已释放：新凭据可以重新取得写入所有权。
    await expect(harness.gateway.invoke('session.open', { port: 'COM3', baudRate: 115200 }, { actor: 'token:33f6097373544f38' }))
      .resolves.toMatchObject({ mode: 'owner', status: 'connected' });
  });

  it('秘钥轮换只移除远程写入者，本机共享会话保持连接', async () => {
    const remoteActor = 'token:0c04fd1b99ccea8f:client:' + '1'.repeat(32);
    const localActor = 'local:127.0.0.1:client:' + '2'.repeat(32);
    const remote = await openSerialSession(harness, remoteActor);
    await openSerialSession(harness, localActor);
    const closed = await harness.gateway.invalidateRemoteSessions();
    expect(closed).toEqual([]);
    expect(harness.manager.getSession('COM3')?.status).toBe('connected');
    expect(await harness.gateway.invoke('session.inspect', { sessionId: remote.sessionId }, { actor: localActor }))
      .toMatchObject({ mode: 'owner' });
    await expect(harness.gateway.invoke('serial.write', { sessionId: remote.sessionId, data: 'x' }, { actor: remoteActor }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('写入返回 ack 游标，读取和等待返回 nextCursor/oldestCursor/overflow', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const write = await harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'status\n' }, { actor: 'local:a' }) as { txCursor: string };
    expect(write.txCursor).toContain(':');

    serialPorts.get('COM3')!.emitData('boot ok\nsh> ');
    const read = await harness.gateway.invoke('serial.read', { sessionId: opened.sessionId, source: 'rx' }, { actor: 'local:a' }) as {
      data: string;
      nextCursor: string;
      oldestCursor: string;
      overflow: boolean;
    };
    expect(read.data).toContain('boot ok');
    expect(read.overflow).toBe(false);
    expect(read.nextCursor).not.toBe(read.oldestCursor);

    const wait = await harness.gateway.invoke('serial.wait', {
      sessionId: opened.sessionId,
      pattern: 'boot',
      cursor: read.oldestCursor,
      source: 'rx',
      timeoutMs: 500,
    }, { actor: 'local:a' }) as { matched: boolean; nextCursor: string };
    expect(wait.matched).toBe(true);

    await expect(harness.gateway.invoke('serial.read', { sessionId: opened.sessionId, cursor: 'legacy:1' }, { actor: 'local:a' }))
      .rejects.toMatchObject({ code: 'INVALID_CURSOR' });
  });

  it('terminal.exec 返回本次新增输出并可用 RX 游标续读', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const exec = await harness.gateway.invoke('terminal.exec', {
      sessionId: opened.sessionId,
      command: 'show version',
      expect: 'root@board:~#',
      timeoutMs: 2000,
    }, { actor: 'local:a' }) as { matched: boolean; output: string; nextCursor: string; source: string };
    expect(exec.matched).toBe(true);
    expect(exec.output).toContain('version 1.0');
    expect(exec.source).toBe('rx');
    expect(exec.nextCursor).toContain(':');
  });

  it('operation.cancel 让等待中的请求提前返回 cancelled', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const pending = harness.gateway.invoke('serial.wait', {
      sessionId: opened.sessionId,
      pattern: 'never',
      timeoutMs: 30_000,
    }, { actor: 'local:a', requestId: 'req-cancel' }) as Promise<{ cancelled: boolean; matched: boolean }>;
    await new Promise(resolve => setTimeout(resolve, 20));
    await harness.gateway.invoke('operation.cancel', { requestId: 'req-cancel' }, { actor: 'local:a' });
    await expect(pending).resolves.toMatchObject({ cancelled: true, matched: false });
    expect(harness.gateway.isCancelled('req-cancel')).toBe(true);
  });

  it('相同 requestId 的取消只影响当前客户端', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    await harness.gateway.invoke('session.attach', { sessionId: opened.sessionId }, { actor: 'local:b' });
    const first = harness.gateway.invoke('serial.wait', { sessionId: opened.sessionId, pattern: 'done', timeoutMs: 1000 }, { actor: 'local:a', requestId: 'same' }) as Promise<{ matched: boolean }>;
    const second = harness.gateway.invoke('serial.wait', { sessionId: opened.sessionId, pattern: 'never', timeoutMs: 1000 }, { actor: 'local:b', requestId: 'same' }) as Promise<{ cancelled: boolean }>;
    await harness.gateway.invoke('operation.cancel', { requestId: 'same' }, { actor: 'local:b' });
    expect(await second).toMatchObject({ cancelled: true });
    serialPorts.get('COM3')!.emitData('done');
    expect(await first).toMatchObject({ matched: true });
    expect(harness.gateway.isCancelled('same', 'local:a')).toBe(false);
    expect(harness.gateway.isCancelled('same', 'local:b')).toBe(true);
  });

  it('超时后底层动作未结束时仍持有设备锁', async () => {
    let complete!: (value: Record<string, unknown>) => void;
    const action = new Promise<Record<string, unknown>>(resolve => { complete = resolve; });
    const method = vi.spyOn(harness.gateway.hid, 'keyboardType').mockImplementation(async () => action);
    await expect(harness.gateway.invoke('hid.keyboard.type', { text: 'a' }, { actor: 'local:a', requestId: 'slow', deadlineMs: 30 }))
      .rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    await expect(harness.gateway.invoke('hid.keyboard.type', { text: 'b' }, { actor: 'local:b', requestId: 'next' }))
      .rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    complete({ action: 'keyboard_type', status: 'ok', characters: 1 });
    await action;
    await new Promise(resolve => setTimeout(resolve, 0));
    method.mockResolvedValue({ action: 'keyboard_type', status: 'ok', characters: 1 });
    await expect(harness.gateway.invoke('hid.keyboard.type', { text: 'b' }, { actor: 'local:b', requestId: 'retry' }))
      .resolves.toMatchObject({ status: 'ok' });
  });

  it('deadlineMs 超时返回 REQUEST_TIMEOUT 并中止等待', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    await expect(harness.gateway.invoke('serial.wait', {
      sessionId: opened.sessionId,
      pattern: 'never',
      timeoutMs: 30_000,
    }, { actor: 'local:a', requestId: 'req-timeout', deadlineMs: 60 })).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
  });

  it.each(['serial.write', 'terminal.exec'])('%s 驱动写入不回调时，超时结束写入并允许关闭和重连', async method => {
    const opened = await openSerialSession(harness, 'local:a');
    const session = harness.manager.getSession('COM3')!;
    const port = (session as unknown as { port: { write(data: Buffer, callback: (error?: Error) => void): boolean } }).port;
    let lateCallback: ((error?: Error) => void) | undefined;
    vi.spyOn(port, 'write').mockImplementation((_data, callback) => { lateCallback = callback; return true; });
    await expect(harness.gateway.invoke(method, {
      sessionId: opened.sessionId, ...(method === 'serial.write' ? { data: 'stuck' } : { command: 'stuck' }),
    }, { actor: 'local:a', deadlineMs: 30 })).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    await vi.waitFor(() => expect(harness.gateway.runtime.leases.snapshot()).toHaveLength(0));
    expect(session.status).toBe('disconnected');
    await expect(harness.gateway.invoke('session.close', { sessionId: opened.sessionId }, { actor: 'local:a' }))
      .resolves.toMatchObject({ status: 'closed' });
    lateCallback?.();
    const reopened = await openSerialSession(harness, 'local:a');
    await expect(harness.gateway.invoke('serial.write', { sessionId: reopened.sessionId, data: 'recovered' }, { actor: 'local:a' }))
      .resolves.toMatchObject({ bytesWritten: 9 });
  });

  it('idempotencyKey 复用结果，参数不同则冲突', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const params = { sessionId: opened.sessionId, data: 'once' };
    await harness.gateway.invoke('serial.write', params, { actor: 'local:a', idempotencyKey: 'k1' });
    await harness.gateway.invoke('serial.write', params, { actor: 'local:a', idempotencyKey: 'k1' });
    expect(serialPorts.get('COM3')!.writes).toHaveLength(1);
    await expect(harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'other' }, { actor: 'local:a', idempotencyKey: 'k1' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('同一物理端口的并发写入返回 RESOURCE_BUSY，不同端口互不影响', async () => {
    const first = await openSerialSession(harness, 'local:a', 'COM3');
    const second = await openSerialSession(harness, 'local:a', 'COM_HID');
    const pending = harness.gateway.invoke('serial.write', { sessionId: first.sessionId, data: 'a' }, { actor: 'local:a', requestId: 'write-1' });
    const blockedWrite = harness.gateway.invoke('serial.write', { sessionId: first.sessionId, data: 'b' }, { actor: 'local:a', requestId: 'write-2' });
    const blockedClose = harness.gateway.invoke('session.close', { sessionId: first.sessionId }, { actor: 'local:a', requestId: 'close-during-write' });
    await expect(blockedWrite)
      .rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    await expect(blockedClose)
      .rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    await expect(harness.gateway.invoke('serial.write', { sessionId: second.sessionId, data: 'c' }, { actor: 'local:a' }))
      .resolves.toMatchObject({ bytesWritten: 1 });
    await pending;
  });

  it('落后于 oldestCursor 的读取返回 overflow 证据', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const initial = await harness.gateway.invoke('serial.read', { sessionId: opened.sessionId, source: 'rx' }, { actor: 'local:a' }) as { oldestCursor: string };
    for (let index = 0; index < 80; index++) serialPorts.get('COM3')!.emitData('x'.repeat(1024));
    const stale = await harness.gateway.invoke('serial.read', {
      sessionId: opened.sessionId,
      cursor: initial.oldestCursor,
      source: 'rx',
    }, { actor: 'local:a' }) as { overflow: boolean; nextCursor: string; oldestCursor: string };
    expect(stale.overflow).toBe(true);
    expect(stale.oldestCursor).not.toBe(initial.oldestCursor);
    expect(stale.nextCursor).not.toBe(stale.oldestCursor);
  });

  it('stream 用 credit 控制发送，并按序发送元数据和二进制帧', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    serialPorts.get('COM3')!.emitData('before\n');
    const stream = await harness.gateway.invoke('stream.open', {
      sessionId: opened.sessionId,
      source: 'rx',
      credits: 1,
    }, { actor: 'local:a' }) as { streamId: string; credits: number; oldestCursor: string };
    expect(stream.credits).toBe(1);

    const sink = createStreamSink();
    harness.gateway.attachStream(stream.streamId, 'local:a', sink.sink);
    serialPorts.get('COM3')!.emitData('first\n');
    serialPorts.get('COM3')!.emitData('second\n');
    expect(sink.frames).toHaveLength(1);
    expect(sink.frames[0].payload.toString('utf8')).toBe('first\n');
    expect(sink.events[0]).toMatchObject({ streamId: stream.streamId, sequence: 1, direction: 'rx', byteLength: 6 });
    expect(sink.events[0].cursor).toContain(':');

    const credit = await harness.gateway.invoke('stream.credit', { streamId: stream.streamId, credits: 5 }, { actor: 'local:a' }) as {
      credits: number;
      queuedBytes: number;
      droppedBytes: number;
    };
    // 补额度后排空队列，回报剩余额度和丢弃字节证据。
    expect(credit).toMatchObject({ credits: 4, queuedBytes: 0, droppedBytes: 0 });
    expect(sink.frames.map(frame => frame.payload.toString('utf8'))).toEqual(['first\n', 'second\n']);
    expect(sink.frames.map(frame => frame.sequence)).toEqual([1, 2]);

    await expect(harness.gateway.invoke('stream.credit', { streamId: stream.streamId, credits: 1 }, { actor: 'local:b' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await harness.gateway.invoke('stream.close', { streamId: stream.streamId }, { actor: 'local:a' });
    await expect(harness.gateway.invoke('stream.credit', { streamId: stream.streamId, credits: 1 }, { actor: 'local:a' }))
      .rejects.toMatchObject({ code: 'STREAM_NOT_FOUND' });
  });

  it('串口大块输出分片，每片游标准确，恢复额度后原始字节不变', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const stream = harness.gateway.broker.openSerialStream({ sessionId: opened.sessionId, actor: 'local:a', source: 'rx', credits: 1 });
    const sink = createStreamSink();
    harness.gateway.attachStream(stream.streamId, 'local:a', sink.sink);
    const data = Buffer.alloc(MAX_SERIAL_FRAME_BYTES * 2 + 13, 0xff);
    serialPorts.get('COM3')!.emitBytes(data);
    expect(sink.frames).toHaveLength(1);
    expect(sink.frames[0].payload.length).toBe(MAX_SERIAL_FRAME_BYTES);
    expect(Number(String(sink.events[0].cursor).split(':')[1])).toBe(MAX_SERIAL_FRAME_BYTES);
    const replay = harness.gateway.broker.openSerialStream({ sessionId: opened.sessionId, actor: 'local:a', source: 'rx', cursor: String(sink.events[0].cursor) });
    const replaySink = createStreamSink();
    harness.gateway.attachStream(replay.streamId, 'local:a', replaySink.sink);
    expect(Buffer.concat(replaySink.frames.map(frame => frame.payload))).toEqual(data.subarray(MAX_SERIAL_FRAME_BYTES));
    harness.gateway.broker.creditStream(stream.streamId, 'local:a', 3);
    expect(Buffer.concat(sink.frames.map(frame => frame.payload))).toEqual(data);
    expect(sink.events.map(event => Number(String(event.cursor).split(':')[1]))).toEqual([MAX_SERIAL_FRAME_BYTES, MAX_SERIAL_FRAME_BYTES * 2, data.length]);
  });

  it.each(['碎片', '大块'])('慢客户端的串口%s队列有界，缺口合并报告，恢复后只发送最新数据', async mode => {
    const opened = await openSerialSession(harness, 'local:a');
    const stream = harness.gateway.broker.openSerialStream({ sessionId: opened.sessionId, actor: 'local:a', source: 'rx', credits: 1 });
    const sink = createStreamSink();
    const overflow = vi.fn();
    let allowed = false;
    harness.gateway.attachStream(stream.streamId, 'local:a', { ...sink.sink, canSend: () => allowed, overflow });
    const chunk = Buffer.alloc(mode === '碎片' ? 1 : MAX_SERIAL_FRAME_BYTES, 0x78);
    const count = mode === '碎片' ? 10_000 : 100;
    for (let index = 0; index < count; index++) serialPorts.get('COM3')!.emitBytes(chunk);
    const retainedFrames = Math.min(MAX_SERIAL_STREAM_QUEUE_FRAMES, Math.floor(MAX_SERIAL_STREAM_QUEUE_BYTES / chunk.length));
    const retainedBytes = retainedFrames * chunk.length;
    expect(harness.gateway.broker.creditStream(stream.streamId, 'local:a', 1000)).toMatchObject({
      queuedBytes: retainedBytes, droppedBytes: count * chunk.length - retainedBytes,
    });
    expect(sink.frames).toHaveLength(0);
    expect(overflow).not.toHaveBeenCalled();
    allowed = true;
    harness.gateway.flushStream(stream.streamId, 'local:a');
    expect(overflow).toHaveBeenCalledTimes(1);
    expect(overflow).toHaveBeenCalledWith(expect.objectContaining({
      droppedBytes: count * chunk.length - retainedBytes, nextSequence: count - retainedFrames + 1,
    }));
    expect(sink.frames).toHaveLength(retainedFrames);
    expect(sink.frames.at(-1)!.sequence).toBe(count);
    expect(Buffer.concat(sink.frames.map(frame => frame.payload))).toEqual(Buffer.alloc(retainedBytes, 0x78));
    serialPorts.get('COM3')!.emitData('latest');
    expect(sink.frames.at(-1)!.payload.toString()).toBe('latest');
    await expect(harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'still works' }, { actor: 'local:a' })).resolves.toMatchObject({ bytesWritten: 11 });
  });

  it('消费完全停顿时缺口通知也不绕过额度，恢复消费才合并报告', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const stream = harness.gateway.broker.openSerialStream({ sessionId: opened.sessionId, actor: 'local:a', source: 'rx', credits: 1 });
    const sink = createStreamSink();
    const overflow = vi.fn();
    harness.gateway.attachStream(stream.streamId, 'local:a', { ...sink.sink, overflow });
    for (let index = 0; index < 10_000; index++) {
      serialPorts.get('COM3')!.emitData('x');
      if (index % 100 === 0) harness.gateway.flushStream(stream.streamId, 'local:a');
    }
    expect(sink.frames).toHaveLength(1);
    expect(overflow).not.toHaveBeenCalled();
    harness.gateway.broker.creditStream(stream.streamId, 'local:a', 1);
    expect(overflow).toHaveBeenCalledTimes(1);
    expect(overflow).toHaveBeenCalledWith(expect.objectContaining({ totalDroppedBytes: 10_000 - 1 - MAX_SERIAL_STREAM_QUEUE_FRAMES }));
    expect(sink.frames).toHaveLength(2);
  });

  it('按游标重连续传回放缓冲字节，并给出 overflow 证据', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const sink = createStreamSink();
    serialPorts.get('COM3')!.emitData('hello ');
    const read = await harness.gateway.invoke('serial.read', { sessionId: opened.sessionId, source: 'rx' }, { actor: 'local:a' }) as { oldestCursor: string };
    serialPorts.get('COM3')!.emitData('world');
    const stream = await harness.gateway.invoke('stream.open', {
      sessionId: opened.sessionId,
      source: 'rx',
      cursor: read.oldestCursor,
    }, { actor: 'local:a' }) as { streamId: string; overflow: boolean };
    harness.gateway.attachStream(stream.streamId, 'local:a', sink.sink);
    expect(Buffer.concat(sink.frames.map(frame => frame.payload)).toString('utf8')).toBe('hello world');
    expect(stream.overflow).toBe(false);
  });

  it('网络未排空时暂停发送，队列溢出主动给出缺口事件', () => {
    const stream = harness.gateway.broker.openVideoStream('camera', 'local:a', 100);
    let allowed = false;
    const frames: Buffer[] = [];
    const overflows: Array<{ droppedBytes: number; nextSequence: number }> = [];
    harness.gateway.attachStream(stream.streamId, 'local:a', {
      canSend: () => allowed,
      event: () => {},
      frame: frame => frames.push(frame.payload),
      overflow: meta => overflows.push(meta),
    });
    const first = Buffer.alloc(2 * 1024 * 1024, 1);
    const second = Buffer.alloc(2 * 1024 * 1024, 2);
    const third = Buffer.alloc(2 * 1024 * 1024, 3);
    harness.gateway.broker.deliverVideoFrame(stream.streamId, first, 'frame-1');
    harness.gateway.broker.deliverVideoFrame(stream.streamId, second, 'frame-2');
    harness.gateway.broker.deliverVideoFrame(stream.streamId, third, 'frame-3');
    expect(frames).toHaveLength(0);
    expect(overflows.length).toBeGreaterThan(0);
    expect(overflows.at(-1)!).toMatchObject({ droppedBytes: first.length, nextSequence: 2 });
    allowed = true;
    harness.gateway.flushStream(stream.streamId, 'local:a');
    expect(frames).toHaveLength(2);
    expect(frames[0].equals(second)).toBe(true);
    expect(frames[1].equals(third)).toBe(true);
  });

  it('超过 256 KiB 的 JPEG 必须作为完整视频帧发送，每张图片消耗一个 credit', () => {
    const stream = harness.gateway.broker.openVideoStream('camera', 'local:a', 1);
    const sink = createStreamSink();
    harness.gateway.attachStream(stream.streamId, 'local:a', sink.sink);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(300 * 1024), Buffer.from([0xff, 0xd9])]);
    harness.gateway.broker.deliverVideoFrame(stream.streamId, jpeg, 'frame-1');
    harness.gateway.broker.deliverVideoFrame(stream.streamId, jpeg, 'frame-2');
    expect(sink.frames).toHaveLength(1);
    expect(sink.frames[0].payload.length).toBe(jpeg.length);
    expect(sink.frames[0].payload.equals(jpeg)).toBe(true);
    harness.gateway.broker.creditStream(stream.streamId, 'local:a', 1);
    expect(sink.frames).toHaveLength(2);
    expect(sink.frames[1]).toMatchObject({ sequence: 2, direction: 'video' });
    expect(sink.frames[1].payload.equals(jpeg)).toBe(true);
  });

  it('超过设备帧上限的视频整帧丢弃，下一张正常图片仍可发送', () => {
    const stream = harness.gateway.broker.openVideoStream('camera', 'local:a', 1);
    const sink = createStreamSink();
    const overflow = vi.fn();
    harness.gateway.attachStream(stream.streamId, 'local:a', { ...sink.sink, overflow });
    const oversized = Buffer.alloc(MAX_DEVICE_FRAME_BYTES + 1);
    expect(harness.gateway.broker.deliverVideoFrame(stream.streamId, oversized, 'frame-1')).toBe(false);
    expect(sink.frames).toHaveLength(0);
    expect(overflow).toHaveBeenCalledWith(expect.objectContaining({ droppedBytes: oversized.length, nextSequence: 2 }));
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    harness.gateway.broker.deliverVideoFrame(stream.streamId, jpeg, 'frame-2');
    expect(sink.frames).toEqual([{ sequence: 2, direction: 'video', payload: jpeg }]);
  });

  it('stream 回放保留原始字节与收发方向', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const session = harness.manager.getSession('COM3')!;
    const cursor = session.formatCursor(session.cursor());
    serialPorts.get('COM3')!.emitBytes(Buffer.from([0xff, 0x00]));
    await harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: '41', encoding: 'hex' }, { actor: 'local:a' });
    const stream = await harness.gateway.invoke('stream.open', { sessionId: opened.sessionId, source: 'all', cursor }, { actor: 'local:a' }) as { streamId: string };
    const sink = createStreamSink();
    harness.gateway.attachStream(stream.streamId, 'local:a', sink.sink);
    expect(sink.frames.map(frame => frame.direction)).toEqual(['rx', 'tx']);
    expect(sink.frames.map(frame => frame.payload)).toEqual([Buffer.from([0xff, 0x00]), Buffer.from([0x41])]);
  });

  it('串口断开后 generation 递增，旧 stream 和旧 session 失效', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const stream = await harness.gateway.invoke('stream.open', { sessionId: opened.sessionId, source: 'all' }, { actor: 'local:a' }) as { streamId: string };
    const sink = createStreamSink();
    harness.gateway.attachStream(stream.streamId, 'local:a', sink.sink);

    serialPorts.get('COM3')!.closePort();
    await new Promise(resolve => setTimeout(resolve, 10));

    const inspected = await harness.gateway.invoke('session.inspect', { sessionId: opened.sessionId }, { actor: 'local:a' }) as { generation: number; status: string };
    expect(inspected.generation).toBe(2);
    expect(inspected.status).toBe('disconnected');
    await expect(harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'x' }, { actor: 'local:a' }))
      .rejects.toMatchObject({ code: 'SESSION_DISCONNECTED' });
    await expect(harness.gateway.invoke('stream.credit', { streamId: stream.streamId, credits: 1 }, { actor: 'local:a' }))
      .rejects.toMatchObject({ code: 'STREAM_NOT_FOUND' });

    const reopened = await openSerialSession(harness, 'local:a');
    expect(reopened.generation).toBe(3);
    expect(reopened.sessionId).toBe(opened.sessionId);
  });

  it('配置类方法走同一 registry，并校验 HID 与正则参数', async () => {
    await expect(harness.gateway.invoke('config.serialProfile.set', { port: 'COM3', defaultPromptPattern: '(' }, { actor: 'local:a' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const profile = await harness.gateway.invoke('config.serialProfile.set', {
      port: 'COM3',
      defaultLineEnding: 'crlf',
    }, { actor: 'local:a' }) as { profile: { defaultLineEnding: string } };
    expect(profile.profile.defaultLineEnding).toBe('crlf');
    const read = await harness.gateway.invoke('config.serialProfile.get', { port: 'COM3' }, { actor: 'local:a' }) as { profile: { defaultLineEnding: string } };
    expect(read.profile.defaultLineEnding).toBe('crlf');

    await harness.gateway.invoke('config.commands.set', { commands: [{ id: '1', name: 'boot', type: 'macro', steps: [{ data: 'boot', delay: 0 }] }] }, { actor: 'local:a' });
    const commands = await harness.gateway.invoke('config.commands.get', {}, { actor: 'local:a' }) as { commands: unknown[] };
    expect(commands.commands).toHaveLength(1);

    await expect(harness.gateway.invoke('hid.keyboard.press', { key: 'a' }, { actor: 'local:a' }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(harness.gateway.invoke('video.list', {}, { actor: 'local:a' }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('hid 配置后键鼠动作写入服务端配置端口，且不接受调用方指定 port', async () => {
    await harness.config.writeHidConfig({
      keyboard: { port: 'COM3', baudRate: 9600, driver: 'ch9329' },
      mouse: { port: 'COM3', baudRate: 9600, driver: 'ch9329' },
    });
    const press = await harness.gateway.invoke('hid.keyboard.press', { key: 'enter' }, { actor: 'local:a' }) as { port: string; bytesWritten: number };
    expect(press.port).toBe('COM3');
    expect(press.bytesWritten).toBeGreaterThan(0);
    await expect(harness.gateway.invoke('hid.keyboard.press', { key: 'a', port: 'COM9' }, { actor: 'local:a' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('system.history 记录 canonical method 与 resource 租约', async () => {
    await harness.gateway.invoke('port.list', {}, { actor: 'local:a', requestId: 'req-history', traceId: 'trace-history' });
    const history = await harness.gateway.invoke('system.history', { limit: 10 }, { actor: 'local:a' }) as {
      events: Array<{ method: string; requestId: string; phase: string }>;
    };
    const entries = history.events.filter(event => event.requestId === 'req-history');
    expect(entries.map(entry => entry.phase)).toEqual(['started', 'finished']);
    expect(entries.every(entry => entry.method === 'port.list')).toBe(true);

    const opened = await openSerialSession(harness, 'local:a');
    const health = await harness.gateway.invoke('system.health', {}, { actor: 'local:a' }) as {
      sessions: Array<{ sessionId: string; mode?: string }>;
      leases: unknown[];
    };
    expect(health.sessions.find(session => session.sessionId === opened.sessionId)?.mode).toBe('owner');
    expect(Array.isArray(health.leases)).toBe(true);
  });

  it('释放连接后 stream 不再接收数据', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const stream = await harness.gateway.invoke('stream.open', { sessionId: opened.sessionId, source: 'rx' }, { actor: 'local:a' }) as { streamId: string };
    const sink = createStreamSink();
    harness.gateway.attachStream(stream.streamId, 'local:a', sink.sink);
    serialPorts.get('COM3')!.emitData('one\n');
    harness.gateway.releaseStream(stream.streamId);
    serialPorts.get('COM3')!.emitData('two\n');
    expect(sink.frames).toHaveLength(1);
    expect(harness.gateway.getStream(stream.streamId)).toBeUndefined();
  });
});

describe('RpcGateway 串口行为修复（issue 2026-09-29）', () => {
  let harness: GatewayHarness;

  beforeEach(async () => {
    serialPorts.clear();
    harness = await createGatewayHarness();
  });

  afterEach(async () => {
    await harness.close();
    vi.restoreAllMocks();
  });

  it('serial.write 默认不追加换行，显式 lineEnding 按规则补齐', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const plain = await harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'x' }, { actor: 'local:a' }) as { lineEnding: string; bytesWritten: number };
    expect(plain.lineEnding).toBe('none');
    expect(plain.bytesWritten).toBe(1);
    const withCr = await harness.gateway.invoke('serial.write', { sessionId: opened.sessionId, data: 'x', lineEnding: 'cr' }, { actor: 'local:a' }) as { bytesWritten: number };
    expect(withCr.bytesWritten).toBe(2);
    const writes = serialPorts.get('COM3')!.writes;
    expect(writes.at(-1)).toEqual(Buffer.from('x\r'));
  });

  it('terminal.exec 空命令 + lineEnding 只发送换行字节', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const result = await harness.gateway.invoke('terminal.exec', { sessionId: opened.sessionId, command: '', lineEnding: 'cr', timeoutMs: 300 }, { actor: 'local:a' }) as { bytesWritten: number; matched: boolean };
    expect(result.bytesWritten).toBe(1);
    expect(serialPorts.get('COM3')!.writes.at(-1)).toEqual(Buffer.from('\r'));
    // mock 端口不回显提示符，等待超时是预期路径，只验证载荷。
    expect(result.matched).toBe(false);
  });

  it('serial.wait 省略 cursor 时只匹配新数据，不再命中历史缓冲', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    serialPorts.get('COM3')!.emitData('sh> ');
    const stale = await harness.gateway.invoke('serial.wait', { sessionId: opened.sessionId, pattern: 'sh>', timeoutMs: 50 }, { actor: 'local:a' }) as { matched: boolean };
    expect(stale.matched).toBe(false);

    const waiting = harness.gateway.invoke('serial.wait', { sessionId: opened.sessionId, pattern: 'sh>', timeoutMs: 2000 }, { actor: 'local:a' }) as Promise<{ matched: boolean }>;
    await new Promise(resolve => setTimeout(resolve, 20));
    serialPorts.get('COM3')!.emitData('done sh> ');
    const fresh = await waiting;
    expect(fresh.matched).toBe(true);
  });

  it('session.open 开启光标查询自动应答，跨帧拆分的 ESC[6n 也能应答', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const state = await harness.gateway.invoke('session.open', { port: 'COM3', baudRate: 115200, answerCursorQuery: true }, { actor: 'local:a' }) as { answerCursorQuery?: boolean };
    expect(state.answerCursorQuery).toBe(true);
    const writes = serialPorts.get('COM3')!.writes;
    const before = writes.length;

    serialPorts.get('COM3')!.emitData('boot:\x1b[6n');
    await new Promise(resolve => setImmediate(resolve));
    expect(writes.at(-1)).toEqual(Buffer.from('\x1b[1;1R'));

    // 查询序列拆在两帧：先到 ESC[ 再到 6n。
    serialPorts.get('COM3')!.emitData('\x1b[');
    await new Promise(resolve => setImmediate(resolve));
    expect(writes.length).toBe(before + 1);
    serialPorts.get('COM3')!.emitData('6n');
    await new Promise(resolve => setImmediate(resolve));
    expect(writes.at(-1)).toEqual(Buffer.from('\x1b[1;1R'));
    expect(writes.length).toBe(before + 2);
  });

  it('terminal.exec 也能开启自动应答，且不开启时不应答', async () => {
    const opened = await openSerialSession(harness, 'local:a');
    const writes = serialPorts.get('COM3')!.writes;
    serialPorts.get('COM3')!.emitData('\x1b[6n');
    await new Promise(resolve => setImmediate(resolve));
    expect(writes.every(write => !write.includes('\x1b[1;1R'))).toBe(true);

    await harness.gateway.invoke('terminal.exec', { sessionId: opened.sessionId, command: 'noop', answerCursorQuery: true, timeoutMs: 300 }, { actor: 'local:a' });
    serialPorts.get('COM3')!.emitData('\x1b[6n');
    await new Promise(resolve => setImmediate(resolve));
    expect(writes.at(-1)).toEqual(Buffer.from('\x1b[1;1R'));
  });
});
