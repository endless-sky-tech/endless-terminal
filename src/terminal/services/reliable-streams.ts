import { randomUUID } from 'node:crypto';
import { DeviceError, type DeviceDataFrame, type RpcError } from '../../common/device/protocol.js';
import type { StreamSink } from './session-broker.js';

export const TRANSFER_CHUNK_BYTES = 64 * 1024;
export const TRANSFER_WINDOW = 16;
export interface ReliableEndpoint {
  kind: 'tcp' | 'file' | 'exec' | 'desktop';
  capability: 'network' | 'host' | 'ssh' | 'video';
  owner: string;
  local: boolean;
  read?: () => Promise<Buffer | null>;
  write?: (data: Buffer) => Promise<void>;
  end?: () => Promise<void>;
  close: () => void;
}
export interface ReliableStream extends ReliableEndpoint {
  id: string; credits: number; sequence: number; inputSequence: number;
  sink?: StreamSink; pumping: boolean; readEnded: boolean; writeEnded: boolean;
  bytesRead: number; bytesWritten: number; pendingBytes: number;
  writes: Promise<void>; timer?: NodeJS.Timeout;
}

/** 文件、进程管道与 TCP 共用的可靠流。额度耗尽时停止读取，绝不丢弃载荷。 */
export class ReliableStreams {
  private readonly streams = new Map<string, ReliableStream>();

  open(endpoint: ReliableEndpoint): { streamId: string; chunkBytes: number; window: number } {
    if (this.streams.size >= 128) throw new DeviceError('RESOURCE_BUSY', 'Reliable stream limit reached.');
    const stream: ReliableStream = { ...endpoint, id: randomUUID(), credits: 0, sequence: 0, inputSequence: 0,
      pumping: false, readEnded: !endpoint.read, writeEnded: !endpoint.write,
      bytesRead: 0, bytesWritten: 0, pendingBytes: 0, writes: Promise.resolve() };
    this.streams.set(stream.id, stream);
    stream.timer = setTimeout(() => this.close(stream.id), 60_000);
    stream.timer.unref();
    return { streamId: stream.id, chunkBytes: TRANSFER_CHUNK_BYTES, window: TRANSFER_WINDOW };
  }

  get(id: string) { return this.streams.get(id); }
  require(id: string, owner: string): ReliableStream {
    const stream = this.streams.get(id);
    if (!stream) throw new DeviceError('STREAM_NOT_FOUND', 'Reliable stream is closed.', 404);
    if (stream.owner !== owner) throw new DeviceError('FORBIDDEN', 'Stream belongs to another client.', 403);
    return stream;
  }
  attach(id: string, owner: string, sink: StreamSink): void {
    const stream = this.require(id, owner);
    if (stream.sink) throw new DeviceError('RESOURCE_BUSY', 'Stream is already attached.');
    clearTimeout(stream.timer); stream.sink = sink;
    this.flush(id, owner);
  }
  credit(id: string, owner: string, credits: number) {
    const stream = this.require(id, owner);
    stream.credits = Math.min(TRANSFER_WINDOW, stream.credits + credits);
    this.flush(id, owner);
    return { streamId: id, credits: stream.credits, queuedBytes: stream.pendingBytes, droppedBytes: 0 };
  }
  flush(id: string, owner: string): void {
    const stream = this.require(id, owner);
    if (stream.pumping || stream.readEnded || !stream.sink || !stream.read) return;
    stream.pumping = true;
    void (async () => {
      try {
        while (this.streams.has(id) && stream.credits > 0 && stream.sink?.canSend?.(TRANSFER_CHUNK_BYTES) !== false) {
          const payload = await stream.read!();
          if (!this.streams.has(id)) return;
          if (payload === null) { stream.readEnded = true; stream.sink?.ended?.({ streamId: id }); return; }
          if (!payload.length) continue;
          if (payload.length > TRANSFER_CHUNK_BYTES) throw new DeviceError('PAYLOAD_TOO_LARGE', 'Reliable source exceeded chunk limit.');
          stream.credits--; stream.bytesRead += payload.length;
          const sequence = ++stream.sequence, payloadId = randomUUID();
          stream.sink!.frame({ streamId: id, payloadId, sequence, direction: 'rx', payload });
        }
      } catch (error) { this.close(id, asStreamError(error)); }
      finally { stream.pumping = false; }
    })();
  }
  async write(frame: DeviceDataFrame, owner: string): Promise<number> {
    const stream = this.require(frame.streamId, owner);
    if (stream.writeEnded || !stream.write) throw new DeviceError('INVALID_FRAME', 'Stream input is closed.');
    if (frame.direction !== 'tx' || frame.sequence !== stream.inputSequence + 1) throw new DeviceError('INVALID_FRAME', 'Invalid stream input sequence.');
    if (frame.payload.length > TRANSFER_CHUNK_BYTES || stream.pendingBytes + frame.payload.length > TRANSFER_CHUNK_BYTES * TRANSFER_WINDOW)
      throw new DeviceError('PAYLOAD_TOO_LARGE', 'Reliable input window exceeded.');
    stream.inputSequence = frame.sequence;
    const data = Buffer.from(frame.payload);
    stream.pendingBytes += data.length;
    const pending = stream.writes.then(async () => {
      this.require(stream.id, owner);
      await stream.write!(data); stream.bytesWritten += data.length;
    });
    stream.writes = pending;
    try { await pending; return data.length; }
    catch (error) { this.close(stream.id, asStreamError(error)); throw error; }
    finally { stream.pendingBytes -= data.length; }
  }
  async shutdown(id: string, owner: string) {
    const stream = this.require(id, owner);
    if (!stream.writeEnded) {
      stream.writeEnded = true;
      await stream.writes;
      await stream.end?.();
    }
    return { streamId: id, status: 'ended' };
  }
  close(id: string, error?: RpcError): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    this.streams.delete(id); clearTimeout(stream.timer);
    stream.sink?.closed?.({ streamId: id, ...(error ? { error } : {}) });
    stream.close();
  }
  closeMatching(predicate: (stream: ReliableEndpoint) => boolean): void {
    for (const stream of [...this.streams.values()]) if (predicate(stream)) this.close(stream.id);
  }
}

export function asStreamError(error: unknown): RpcError {
  return error instanceof DeviceError ? { code: error.code, message: error.message }
    : { code: 'DEVICE_ERROR', message: error instanceof Error ? error.message.slice(0, 1024) : 'Stream failed.' };
}

/** 把运行时的任意大小分片规范化为有界分片，不提前读取下一个源块。 */
export function chunkReader(source: AsyncIterable<Uint8Array>): () => Promise<Buffer | null> {
  const iterator = source[Symbol.asyncIterator]();
  let pending: Buffer | undefined;
  return async () => {
    while (!pending?.length) {
      const next = await iterator.next();
      if (next.done) return null;
      pending = Buffer.from(next.value);
    }
    const chunk = pending.subarray(0, TRANSFER_CHUNK_BYTES);
    pending = pending.subarray(chunk.length);
    return chunk;
  };
}
