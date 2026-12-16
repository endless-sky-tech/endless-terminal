import { describe, it, expect } from 'vitest';
import { RingBuffer, CURSOR_SPACE_SIZE } from '../../src/terminal/serial/ring-buffer.js';
import { MAX_SERIAL_HISTORY_EVENTS } from '../../src/common/limits.js';

describe('RingBuffer', () => {
  it('持续碎片输出同时限制历史条数，跨多轮淘汰仍保留最新字节、方向和游标', () => {
    const buffer = new RingBuffer(64 * 1024);
    const count = 100_000;
    for (let index = 0; index < count; index++) buffer.push(Buffer.from([index % 256]), index % 2 ? 'tx' : 'rx');
    const read = buffer.readEventsSince(0);
    expect(read.overflow).toBe(true);
    expect(read.cursor).toBe(count);
    expect(buffer.oldest()).toBe(count - MAX_SERIAL_HISTORY_EVENTS);
    expect(read.events).toHaveLength(MAX_SERIAL_HISTORY_EVENTS);
    expect(Buffer.concat(read.events.map(event => event.data))).toEqual(
      Buffer.from(Array.from({ length: MAX_SERIAL_HISTORY_EVENTS }, (_, index) => (count - MAX_SERIAL_HISTORY_EVENTS + index) % 256)),
    );
    expect(buffer.readEventsSince(undefined, 'tx').events).toHaveLength(MAX_SERIAL_HISTORY_EVENTS / 2);
    buffer.clear();
    buffer.push(Buffer.from('recovered'));
    expect(buffer.readSince(0)).toEqual({ data: 'recovered', cursor: 9, overflow: false });
  });

  it('突发大块数据只复制保留的尾部，不把整块输入留在内存里', () => {
    const buffer = new RingBuffer(64 * 1024);
    const data = Buffer.alloc(8 * 1024 * 1024, 0x78);
    data.write('latest', data.length - 6);
    buffer.push(data);
    const read = buffer.readEventsSince(0);
    expect(read.overflow).toBe(true);
    expect(read.events).toHaveLength(1);
    expect(read.events[0].data.length).toBe(64 * 1024);
    expect(read.events[0].data.buffer.byteLength).toBe(64 * 1024);
    expect(read.events[0].data.subarray(-6).toString()).toBe('latest');
    expect(buffer.oldest()).toBe(data.length - 64 * 1024);
    data.fill(0);
    expect(buffer.read().endsWith('latest')).toBe(true);
  });

  it('累计超过 1 TiB 后继续接收，不因旧游标上限中断长期会话', () => {
    const buffer = new RingBuffer(64);
    (buffer as unknown as { totalBytes: number }).totalBytes = 2 ** 40;
    buffer.push(Buffer.from('still connected'));
    expect(buffer.readSince(2 ** 40)).toMatchObject({ data: 'still connected', overflow: false });
  });

  it('拒绝超前游标，不能静默回退或声明没有丢失数据', () => {
    for (const base of [0, CURSOR_SPACE_SIZE]) {
      const buffer = new RingBuffer(64, base);
      expect(() => buffer.readSince(base + 13)).toThrow('末尾');
      buffer.push(Buffer.from('hello'));
      expect(() => buffer.readSince(base + 13)).toThrow('末尾');
      expect(buffer.readSince(base + 5).data).toBe('');
    }
  });
  it('高位基数支持空数据、增量、溢出和清空，拒绝其他空间', () => {
    const buf = new RingBuffer(5, CURSOR_SPACE_SIZE);
    expect(buf.cursor()).toBe(CURSOR_SPACE_SIZE);
    expect(buf.readSince()).toEqual({ data: '', cursor: CURSOR_SPACE_SIZE, overflow: false });
    buf.push(Buffer.from('abcdef'));
    expect(buf.readSince(CURSOR_SPACE_SIZE)).toEqual({ data: 'bcdef', cursor: CURSOR_SPACE_SIZE + 6, overflow: true });
    expect(buf.readSince(CURSOR_SPACE_SIZE + 3).data).toBe('def');
    expect(() => buf.readSince(0)).toThrow();
    expect(() => buf.readSince(2 * CURSOR_SPACE_SIZE)).toThrow();
    buf.clear();
    expect(buf.cursor()).toBe(CURSOR_SPACE_SIZE);
  });

  it('写入越过游标空间边界前拒绝整段数据', () => {
    const buf = new RingBuffer(5);
    (buf as unknown as { totalBytes: number }).totalBytes = CURSOR_SPACE_SIZE - 2;
    expect(() => buf.push(Buffer.from('ab'))).toThrow('游标空间');
    expect(buf.cursor()).toBe(CURSOR_SPACE_SIZE - 2);
    expect(buf.read()).toBe('');
  });
  it('stores and reads data', () => {
    const buf = new RingBuffer(1024);
    buf.push(Buffer.from('hello'));
    expect(buf.read()).toBe('hello');
  });

  it('drops old data when exceeding capacity', () => {
    const buf = new RingBuffer(10);
    buf.push(Buffer.from('1234567890'));
    buf.push(Buffer.from('AB'));
    const data = buf.read();
    expect(data).toBe('34567890AB');
  });

  it('reads last N lines', () => {
    const buf = new RingBuffer(1024);
    buf.push(Buffer.from('line1\nline2\nline3\n'));
    expect(buf.read(2)).toBe('line2\nline3\n');
  });

  it('returns empty string when empty', () => {
    const buf = new RingBuffer(1024);
    expect(buf.read()).toBe('');
  });

  it('clears buffer', () => {
    const buf = new RingBuffer(1024);
    buf.push(Buffer.from('hello'));
    buf.clear();
    expect(buf.read()).toBe('');
  });

  it('reads only data written after a cursor', () => {
    const buf = new RingBuffer(1024);
    buf.push(Buffer.from('boot'));
    const cursor = buf.cursor();
    buf.push(Buffer.from(' ready'));

    expect(buf.readSince(cursor)).toEqual({
      data: ' ready',
      cursor: 10,
      overflow: false,
    });
  });

  it('reports overflow when a cursor is older than retained data', () => {
    const buf = new RingBuffer(5);
    buf.push(Buffer.from('12345'));
    const oldCursor = 0;
    buf.push(Buffer.from('6789'));

    expect(buf.readSince(oldCursor)).toEqual({
      data: '56789',
      cursor: 9,
      overflow: true,
    });
  });

  it('方向过滤共用游标，并原样回放非 UTF-8 字节', () => {
    const buf = new RingBuffer(16);
    buf.push(Buffer.from([0xff, 0x00]), 'rx');
    buf.push(Buffer.from([0x41]), 'tx');
    const read = buf.readEventsSince(0, 'rx');
    expect(read.cursor).toBe(3);
    expect(read.events).toHaveLength(1);
    expect(read.events[0].data).toEqual(Buffer.from([0xff, 0x00]));
    expect(read.events[0]).toMatchObject({ direction: 'rx', cursor: 2 });
    expect(buf.readEventsSince(0, 'tx').events[0]).toMatchObject({ direction: 'tx', cursor: 3 });
  });
});
