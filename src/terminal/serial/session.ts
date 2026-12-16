import { randomUUID } from 'node:crypto';
import { RingBuffer, CURSOR_SPACE_SIZE, SerialCursorError } from './ring-buffer.js';
import { DeviceError } from '../../common/device/protocol.js';
import { MAX_SERIAL_HISTORY_BYTES } from '../../common/limits.js';
import type { RingBufferReadResult, RingBufferEventReadResult } from './ring-buffer.js';
import type { SerialConfig, SerialWaitResult, SerialSource } from './types.js';
import type { SerialPort } from 'serialport';

interface SerialWaiter {
  pattern: string;
  regex: RegExp;
  cursor: number | undefined;
  startedAt: number;
  source: 'all' | 'rx';
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: SerialWaitResult) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export type SerialDataDirection = 'rx' | 'tx';
export type SerialDataListener = (event: {
  direction: SerialDataDirection;
  data: Buffer;
  cursor: number;
}) => void;

export type SerialStatus = 'connected' | 'disconnected';
export type SerialStatusListener = (status: SerialStatus, reason?: string) => void;

/** 设备行编辑 shell（如 linenoise）的 ESC[6n 光标位置查询。 */
const CURSOR_QUERY = Buffer.from('\x1b[6n');
/** 固定应答第 1 行第 1 列；与 Web 终端 xterm.js 的应答路径一致，走正常 TX 记录。 */
const CURSOR_QUERY_REPLY = Buffer.from('\x1b[1;1R');

export class SerialSession {
  private port: SerialPort | null = null;
  private buffer = new RingBuffer(MAX_SERIAL_HISTORY_BYTES);
  private waiters = new Set<SerialWaiter>();
  private dataListeners = new Set<SerialDataListener>();
  private statusListeners = new Set<SerialStatusListener>();
  private readonly cursorId = randomUUID();
  private closing: Promise<void> | null = null;
  private pendingWrites = new Set<(error: Error) => void>();
  /** 跨帧残留的可能是 ESC[6n 前缀的字节。 */
  private cursorQueryRemainder = Buffer.alloc(0);
  public status: 'connected' | 'disconnected' = 'disconnected';
  /** 收到 ESC[6n 时自动回 ESC[1;1R；无 GUI 终端的 CLI/自动化场景使用。 */
  public answerCursorQuery = false;
  public connectedAt?: string;
  public disconnectedAt?: string;
  public lastError?: string;

  addDataListener(listener: SerialDataListener): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  addStatusListener(listener: SerialStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  constructor(
    public readonly config: SerialConfig,
  ) {
    this.answerCursorQuery = config.answerCursorQuery === true;
  }

  async open(): Promise<void> {
    const { SerialPort } = await import('serialport');
    this.port = new SerialPort({
      path: this.config.port,
      baudRate: this.config.baudRate,
      dataBits: this.config.dataBits ?? 8,
      stopBits: this.config.stopBits ?? 1,
      parity: this.config.parity ?? 'none',
      autoOpen: false,
    });

    await new Promise<void>((resolve, reject) => {
      this.port!.open((err) => (err ? reject(err) : resolve()));
    });

    this.status = 'connected';
    this.connectedAt = new Date().toISOString();
    this.disconnectedAt = undefined;
    this.lastError = undefined;
    this.port.on('data', (data: Buffer) => this.onData(data));
    this.port.on('close', (error?: Error) => {
      this.markDisconnected(error?.message ?? this.lastError ?? '串口连接已关闭。');
    });
    this.port.on('error', (err) => {
      this.disconnectWithError(err);
    });
  }

  private onData(data: Buffer): void {
    if (this.status !== 'connected') return;
    try {
      this.buffer.assertWritable(data.length);
    } catch (err) {
      // 游标空间耗尽：拒绝写入并关闭连接，关闭失败也要让订阅者看到原因。
      this.lastError = (err as Error).message;
      void this.close().catch(error => {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.emitStatus('disconnected', this.lastError);
      });
      return;
    }
    this.buffer.push(data, 'rx');
    this.emitData({ direction: 'rx', data, cursor: this.buffer.cursor() });
    this.answerPendingCursorQuery(data);
    this.notifyWaiters();
  }

  /** 检测 RX 中的光标查询并自动应答；查询序列可能被拆在多帧里。 */
  private answerPendingCursorQuery(data: Buffer): void {
    if (!this.answerCursorQuery) { this.cursorQueryRemainder = Buffer.alloc(0); return; }
    const chunk = Buffer.concat([this.cursorQueryRemainder, data]);
    this.cursorQueryRemainder = Buffer.alloc(0);
    let queries = 0;
    let index = chunk.indexOf(CURSOR_QUERY);
    while (index !== -1) {
      queries += 1;
      index = chunk.indexOf(CURSOR_QUERY, index + CURSOR_QUERY.length);
    }
    // 尾部不足 4 字节且恰好是查询序列前缀时留到下一帧再判定。
    for (let length = Math.min(CURSOR_QUERY.length - 1, chunk.length); length > 0; length--) {
      if (chunk.subarray(chunk.length - length).equals(CURSOR_QUERY.subarray(0, length))) {
        this.cursorQueryRemainder = Buffer.from(chunk.subarray(chunk.length - length));
        break;
      }
    }
    if (queries > 0) {
      const reply = Buffer.concat(Array<Buffer>(queries).fill(CURSOR_QUERY_REPLY));
      // 走正常写路径：tx 事件计入缓冲，watch/日志与 GUI 都能看到应答；端口关闭等失败静默忽略。
      void this.writeBytes(reply).catch(() => { /* 断开后的应答失败无需处理 */ });
    }
  }

  async write(data: string): Promise<number> {
    return this.writeBytes(Buffer.from(data, 'utf-8'));
  }

  async writeBytes(data: Buffer, signal?: AbortSignal): Promise<number> {
    if (signal?.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Serial write cancelled.', 499);
    const port = this.port;
    if (!port?.isOpen || this.status !== 'connected' || this.closing) {
      throw new Error(`Port ${this.config.port} is not connected`);
    }
    const buf = Buffer.from(data);
    this.buffer.push(buf, 'tx');
    this.emitData({ direction: 'tx', data: buf, cursor: this.buffer.cursor() });
    return new Promise((resolve, reject) => {
      const fail = (error: Error) => {
        this.pendingWrites.delete(fail);
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      };
      const onAbort = () => {
        const error = new DeviceError('OPERATION_CANCELLED', 'Serial write cancelled before driver completion; reconnect the port.', 499);
        // 驱动未确认的写入不能留在原端口继续执行，否则超时后设备锁永不释放。
        fail(error);
        this.disconnectWithError(error);
      };
      this.pendingWrites.add(fail);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        port.write(buf, (err) => {
          if (!this.pendingWrites.delete(fail)) return;
          signal?.removeEventListener('abort', onAbort);
          if (err) { reject(err); this.disconnectWithError(err); }
          else resolve(buf.length);
        });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        fail(failure);
        this.disconnectWithError(failure);
      }
    });
  }

  formatCursor(cursor: number): string {
    return `${this.cursorId}:${cursor}`;
  }

  /** 会话仍可读取的最旧 opaque 游标。 */
  formatOldestCursor(source: SerialSource = 'all'): string {
    void source;
    return this.formatCursor(this.buffer.oldest());
  }

  parseCursor(cursor: string | undefined, source: SerialSource = 'all'): number | undefined {
    if (cursor === undefined) return undefined;
    const [id, offset, extra] = cursor.split(':');
    const value = Number(offset);
    if (id !== this.cursorId || extra !== undefined || !offset || String(value) !== offset
      || !Number.isSafeInteger(value) || value < 0 || value >= CURSOR_SPACE_SIZE) {
      throw new SerialCursorError('游标无效或不属于当前串口会话，请省略 cursor 重新读取；重连后不能复用旧游标。');
    }
    void source;
    return value;
  }

  read(lines?: number, source: SerialSource = 'all'): string {
    return this.buffer.read(lines, source);
  }

  cursor(): number {
    return this.buffer.cursor();
  }

  readSince(cursor?: number, source: SerialSource = 'all'): RingBufferReadResult & { source: SerialSource } {
    return { ...this.buffer.readSince(cursor, source), source };
  }

  readEventsSince(cursor?: number, source: 'all' | 'rx' | 'tx' = 'all'): RingBufferEventReadResult {
    return this.buffer.readEventsSince(cursor, source);
  }

  rxCursor(): number {
    return this.buffer.cursor();
  }

  readRxSince(cursor?: number): RingBufferReadResult {
    return this.readSince(cursor, 'rx');
  }

  async waitFor(
    pattern: string,
    options: { cursor?: number; timeoutMs?: number; source?: SerialSource; signal?: AbortSignal } = {},
  ): Promise<SerialWaitResult> {
    const regex = new RegExp(pattern);
    const startedAt = Date.now();
    const source = options.source ?? 'all';
    const immediate = this.matchWaiter(pattern, regex, options.cursor, startedAt, source);
    if (immediate.matched || this.status !== 'connected') return immediate;
    if (options.signal?.aborted) return { ...immediate, cancelled: true };

    return new Promise((resolve) => {
      const waiter: SerialWaiter = {
        pattern, regex, cursor: options.cursor, startedAt, source,
        timer: setTimeout(() => {
          this.settleWaiter(waiter);
        }, options.timeoutMs ?? 10000),
        resolve,
      };
      if (options.signal) {
        waiter.signal = options.signal;
        waiter.onAbort = () => this.settleWaiter(waiter);
        options.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }

  async waitForRx(
    pattern: string,
    options: { cursor?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<SerialWaitResult> {
    return this.waitFor(pattern, { ...options, source: 'rx' });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const port = this.port;
    // 在调用驱动 close 之前封住入口，同时结束可能被驱动留在队列中的写请求。
    this.markDisconnected(this.lastError);
    this.closing = new Promise<void>((resolve, reject) => {
      if (!port?.isOpen) { resolve(); return; }
      port.close(error => error ? reject(error) : resolve());
    }).finally(() => {
      if (this.port === port && !port?.isOpen) this.port = null;
      this.closing = null;
    });
    return this.closing;
  }

  private markDisconnected(reason?: string): void {
    const wasConnected = this.status === 'connected';
    this.status = 'disconnected';
    this.disconnectedAt = new Date().toISOString();
    if (reason) this.lastError = reason;
    for (const reject of Array.from(this.pendingWrites)) reject(new Error(`Port ${this.config.port} closed before write completed`));
    this.resolveWaiters();
    if (wasConnected || reason) this.emitStatus('disconnected', reason);
  }

  private disconnectWithError(error: Error): void {
    this.lastError = error.message;
    void this.close().catch(closeError => {
      this.lastError = closeError instanceof Error ? closeError.message : String(closeError);
      this.emitStatus('disconnected', this.lastError);
    });
  }

  private notifyWaiters(): void {
    for (const waiter of Array.from(this.waiters)) {
      const result = this.matchWaiter(
        waiter.pattern,
        waiter.regex,
        waiter.cursor,
        waiter.startedAt,
        waiter.source,
      );
      if (!result.matched) continue;
      this.settleWaiter(waiter, result);
    }
  }

  private emitData(event: { direction: SerialDataDirection; data: Buffer; cursor: number }): void {
    for (const listener of Array.from(this.dataListeners)) {
      try { listener(event); } catch { /* subscriber failures must not break the serial reader */ }
    }
  }

  private emitStatus(status: SerialStatus, reason?: string): void {
    for (const listener of Array.from(this.statusListeners)) {
      try { listener(status, reason); } catch { /* subscriber failures must not break the serial reader */ }
    }
  }

  private settleWaiter(waiter: SerialWaiter, result?: SerialWaitResult): void {
    if (!this.waiters.has(waiter)) return;
    this.waiters.delete(waiter);
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    const settled = result ?? this.matchWaiter(
      waiter.pattern,
      waiter.regex,
      waiter.cursor,
      waiter.startedAt,
      waiter.source,
    );
    waiter.resolve(waiter.signal?.aborted ? { ...settled, cancelled: true } : settled);
  }

  private resolveWaiters(): void {
    for (const waiter of Array.from(this.waiters)) this.settleWaiter(waiter);
  }

  private matchWaiter(
    pattern: string,
    regex: RegExp,
    cursor: number | undefined,
    startedAt: number,
    source: 'all' | 'rx',
  ): SerialWaitResult {
    const output = this.readSince(cursor, source);
    regex.lastIndex = 0;
    return {
      source,
      matched: regex.test(output.data),
      pattern,
      data: output.data,
      cursor: output.cursor,
      overflow: output.overflow,
      elapsedMs: Date.now() - startedAt,
    };
  }
}
