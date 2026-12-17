import { randomUUID } from 'node:crypto';
import { DeviceError, type RpcError } from '../../common/device/protocol.js';
import {
  DEFAULT_STREAM_CREDITS, MAX_DEVICE_FRAME_BYTES, MAX_STREAM_CREDITS, MAX_STREAM_QUEUE_BYTES,
  MAX_SERIAL_FRAME_BYTES, MAX_SERIAL_STREAM_QUEUE_BYTES, MAX_SERIAL_STREAM_QUEUE_FRAMES,
} from '../../common/limits.js';
import { SerialCursorError } from '../serial/ring-buffer.js';
import type { RingBufferByteEvent, RingBufferEventReadResult } from '../serial/ring-buffer.js';
import type { SerialManager } from '../serial/manager.js';
import type { SerialSession } from '../serial/session.js';
import type { SerialConfig } from '../serial/types.js';

export type StreamKind = 'serial' | 'video' | 'ssh' | 'host' | 'telnet';
export type StreamSource = 'all' | 'rx' | 'tx';
/** 二进制帧始终保留真实方向。 */
export type FrameDirection = 'rx' | 'tx' | 'video';

export interface SessionRecordView {
  sessionId: string;
  port: string;
  owner: string;
  generation: number;
  createdAt: string;
  status: 'connected' | 'disconnected';
  mode?: 'owner' | 'writer' | 'observer';
  baudRate?: number;
  connectedAt?: string;
  disconnectedAt?: string;
  lastError?: string;
}

export interface SharedSessionView {
  sessionId: string;
  kind: StreamKind;
  label: string;
  mine: boolean;
  status: 'connected' | 'disconnected';
  deviceId?: string;
  port?: string;
  width?: number;
  height?: number;
  createdAt: string;
}

export interface StreamSink {
  canSend?(bytes: number): boolean;
  event(meta: {
    streamId: string;
    sequence: number;
    direction: FrameDirection;
    byteLength: number;
    cursor: string;
    payloadId: string;
  }): void;
  frame(frame: { streamId: string; sequence: number; direction: FrameDirection; payloadId: string; payload: Buffer }): void;
  overflow?(meta: { streamId: string; droppedBytes: number; totalDroppedBytes: number; nextSequence: number }): void;
  closed?(meta: { streamId: string; error?: RpcError }): void;
  ended?(meta: { streamId: string }): void;
}

interface QueuedFrame {
  direction: FrameDirection;
  payload: Buffer;
  cursor: string;
  sequence: number;
  payloadId: string;
}

export interface SessionRecord {
  id: string;
  port: string;
  owner: string;
  generation: number;
  createdAt: string;
  config: SerialConfig;
  writers: Set<string>;
  observers: Set<string>;
}

export interface StreamRecord {
  id: string;
  kind: StreamKind;
  owner: string;
  source: StreamSource;
  parentShellId?: string;
  label?: string;
  history?: Buffer[];
  historyBytes?: number;
  participantActive?: boolean;
  inputSequence?: number;
  shellInputSequence?: number;
  participantTimer?: NodeJS.Timeout;
  sessionId?: string;
  deviceId?: string;
  sequence: number;
  credits: number;
  createdAt: string;
  sink?: StreamSink;
  detach?: () => void;
  queue: QueuedFrame[];
  queuedBytes: number;
  droppedBytes: number;
  reportedDroppedBytes: number;
}

export interface StreamOpenResult {
  streamId: string;
  kind: StreamKind;
  credits: number;
  source?: StreamSource;
  sessionId?: string;
  generation?: number;
  deviceId?: string;
  contentType?: string;
  cursor?: string;
  oldestCursor?: string;
  overflow?: boolean;
}

const MAX_FRAME_CHUNK_BYTES = 256 * 1024;

/**
 * 串口资源分为物理 port、服务端 session 和客户端 stream：
 * session.open 加入同一端口的写入者，session.attach 只读观察，stream 按 credit 接收字节。
 * 串口断开后 generation 递增，旧 stream 与旧游标同时失效。
 */
export class SessionBroker {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly sessionsByPort = new Map<string, string>();
  private readonly streams = new Map<string, StreamRecord>();
  private readonly statusDetach = new Map<string, () => void>();

  private readonly sessionListeners = new Set<() => void>();
  onSessionsChanged(listener: () => void): () => void { this.sessionListeners.add(listener); return () => this.sessionListeners.delete(listener); }
  private sessionsChanged(): void { for (const listener of this.sessionListeners) listener(); }

  sharedSessions(actor: string): SharedSessionView[] {
    const serial = [...this.sessions.values()].map(record => ({
      sessionId: record.id, kind: 'serial' as const, label: record.port, port: record.port,
      mine: record.writers.has(actor), status: this.view(record).status, createdAt: record.createdAt,
    }));
    const shells = [...this.streams.values()].filter(stream => ['ssh', 'host', 'telnet'].includes(stream.kind) && !stream.parentShellId).map(stream => ({
      sessionId: stream.id, kind: stream.kind, label: stream.label || stream.kind,
      mine: stream.owner === actor && stream.participantActive !== false, status: 'connected' as const, createdAt: stream.createdAt,
    }));
    return [...serial, ...shells];
  }

  constructor(private readonly manager: SerialManager) {}

  /** mode 是相对调用者而言：owner/writer 可写，observer 只读，其他客户端不返回 mode。 */
  listSessions(actor?: string): SessionRecordView[] {
    return Array.from(this.sessions.values()).map(record => {
      return this.view(record, actor ? this.modeFor(record, actor) : undefined);
    });
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  sessionForPort(port: string): SessionRecord | undefined {
    const id = this.sessionsByPort.get(port);
    return id ? this.sessions.get(id) : undefined;
  }

  stream(streamId: string): StreamRecord | undefined {
    return this.streams.get(streamId);
  }

  async openSession(config: SerialConfig, actor: string): Promise<SessionRecordView> {
    const existingId = this.sessionsByPort.get(config.port);
    if (existingId) {
      const existing = this.sessions.get(existingId)!;
      const current = this.manager.getSession(config.port);
      if (current?.status === 'connected') {
        if (!sameSerialConfig(current.config, config)) {
          throw new DeviceError('RESOURCE_BUSY', `串口 ${config.port} 已使用其他串口参数连接。`, 409);
        }
        // 已连接会话不重建驱动，行为开关直接落到现有 SerialSession 上。
        if (config.answerCursorQuery !== undefined) current.answerCursorQuery = config.answerCursorQuery === true;
      } else {
        await this.manager.connect(config);
        existing.generation += 1;
        existing.config = config;
        this.watchStatus(existing);
      }
      existing.writers.add(actor);
      existing.observers.delete(actor);
      this.sessionsChanged();
      return this.view(existing, this.modeFor(existing, actor));
    }
    await this.manager.connect(config);
    const session = this.manager.getSession(config.port);
    if (!session) throw new DeviceError('INTERNAL_ERROR', `串口 ${config.port} 连接后未找到会话。`, 500);
    const record: SessionRecord = {
      id: randomUUID(),
      port: config.port,
      owner: actor,
      generation: 1,
      createdAt: new Date().toISOString(),
      config,
      writers: new Set([actor]),
      observers: new Set(),
    };
    this.sessions.set(record.id, record);
    this.sessionsByPort.set(record.port, record.id);
    this.watchStatus(record);
    this.sessionsChanged();
    return this.view(record, 'owner');
  }

  /** 加入已连接串口只改变参与权，不重连驱动，也不与长时间写入争抢设备锁。 */
  joinSerialSession(sessionId: string, actor: string): SessionRecordView {
    const record = this.requireSession(sessionId); this.requireConnected(record);
    record.writers.add(actor); record.observers.delete(actor); this.sessionsChanged();
    return this.view(record, this.modeFor(record, actor));
  }

  attachSession(sessionId: string, actor: string): SessionRecordView {
    const record = this.requireSession(sessionId);
    if (!record.writers.has(actor)) record.observers.add(actor);
    return this.view(record, this.modeFor(record, actor));
  }

  inspectSession(sessionId: string, actor: string): SessionRecordView {
    const record = this.requireSession(sessionId);
    return this.view(record, this.modeFor(record, actor));
  }

  async closeSession(sessionId: string, actor: string): Promise<{ sessionId: string; status: string; generation: number }> {
    const record = this.requireSession(sessionId);
    if (!record.writers.has(actor) && !record.observers.has(actor)) {
      throw new DeviceError('FORBIDDEN', '请先通过 session.open 或 session.attach 加入会话。', 403);
    }
    return this.detachActor(record, actor);
  }

  /**
   * 凭据轮换后移除所有远程参与者和 stream；仅在没有本机写入者时关闭物理会话。
   * 返回被关闭的 sessionId。
   */
  async closeSessionsForCredentials(): Promise<string[]> {
    const closed: string[] = [];
    for (const stream of Array.from(this.streams.values())) {
      if (stream.owner.startsWith('token:')) this.removeStream(stream.id);
    }
    for (const record of Array.from(this.sessions.values())) {
      const actors = new Set([...record.writers, ...record.observers].filter(actor => actor.startsWith('token:')));
      for (const actor of actors) {
        if (!this.sessions.has(record.id)) break;
        const result = await this.detachActor(record, actor);
        if (result.status === 'closed') closed.push(record.id);
      }
    }
    return closed;
  }

  async closeSessionsForOwner(actor: string): Promise<void> {
    for (const record of Array.from(this.sessions.values())) {
      if (record.writers.has(actor) || record.observers.has(actor)) await this.detachActor(record, actor);
    }
  }

  private async detachActor(record: SessionRecord, actor: string): Promise<{ sessionId: string; status: string; generation: number }> {
    for (const stream of Array.from(this.streams.values())) {
      if (stream.sessionId === record.id && stream.owner === actor) this.removeStream(stream.id);
    }
    record.writers.delete(actor);
    record.observers.delete(actor);
    if (record.writers.size === 0) return this.closeRecord(record);
    if (record.owner === actor) record.owner = record.writers.values().next().value!;
    this.sessionsChanged();
    return { sessionId: record.id, status: 'detached', generation: record.generation };
  }

  private async closeRecord(record: SessionRecord): Promise<{ sessionId: string; status: string; generation: number }> {
    for (const stream of Array.from(this.streams.values())) {
      if (stream.sessionId === record.id) this.removeStream(stream.id);
    }
    this.statusDetach.get(record.id)?.();
    this.statusDetach.delete(record.id);
    this.sessions.delete(record.id);
    this.sessionsByPort.delete(record.port);
    this.sessionsChanged();
    await this.manager.disconnect(record.port);
    return { sessionId: record.id, status: 'closed', generation: record.generation };
  }

  private watchStatus(record: SessionRecord): void {
    this.statusDetach.get(record.id)?.();
    const session = this.manager.getSession(record.port);
    if (!session) return;
    // 只有 connected → disconnected 的状态跃迁才递增 generation，重复通知不会重复计数。
    let lastStatus = session.status;
    const detach = session.addStatusListener((status) => {
      if (status === lastStatus) return;
      lastStatus = status;
      if (status !== 'disconnected' || !this.sessions.has(record.id)) return;
      record.generation += 1;
      this.sessionsChanged();
      for (const stream of Array.from(this.streams.values())) {
        if (stream.sessionId === record.id) this.removeStream(stream.id);
      }
      const current = this.manager.getSession(record.port);
      if (current && current !== session) this.watchStatus(record);
    });
    this.statusDetach.set(record.id, detach);
  }

  // ---- stream 生命周期 ----

  openSerialStream(input: {
    sessionId: string;
    actor: string;
    source: StreamSource;
    cursor?: string;
    credits?: number;
  }): StreamOpenResult {
    const record = this.requireSession(input.sessionId);
    if (!record.writers.has(input.actor) && !record.observers.has(input.actor)) {
      throw new DeviceError('FORBIDDEN', '请先通过 session.attach 获取只读观察权限。', 403);
    }
    const session = this.requireConnected(record);
    let fromCursor: number | undefined;
    let overflow = false;
    if (input.cursor !== undefined) {
      fromCursor = this.parseCursor(session, input.cursor);
    }
    const stream = this.createStream({
      kind: 'serial',
      owner: input.actor,
      source: input.source,
      sessionId: record.id,
      credits: input.credits,
    });

    if (fromCursor !== undefined) {
      const replay = this.replaySince(session, fromCursor, stream.source);
      overflow = replay.overflow;
      for (const event of replay.events) {
        this.deliverSerial(stream, session, event);
      }
    }

    stream.detach = session.addDataListener(event => {
      if (stream.source !== 'all' && stream.source !== event.direction) return;
      this.deliverSerial(stream, session, event);
    });

    return {
      streamId: stream.id,
      kind: 'serial',
      credits: stream.credits,
      source: stream.source,
      sessionId: record.id,
      generation: record.generation,
      cursor: input.cursor ?? session.formatCursor(session.cursor()),
      oldestCursor: session.formatOldestCursor(),
      overflow,
    };
  }

  openVideoStream(deviceId: string, actor: string, credits?: number): StreamOpenResult {
    const stream = this.createStream({ kind: 'video', owner: actor, source: 'all', deviceId, credits });
    return {
      streamId: stream.id,
      kind: 'video',
      credits: stream.credits,
      deviceId,
      contentType: 'image/jpeg',
    };
  }

  openShellStream(actor: string, kind: 'ssh' | 'host' | 'telnet', label: string = kind): StreamOpenResult {
    const stream = this.createStream({ kind, owner: actor, source: 'rx' });
    stream.label = label; stream.history = []; stream.historyBytes = 0; stream.participantActive = true;
    this.sessionsChanged();
    return { streamId: stream.id, kind, credits: stream.credits, source: 'rx' };
  }

  /** 本机 UI 使用独立 stream 加入，不占用创建者的 sink 或 credit。 */
  joinShell(sessionId: string, actor: string): StreamOpenResult {
    const primary = this.requireStream(sessionId);
    if (primary.parentShellId || !['ssh', 'host', 'telnet'].includes(primary.kind)) throw new DeviceError('SESSION_NOT_FOUND', 'Shared shell session not found.', 404);
    const observer = this.createStream({ kind: primary.kind, owner: actor, source: 'rx' });
    observer.parentShellId = primary.id; observer.participantActive = true;
    if (primary.owner === actor && !primary.sink) {
      primary.participantActive = false; primary.queue = []; primary.queuedBytes = 0;
      this.sessionsChanged();
    }
    // 新订阅先登记，再回收同一客户端失联的旧订阅，避免最后一端重连时误关物理连接。
    for (const previous of [...this.streams.values()]) if (previous.id !== observer.id && previous.parentShellId === primary.id && previous.owner === actor && !previous.sink) this.removeStream(previous.id);
    for (const chunk of primary.history || []) this.deliver(observer, 'rx', chunk, `${primary.id}:history`);
    return { streamId: observer.id, kind: observer.kind, sessionId: primary.id, credits: observer.credits, source: 'rx' };
  }

  /** 客户端独立计数，向同一个实际 shell 分配连续输入序号。 */
  prepareShellInput(streamId: string, actor: string, sequence: number) {
    const participant = this.requireStream(streamId);
    if (participant.owner !== actor || participant.participantActive === false) throw new DeviceError('FORBIDDEN', 'Join the session before writing.', 403);
    if (sequence !== (participant.inputSequence || 0) + 1) throw new DeviceError('INVALID_FRAME', 'Shell input sequence is invalid.', 409);
    participant.inputSequence = sequence;
    const primary = participant.parentShellId ? this.requireStream(participant.parentShellId) : participant;
    primary.shellInputSequence = (primary.shellInputSequence || 0) + 1;
    return { streamId: primary.id, owner: primary.owner, sequence: primary.shellInputSequence, kind: primary.kind };
  }

  shellParticipant(streamId: string, actor: string) {
    const participant = this.requireStream(streamId);
    if (participant.owner !== actor || participant.participantActive === false) throw new DeviceError('FORBIDDEN', 'Join the session before controlling it.', 403);
    return participant.parentShellId ? this.requireStream(participant.parentShellId) : participant;
  }
  terminateShellStream(streamId: string): void { this.removeStream(streamId); }

  setStreamDetach(streamId: string, detach: () => void): void {
    const stream = this.streams.get(streamId);
    if (stream) stream.detach = detach;
  }

  attachStream(streamId: string, actor: string, sink: StreamSink): void {
    const stream = this.requireStream(streamId);
    if (stream.owner !== actor) throw new DeviceError('FORBIDDEN', '只有 stream owner 可以接收数据。', 403);
    if (stream.sink) throw new DeviceError('RESOURCE_BUSY', 'Stream is already attached to another connection.', 409);
    clearTimeout(stream.participantTimer); stream.participantTimer = undefined;
    stream.participantActive = true;
    stream.sink = sink;
    this.reportOverflow(stream);
    this.drain(stream);
  }

  flushStream(streamId: string, actor: string): void {
    const stream = this.streams.get(streamId);
    if (stream?.owner === actor) this.drain(stream);
  }

  creditStream(streamId: string, actor: string, credits: number): { streamId: string; credits: number; queuedBytes: number; droppedBytes: number } {
    const stream = this.requireStream(streamId);
    if (stream.owner !== actor) throw new DeviceError('FORBIDDEN', '只有 stream owner 可以调整 credit。', 403);
    stream.credits = Math.min(MAX_STREAM_CREDITS, stream.credits + credits);
    this.drain(stream);
    return {
      streamId: stream.id,
      credits: stream.credits,
      queuedBytes: stream.queuedBytes,
      droppedBytes: stream.droppedBytes,
    };
  }

  closeStream(streamId: string, actor: string): { streamId: string; status: string } {
    const stream = this.requireStream(streamId);
    if (stream.owner !== actor) throw new DeviceError('FORBIDDEN', '只有 stream owner 可以关闭 stream。', 403);
    if (['ssh', 'host', 'telnet'].includes(stream.kind) && !stream.parentShellId) {
      stream.participantActive = false;
      stream.sink?.closed?.({ streamId }); stream.sink = undefined;
      stream.queue = []; stream.queuedBytes = 0;
      if ([...this.streams.values()].some(participant => participant.parentShellId === stream.id)) { this.sessionsChanged(); return { streamId, status: 'detached' }; }
    }
    this.removeStream(streamId);
    return { streamId, status: 'closed' };
  }

  releaseStream(streamId: string, reconnectable = true): void {
    const stream = this.streams.get(streamId);
    if (stream?.kind === 'video' && !reconnectable) { this.removeStream(streamId); return; }
    if (stream && ['ssh', 'host', 'telnet', 'video'].includes(stream.kind)) {
      stream.sink = undefined;
      if (stream.parentShellId || stream.kind === 'video') {
        clearTimeout(stream.participantTimer);
        stream.participantTimer = setTimeout(() => this.removeStream(streamId), 60000);
        stream.participantTimer.unref?.();
      }
    } else this.removeStream(streamId);
  }

  replaceDetachedVideoParticipants(streamId: string): void {
    const current = this.requireStream(streamId);
    for (const previous of [...this.streams.values()]) if (previous.id !== current.id && previous.kind === 'video' && previous.deviceId === current.deviceId && previous.owner === current.owner && !previous.sink) this.removeStream(previous.id);
  }
  releaseVideoParticipantsForOwner(actor?: string): void {
    for (const stream of [...this.streams.values()]) if (stream.kind === 'video' && (actor === undefined || stream.owner === actor)) this.removeStream(stream.id);
  }
  releaseSharedParticipantsForOwner(actor: string): void {
    for (const stream of [...this.streams.values()]) if (stream.parentShellId && stream.owner === actor) this.removeStream(stream.id);
  }
  releaseRemoteSharedParticipants(): void {
    for (const stream of [...this.streams.values()]) if (stream.parentShellId && stream.owner.startsWith('token:')) this.removeStream(stream.id);
  }
  releaseStreamsForOwner(actor: string): void {
    for (const stream of Array.from(this.streams.values())) {
      if (stream.owner === actor) this.removeStream(stream.id);
    }
  }

  /** 传输层投递视频帧；返回 false 表示 stream 已关闭或不属于该设备。 */
  deliverVideoFrame(streamId: string, payload: Buffer, cursor: string): boolean {
    const stream = this.streams.get(streamId);
    if (!stream) return false;
    // JPEG 不能拆成独立设备帧；超出协议上限时整帧丢弃并报告缺口。
    if (payload.length > MAX_DEVICE_FRAME_BYTES) {
      stream.sequence += 1;
      stream.droppedBytes += payload.length;
      this.reportOverflow(stream);
      return false;
    }
    this.deliver(stream, 'video', payload, cursor);
    return true;
  }

  deliverShellFrame(streamId: string, payload: Buffer): boolean {
    const stream = this.streams.get(streamId);
    if (!stream || !['ssh', 'host', 'telnet'].includes(stream.kind)) return false;
    for (const chunk of chunkBuffer(payload, MAX_FRAME_CHUNK_BYTES)) {
      stream.history?.push(Buffer.from(chunk)); stream.historyBytes = (stream.historyBytes || 0) + chunk.length;
      while ((stream.historyBytes || 0) > 2 * 1024 * 1024 && stream.history?.length) stream.historyBytes! -= stream.history.shift()!.length;
      if (stream.participantActive !== false) this.deliver(stream, 'rx', chunk, `${stream.id}:${stream.sequence + 1}`);
      for (const observer of this.streams.values()) if (observer.parentShellId === streamId) this.deliver(observer, 'rx', chunk, `${stream.id}:${stream.sequence}`);
    }
    return true;
  }

  close(): void {
    for (const detach of this.statusDetach.values()) detach();
    this.statusDetach.clear();
    for (const stream of Array.from(this.streams.values())) this.removeStream(stream.id);
    this.sessions.clear();
    this.sessionsByPort.clear();
  }

  view(record: SessionRecord, mode?: 'owner' | 'writer' | 'observer'): SessionRecordView {
    const session = this.manager.getSession(record.port);
    return {
      sessionId: record.id,
      port: record.port,
      owner: record.owner.replace(/:client:[0-9a-f]{32}$/, ''),
      generation: record.generation,
      createdAt: record.createdAt,
      status: session?.status ?? 'disconnected',
      ...(mode ? { mode } : {}),
      baudRate: session?.config.baudRate,
      ...(session ? { answerCursorQuery: session.answerCursorQuery } : {}),
      connectedAt: session?.connectedAt,
      disconnectedAt: session?.disconnectedAt,
      lastError: session?.lastError,
    };
  }

  private modeFor(record: SessionRecord, actor: string): 'owner' | 'writer' | 'observer' | undefined {
    if (record.owner === actor) return 'owner';
    if (record.writers.has(actor)) return 'writer';
    if (record.observers.has(actor)) return 'observer';
    return undefined;
  }

  private createStream(input: {
    kind: StreamKind;
    owner: string;
    source: StreamSource;
    sessionId?: string;
    deviceId?: string;
    credits?: number;
  }): StreamRecord {
    const stream: StreamRecord = {
      id: randomUUID(),
      kind: input.kind,
      owner: input.owner,
      source: input.source,
      sessionId: input.sessionId,
      deviceId: input.deviceId,
      sequence: 0,
      credits: input.credits ?? DEFAULT_STREAM_CREDITS,
      createdAt: new Date().toISOString(),
      queue: [],
      queuedBytes: 0,
      droppedBytes: 0,
      reportedDroppedBytes: 0,
    };
    this.streams.set(stream.id, stream);
    return stream;
  }

  private deliver(stream: StreamRecord, direction: FrameDirection, payload: Buffer, cursor: string): void {
    if (!this.streams.has(stream.id)) return;
    this.enqueueOrSend(stream, direction, payload, cursor);
  }

  private deliverSerial(stream: StreamRecord, session: SerialSession, event: RingBufferByteEvent): void {
    let cursor = event.cursor - event.data.length;
    for (const chunk of chunkBuffer(event.data, MAX_SERIAL_FRAME_BYTES)) {
      cursor += chunk.length;
      this.deliver(stream, event.direction, chunk, session.formatCursor(cursor));
    }
  }

  private enqueueOrSend(stream: StreamRecord, direction: FrameDirection, payload: Buffer, cursor: string): void {
    const frame: QueuedFrame = {
      direction,
      payload,
      cursor,
      sequence: stream.sequence + 1,
      payloadId: randomUUID(),
    };
    stream.sequence += 1;
    if (stream.sink && stream.credits > 0 && stream.queue.length === 0 && stream.sink.canSend?.(payload.length) !== false) {
      this.send(stream, frame);
      return;
    }
    // 排队的串口切片独立持有内存，避免引用已丢弃的大块原始数据。
    if (stream.kind === 'serial') frame.payload = Buffer.from(payload);
    stream.queue.push(frame);
    stream.queuedBytes += payload.length;
    const maxBytes = stream.kind === 'serial' ? MAX_SERIAL_STREAM_QUEUE_BYTES : MAX_STREAM_QUEUE_BYTES;
    while (stream.queue.length > 1 && (stream.queuedBytes > maxBytes ||
      (stream.kind === 'serial' && stream.queue.length > MAX_SERIAL_STREAM_QUEUE_FRAMES))) {
      const dropped = stream.queue.shift()!;
      stream.queuedBytes -= dropped.payload.length;
      stream.droppedBytes += dropped.payload.length;
    }
    // 串口刷屏时由定时 flush/credit 合并报告，不能为每个丢弃分片再堆积通知。
    if (stream.kind !== 'serial') this.reportOverflow(stream);
  }

  private drain(stream: StreamRecord): void {
    if (!stream.sink) return;
    // 缺口通知也受消费进度约束：后台窗口停顿数天时不能只积压控制消息。
    if (stream.kind === 'serial' && stream.credits <= 0) return;
    if (stream.sink.canSend?.(0) === false) return;
    this.reportOverflow(stream);
    while (stream.credits > 0 && stream.queue.length > 0) {
      if (stream.sink.canSend?.(stream.queue[0].payload.length) === false) break;
      const frame = stream.queue.shift()!;
      stream.queuedBytes = Math.max(0, stream.queuedBytes - frame.payload.length);
      this.send(stream, frame);
    }
  }

  private reportOverflow(stream: StreamRecord): void {
    if (!stream.sink?.overflow || stream.droppedBytes <= stream.reportedDroppedBytes) return;
    stream.sink.overflow({
      streamId: stream.id,
      droppedBytes: stream.droppedBytes - stream.reportedDroppedBytes,
      totalDroppedBytes: stream.droppedBytes,
      nextSequence: stream.queue[0]?.sequence ?? stream.sequence + 1,
    });
    stream.reportedDroppedBytes = stream.droppedBytes;
  }

  private send(stream: StreamRecord, frame: QueuedFrame): void {
    const sink = stream.sink;
    if (!sink) return;
    stream.credits -= 1;
    sink.event({
      streamId: stream.id,
      sequence: frame.sequence,
      direction: frame.direction,
      byteLength: frame.payload.length,
      cursor: frame.cursor,
      payloadId: frame.payloadId,
    });
    sink.frame({
      streamId: stream.id,
      sequence: frame.sequence,
      direction: frame.direction,
      payloadId: frame.payloadId,
      payload: frame.payload,
    });
  }

  private removeStream(streamId: string): void {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.streams.delete(streamId);
    clearTimeout(stream.participantTimer);
    for (const observer of [...this.streams.values()]) if (observer.parentShellId === streamId) this.removeStream(observer.id);
    stream.sink?.closed?.({ streamId });
    stream.detach?.();
    stream.detach = undefined;
    stream.sink = undefined;
    stream.queue = [];
    stream.queuedBytes = 0;
    if (stream.parentShellId) {
      const primary = this.streams.get(stream.parentShellId);
      if (primary?.participantActive === false && ![...this.streams.values()].some(participant => participant.parentShellId === primary.id)) this.removeStream(primary.id);
    } else if (['ssh', 'host', 'telnet'].includes(stream.kind)) this.sessionsChanged();
  }

  private requireSession(sessionId: string): SessionRecord {
    const record = this.sessions.get(sessionId);
    if (!record) throw new DeviceError('SESSION_NOT_FOUND', `session ${sessionId} 不存在。`, 404);
    return record;
  }

  private requireConnected(record: SessionRecord): SerialSession {
    const session = this.manager.getSession(record.port);
    if (!session) throw new DeviceError('SESSION_NOT_FOUND', `串口 ${record.port} 的会话不存在。`, 404);
    if (session.status !== 'connected') {
      throw new DeviceError('SESSION_DISCONNECTED', `串口 ${record.port} 已断开，请重新执行 session.open。`, 409);
    }
    return session;
  }

  private requireStream(streamId: string): StreamRecord {
    const stream = this.streams.get(streamId);
    if (!stream) throw new DeviceError('STREAM_NOT_FOUND', `stream ${streamId} 不存在或已关闭。`, 404);
    return stream;
  }

  private parseCursor(session: SerialSession, cursor: string): number {
    try {
      const parsed = session.parseCursor(cursor);
      if (parsed === undefined) throw new SerialCursorError('游标无效。');
      return parsed;
    } catch (error) {
      if (error instanceof SerialCursorError) throw new DeviceError('INVALID_CURSOR', error.message);
      throw error;
    }
  }

  private replaySince(session: SerialSession, cursor: number, source: StreamSource): RingBufferEventReadResult {
    try {
      return session.readEventsSince(cursor, source);
    } catch (error) {
      if (error instanceof SerialCursorError) throw new DeviceError('INVALID_CURSOR', error.message);
      throw error;
    }
  }
}

function chunkBuffer(data: Buffer, size: number): Buffer[] {
  const chunks: Buffer[] = [];
  for (let index = 0; index < data.length; index += size) chunks.push(data.subarray(index, index + size));
  return chunks;
}

function sameSerialConfig(current: SerialConfig, requested: SerialConfig): boolean {
  return current.baudRate === requested.baudRate
    && (requested.dataBits === undefined || (current.dataBits ?? 8) === requested.dataBits)
    && (requested.stopBits === undefined || (current.stopBits ?? 1) === requested.stopBits)
    && (requested.parity === undefined || (current.parity ?? 'none') === requested.parity);
}
