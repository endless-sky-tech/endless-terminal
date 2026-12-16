import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SerialPortMock } from 'serialport';
import { SerialSession } from '../../src/terminal/serial/session.js';
import { CURSOR_SPACE_SIZE } from '../../src/terminal/serial/ring-buffer.js';

vi.mock('serialport', async importOriginal => {
  const original = await importOriginal<typeof import('serialport')>();
  return { ...original, SerialPort: original.SerialPortMock };
});

describe('串口关闭与写入生命周期（真实流实现、mock binding）', () => {
  let session: SerialSession;
  let port: SerialPortMock;
  beforeEach(async () => {
    SerialPortMock.binding.reset();
    SerialPortMock.binding.createPort('/dev/lifecycle');
    session = new SerialSession({ port: '/dev/lifecycle', baudRate: 115200 });
    await session.open();
    port = (session as unknown as { port: SerialPortMock }).port;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await session.close();
  });

  it('close 调用立即阻止并发写，幂等关闭不会留下等待 open 的写请求', async () => {
    const close = session.close();
    expect(session.status).toBe('disconnected');
    expect(session.close()).toBe(close);
    await expect(session.writeBytes(Buffer.from('x'))).rejects.toThrow('not connected');
    expect(port.listenerCount('open')).toBe(0);
    await close;
  });

  it('关闭时结束驱动尚未回调的写入与等待，迟到的写回调不能改变结果', async () => {
    let callback: ((error?: Error | null) => void) | undefined;
    vi.spyOn(port, 'write').mockImplementation((_data, cb) => {
      callback = cb as typeof callback;
      return true;
    });
    const write = session.writeBytes(Buffer.from('x'));
    const rejected = expect(write).rejects.toThrow('closed before write completed');
    const wait = session.waitFor('never', { timeoutMs: 60000, source: 'rx' });
    await session.close();
    await rejected;
    expect((await wait).matched).toBe(false);
    callback?.(null);
  });

  it('驱动仅报告 error 时也断开会话、结束等待并释放端口', async () => {
    const waiting = session.waitFor('never', { timeoutMs: 60000 });
    port.emit('error', new Error('Serial driver failure'));
    expect(session.status).toBe('disconnected');
    expect(session.lastError).toBe('Serial driver failure');
    expect((await waiting).matched).toBe(false);
    await session.close();
    expect(port.isOpen).toBe(false);
    expect(session.lastError).toBe('Serial driver failure');
  });

  it('大量串口输出只保留有界内存历史，后续收发和关闭继续工作', async () => {
    const internals = session as unknown as { onData(data: Buffer): void };
    internals.onData(Buffer.alloc(800 * 1024));
    expect(session.lastError).toBeUndefined();
    expect(Buffer.byteLength(session.read())).toBeLessThanOrEqual(64 * 1024);
    expect(session.status).toBe('connected');
    await expect(session.writeBytes(Buffer.from('still works'))).resolves.toBe(11);
    internals.onData(Buffer.from('response after burst'));
    expect(session.read()).toContain('response after burst');
    await session.close();
    expect(port.isOpen).toBe(false);
  });

  it('已经取消的写入不进入驱动，也不关闭正常串口', async () => {
    const controller = new AbortController();
    controller.abort();
    const write = vi.spyOn(port, 'write');
    await expect(session.writeBytes(Buffer.from('not sent'), controller.signal)).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
    expect(write).not.toHaveBeenCalled();
    expect(session.status).toBe('connected');
  });

  it('游标耗尽触发自动关闭时，剩余空间也不能放行新的小写入', async () => {
    const internals = session as unknown as { buffer: { totalBytes: number }; onData(data: Buffer): void };
    internals.buffer.totalBytes = CURSOR_SPACE_SIZE - 2;
    internals.onData(Buffer.alloc(3));
    expect(session.status).toBe('disconnected');
    await expect(session.writeBytes(Buffer.from('x'))).rejects.toThrow('not connected');
    expect(port.listenerCount('open')).toBe(0);
    await session.close();
  });

  it('自动关闭失败通过状态订阅报告且写入口保持关闭，可再次尝试释放驱动', async () => {
    const events: Array<{ status: string; reason?: string }> = [];
    session.addStatusListener((status, reason) => events.push({ status, reason }));
    vi.spyOn(port, 'close').mockImplementationOnce(callback => { queueMicrotask(() => callback?.(new Error('模拟关闭失败'))); });
    const internals = session as unknown as { buffer: { totalBytes: number }; onData(data: Buffer): void };
    internals.buffer.totalBytes = CURSOR_SPACE_SIZE - 2;
    internals.onData(Buffer.alloc(3));
    await vi.waitFor(() => expect(events.some(event => event.status === 'disconnected' && event.reason === '模拟关闭失败')).toBe(true));
    await expect(session.writeBytes(Buffer.from('x'))).rejects.toThrow('not connected');
    await session.close();
    expect(port.isOpen).toBe(false);
  });
});
