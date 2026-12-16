import { MAX_SERIAL_HISTORY_EVENTS } from '../../common/limits.js';

export interface RingBufferReadResult {
  data: string;
  cursor: number;
  overflow: boolean;
}

export interface RingBufferByteEvent {
  direction: 'rx' | 'tx';
  data: Buffer;
  cursor: number;
}

export interface RingBufferEventReadResult {
  events: RingBufferByteEvent[];
  cursor: number;
  overflow: boolean;
}

export const CURSOR_SPACE_SIZE = 2 ** 48;

export class SerialCursorError extends Error {}

export function tailLines(text: string, lines?: number): string {
  if (!lines || !text) return text;
  const parts = text.split('\n');
  if (text.endsWith('\n')) parts.pop();
  return parts.slice(-lines).join('\n') + (text.endsWith('\n') ? '\n' : '');
}

interface RetainedEvent {
  start: number;
  end: number;
  direction: 'rx' | 'tx';
  data: Buffer;
}

/** 按原始字节维护一条事件时间线；方向只影响读取过滤，不改变游标空间。 */
export class RingBuffer {
  private events: Array<RetainedEvent | undefined> = [];
  private head = 0;
  private retainedBytes = 0;
  private totalBytes = 0;

  constructor(private capacity: number, private cursorBase = 0) {}

  push(data: Buffer, direction: 'rx' | 'tx' = 'rx'): void {
    this.assertWritable(data.length);
    if (data.length === 0) return;
    const start = this.cursor();
    this.totalBytes += data.length;
    // 只复制需要保留的尾部，不能让小切片继续引用整块突发数据。
    const retained = Buffer.from(data.subarray(Math.max(0, data.length - this.capacity)));
    this.events.push({ start: start + data.length - retained.length, end: this.cursor(), direction, data: retained });
    this.retainedBytes += retained.length;
    while (this.retainedBytes > this.capacity || this.events.length - this.head > MAX_SERIAL_HISTORY_EVENTS) {
      const first = this.events[this.head]!;
      if (this.events.length - this.head > MAX_SERIAL_HISTORY_EVENTS) {
        this.retainedBytes -= first.data.length;
        this.events[this.head++] = undefined;
        continue;
      }
      const remove = Math.min(first.data.length, this.retainedBytes - this.capacity);
      if (remove === first.data.length) this.events[this.head++] = undefined;
      else {
        first.data = first.data.subarray(remove);
        first.start += remove;
      }
      this.retainedBytes -= remove;
    }
    // 淘汰时只移动头指针，定期压缩索引；释放掉的对象不等待压缩才回收。
    if (this.head >= MAX_SERIAL_HISTORY_EVENTS) {
      this.events = this.events.slice(this.head);
      this.head = 0;
    }
  }

  cursor(): number { return this.cursorBase + this.totalBytes; }

  oldest(): number { return this.cursor() - this.retainedBytes; }

  assertWritable(bytes: number): void {
    if (this.totalBytes + bytes >= CURSOR_SPACE_SIZE) throw new Error('游标空间已用尽，请重新连接串口。');
  }

  readEventsSince(cursor?: number, source: 'all' | 'rx' | 'tx' = 'all'): RingBufferEventReadResult {
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < this.cursorBase || cursor >= this.cursorBase + CURSOR_SPACE_SIZE)) {
      throw new SerialCursorError('游标不属于当前缓冲区，请重新读取游标。');
    }
    const requested = cursor ?? this.oldest();
    if (requested > this.cursor()) throw new SerialCursorError('游标超出当前数据末尾，请省略 cursor 重新读取。');
    const bounded = Math.max(requested, this.oldest());
    const events: RingBufferByteEvent[] = [];
    for (let index = this.head; index < this.events.length; index++) {
      const event = this.events[index]!;
      if (event.end <= bounded || (source !== 'all' && source !== event.direction)) continue;
      const offset = Math.max(0, bounded - event.start);
      events.push({ direction: event.direction, data: event.data.subarray(offset), cursor: event.end });
    }
    return { events, cursor: this.cursor(), overflow: requested < this.oldest() };
  }

  readBytesSince(cursor?: number, source: 'all' | 'rx' | 'tx' = 'all'): { data: Buffer; cursor: number; overflow: boolean } {
    const result = this.readEventsSince(cursor, source);
    return { data: Buffer.concat(result.events.map(event => event.data)), cursor: result.cursor, overflow: result.overflow };
  }

  readSince(cursor?: number, source: 'all' | 'rx' | 'tx' = 'all'): RingBufferReadResult {
    const result = this.readBytesSince(cursor, source);
    return { data: result.data.toString('utf8'), cursor: result.cursor, overflow: result.overflow };
  }

  read(lines?: number, source: 'all' | 'rx' | 'tx' = 'all'): string {
    return tailLines(this.readSince(undefined, source).data, lines);
  }

  clear(): void {
    this.events = [];
    this.head = 0;
    this.retainedBytes = 0;
    this.totalBytes = 0;
  }
}
