import { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { DeviceClient, CliError } from './client.js';
import type { DeviceDataFrame } from '../common/device/protocol.js';

export interface StreamHandle { streamId: string; chunkBytes: number; window: number }

/** 每条流有独立窗口，写入可流水发送，ack 只释放已经写入目标的分片。 */
export class RemoteStream extends Duplex {
  bytesRead = 0;
  bytesWritten = 0;
  private sequence = 0;
  private received = 0;
  private receivedEof = false;
  private deferredCredits = 0;
  private readonly pending = new Map<string, { timer: NodeJS.Timeout; size: number }>();
  private wake?: () => void;
  private readonly unsubscribe: () => void;
  constructor(readonly client: DeviceClient, readonly handle: StreamHandle, private readonly timeoutMs = 30_000, private readonly readExpected = true) {
    super({ allowHalfOpen: true, highWaterMark: handle.chunkBytes * handle.window });
    this.unsubscribe = client.subscribeStream(handle.streamId, message => this.receive(message));
    if (readExpected) this.grant(handle.window);
  }
  private grant(credits: number) {
    if (credits <= 0 || this.destroyed || this.receivedEof) return;
    void this.client.call('stream.credit', { streamId: this.handle.streamId, credits }).catch(error => {
      // EOF 可能先于最后一次额度确认到达，此时读端已不再需要额度。
      if (!this.receivedEof) this.destroy(error);
    });
  }
  private receive(message: DeviceDataFrame | Record<string, any>): void {
    if (this.destroyed) return;
    if ('payload' in message) {
      const frame = message as DeviceDataFrame;
      if (frame.direction !== 'rx' || frame.sequence !== ++this.received || frame.payload.length > this.handle.chunkBytes) { this.destroy(new Error('Invalid reliable output frame.')); return; }
      const data = Buffer.from(frame.payload); this.bytesRead += data.length;
      if (this.push(data)) this.grant(1); else this.deferredCredits++;
    } else if (message.method === 'stream.ack') {
      const entry = this.pending.get(message.params.payloadId);
      if (!entry) return;
      clearTimeout(entry.timer); this.pending.delete(message.params.payloadId);
      if (message.params.error) this.destroy(new CliError(message.params.error.code, message.params.error.message, 1));
      else if (message.params.bytesWritten !== entry.size) this.destroy(new Error('Incomplete stream write.'));
      else this.bytesWritten += entry.size;
      this.wake?.(); this.wake = undefined;
    } else if (message.method === 'stream.eof') {
      this.receivedEof = true;
      this.push(null);
    } else if (message.method === 'stream.closed') {
      const error = message.params.error;
      this.destroy(error ? new CliError(error.code, error.message, 3) : this.readableEnded || !this.readExpected && this.writableFinished ? undefined : new Error('Remote stream closed before EOF.'));
    }
  }
  override _read(): void { const credits = this.deferredCredits; this.deferredCredits = 0; this.grant(credits); }
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    void (async () => {
      for (let offset = 0; offset < chunk.length; offset += this.handle.chunkBytes) {
        while (this.pending.size >= this.handle.window && !this.destroyed) await new Promise<void>(resolve => { this.wake = resolve; });
        if (this.destroyed) throw new Error('Stream closed.');
        const payload = chunk.subarray(offset, offset + this.handle.chunkBytes), payloadId = randomUUID();
        const timer = setTimeout(() => this.destroy(new CliError('REQUEST_TIMEOUT', 'Stream write acknowledgement timed out; query transfer status before retrying.', 3)), this.timeoutMs);
        this.pending.set(payloadId, { timer, size: payload.length });
        this.client.sendStreamFrame({ streamId: this.handle.streamId, payloadId, sequence: ++this.sequence, direction: 'tx', payload });
      }
    })().then(() => callback(), error => callback(error));
  }
  override _final(callback: (error?: Error | null) => void): void {
    void (async () => {
      while (this.pending.size && !this.destroyed) await new Promise<void>(resolve => { this.wake = resolve; });
      if (this.destroyed) throw new Error('Stream closed.');
      await this.client.call('stream.shutdown', { streamId: this.handle.streamId }, this.timeoutMs);
    })().then(() => callback(), error => callback(error));
  }
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.unsubscribe();
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear(); this.wake?.(); this.wake = undefined;
    void this.client.call('stream.close', { streamId: this.handle.streamId }, 2000).catch(() => {});
    callback(error);
  }
}
