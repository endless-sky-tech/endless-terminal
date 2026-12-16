import { randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  channelClosedSchema,
  channelCloseSchema,
  channelOpenAckSchema,
  channelOpenForAgentSchema,
  decodeDataFrame,
  encodeDataFrame,
  type ChannelOpenForAgentMessage,
  type P2PSignalMessage,
} from '../common/cloud/protocol.js';
import { RelayScheduler } from './relay.js';
import type { CloudRelayLimits } from './config.js';

const OPEN_ACK_TIMEOUT_MS = 10_000;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

interface ChannelEntry {
  /** CLI 端连接；agent 已确认但 CLI 尚未 attach 时为空（此时丢弃该通道数据帧）。 */
  cli?: WebSocket;
  agent: WebSocket;
  transport: 'relay' | 'p2p' | 'turn';
  createdAt: string;
  readyAt?: number;
  p2pFailed?: boolean;
  turnUsage?: { uploadBytes: number; downloadBytes: number };
}

interface ChannelOptions {
  relay: CloudRelayLimits;
  onRelay(agent: WebSocket, cli: WebSocket, bytes: number, direction: 'upload' | 'download'): void;
  onReady(transport: 'relay' | 'p2p' | 'turn'): void;
  onClosed(transport: 'relay' | 'p2p' | 'turn', start: number, end: number): void;
  onP2PFailure(): void;
  onTurnFailure?(): void;
  onRemoved?(channelId: number): void;
}

interface PendingAck {
  agent: WebSocket;
  cli?: WebSocket;
  resolve: (ack: { ok: boolean; error?: string }) => void;
  timer: NodeJS.Timeout;
}

export interface OpenChannelResult {
  ok: boolean;
  error?: string;
  transport: 'relay' | 'p2p' | 'turn';
}

function isOpen(socket: WebSocket): boolean {
  return socket.readyState === socket.OPEN;
}

function send(socket: WebSocket, message: unknown): void {
  if (isOpen(socket)) socket.send(JSON.stringify(message));
}

/**
 * 通道表与数据面路由：relay 通道承载字节流，P2P 通道只承载信令。
 * 文本帧走控制面（由 server.ts 处理），二进制帧经此处按 channelId 在
 * CLI 连接与 agent 连接之间逐帧转发。
 */
export class ChannelManager {
  private nextChannelId = 1;
  private readonly channels = new Map<number, ChannelEntry>();
  private readonly channelsByConn = new Map<WebSocket, Set<number>>();
  private readonly pendingAcks = new Map<number, PendingAck>();

  private readonly scheduler: RelayScheduler;
  constructor(private readonly options: ChannelOptions) {
    this.scheduler = new RelayScheduler(options.relay.bytesPerSecond, id => this.closeChannel(id, '中继队列溢出，保护性断开'));
  }

  /** 仅 CLI 可确认自己的数据通道；重复确认不重复计数。 */
  ready(conn: WebSocket, channelId: number): boolean {
    const entry = this.channels.get(channelId);
    if (!entry || entry.cli !== conn || entry.p2pFailed) return false;
    if (entry.readyAt === undefined) { entry.readyAt = Date.now(); this.options.onReady(entry.transport); }
    return true;
  }

  /** 只接受该 TURN 通道的 Terminal 上报，累计值确保重复消息不重复入账。 */
  recordTurnUsage(agent: WebSocket, report: { channelId: number; uploadBytes: number; downloadBytes: number }): boolean {
    const entry = this.channels.get(report.channelId);
    if (!entry || entry.agent !== agent || entry.transport !== 'turn' || !entry.cli) return false;
    const previous = entry.turnUsage ?? { uploadBytes: 0, downloadBytes: 0 };
    if (report.uploadBytes < previous.uploadBytes || report.downloadBytes < previous.downloadBytes) return false;
    for (const [field, direction] of [['uploadBytes', 'upload'], ['downloadBytes', 'download']] as const) {
      const bytes = report[field] - previous[field];
      if (bytes) this.options.onRelay(agent, entry.cli, bytes, direction);
    }
    entry.turnUsage = { uploadBytes: report.uploadBytes, downloadBytes: report.downloadBytes };
    return true;
  }

  activeUsage(now = Date.now()): { relay: number; p2p: number; turn: number; relayMs: number; p2pMs: number; turnMs: number } {
    const date = new Date(now), month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    const usage = { relay: 0, p2p: 0, turn: 0, relayMs: 0, p2pMs: 0, turnMs: 0 };
    for (const entry of this.channels.values()) if (entry.readyAt !== undefined) {
      usage[entry.transport]++; usage[`${entry.transport}Ms`] += Math.max(0, now - Math.max(month, entry.readyAt));
    }
    return usage;
  }

  allocateChannelId(): number {
    // 随机起点降低跨进程重启后的撞号概率；冲突时线性探测。
    if (this.nextChannelId === 1) this.nextChannelId = 1 + randomBytes(3).readUIntBE(0, 3);
    let id = this.nextChannelId;
    do {
      id = id > 0xffffffff ? 1 : id + 1;
    } while (this.channels.has(id) || this.pendingAcks.has(id));
    this.nextChannelId = id;
    return id;
  }

  /** 向 agent 指派通道并等待 openAck；超时或连接断开立即失败。 */
  async openChannel(agent: WebSocket, message: Omit<ChannelOpenForAgentMessage, 'type'>, cli?: WebSocket): Promise<OpenChannelResult> {
    const channelId = message.channelId;
    const transport = message.transport;
    const ack = await new Promise<{ ok: boolean; error?: string }>(resolve => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(channelId);
        send(agent, { type: 'channel.close', channelId, reason: 'Channel opening timed out' });
        resolve({ ok: false, error: 'AGENT_TIMEOUT' });
      }, OPEN_ACK_TIMEOUT_MS);
      this.pendingAcks.set(channelId, { agent, cli, resolve: value => { clearTimeout(timer); resolve(value); }, timer });
      send(agent, { type: 'channel.open', ...message });
    });
    if (!ack.ok) { this.options.onRemoved?.(channelId); return { ok: false, error: ack.error, transport }; }
    this.channels.set(channelId, { agent, cli, transport, createdAt: new Date().toISOString() });
    this.index(channelId, agent);
    if (cli) this.index(channelId, cli);
    return { ok: true, transport };
  }

  /** 通道建立成功后绑定 CLI 连接端。 */
  attachClient(channelId: number, cli: WebSocket): void {
    const entry = this.channels.get(channelId);
    if (!entry) return;
    entry.cli = cli;
    this.index(channelId, cli);
  }

  private index(channelId: number, conn: WebSocket): void {
    let set = this.channelsByConn.get(conn);
    if (!set) {
      set = new Set();
      this.channelsByConn.set(conn, set);
    }
    set.add(channelId);
  }

  private unindex(channelId: number): void {
    for (const [conn, set] of this.channelsByConn) {
      if (set.delete(channelId) && set.size === 0) this.channelsByConn.delete(conn);
    }
  }

  /** 匹配 agent 的 channel.openAck；返回是否命中待确认通道。 */
  resolveAck(channelId: number, agent: WebSocket, parsed: { ok: boolean; error?: string }): boolean {
    const pending = this.pendingAcks.get(channelId);
    if (!pending || pending.agent !== agent) return false;
    this.pendingAcks.delete(channelId);
    pending.resolve(parsed);
    return true;
  }

  /** 连接断开/替换时，立即失败其所有待确认通道。 */
  abortPendingFor(conn: WebSocket, reason: string): void {
    for (const [channelId, pending] of [...this.pendingAcks]) {
      if (pending.agent !== conn && pending.cli !== conn) continue;
      this.pendingAcks.delete(channelId);
      send(pending.agent, { type: 'channel.close', channelId, reason });
      pending.resolve({ ok: false, error: reason });
    }
  }

  /** 转发二进制帧；返回 false 表示帧无法归属（未知通道/来源不匹配/格式非法）。 */
  routeFrame(from: WebSocket, data: Buffer): boolean {
    const frame = decodeDataFrame(data);
    if (!frame) return false;
    const entry = this.channels.get(frame.channelId);
    if (!entry) return false;
    if (entry.transport !== 'relay') return false;
    const sourceIsCli = from === entry.cli;
    if (!sourceIsCli && from !== entry.agent) return false;
    const target = sourceIsCli ? entry.agent : entry.cli;
    if (!target || !isOpen(target)) return true; // CLI 未 attach 前丢弃 agent 方向的数据帧
    if (target.bufferedAmount + frame.payload.length + 4 > MAX_BUFFERED_BYTES) {
      this.closeChannel(frame.channelId, '对端缓冲溢出，保护性断开');
      return true;
    }
    this.scheduler.push(frame.channelId, frame.payload, part => {
      // 限速等待期间通道可能关闭或换代，旧队列不能转发到新通道。
      if (this.channels.get(frame.channelId) !== entry || !isOpen(target)) return;
      if (target.bufferedAmount + part.length + 4 > MAX_BUFFERED_BYTES) {
        this.closeChannel(frame.channelId, '对端缓冲溢出，保护性断开'); return;
      }
      target.send(encodeDataFrame(frame.channelId, part));
      if (entry.cli) this.options.onRelay(entry.agent, entry.cli, part.length, sourceIsCli ? 'upload' : 'download');
    });
    return true;
  }

  /** 仅按 channelId 与归属转发 P2P 信令，不解析 SDP、ICE 或设备 RPC。 */
  routeSignal(from: WebSocket, message: P2PSignalMessage): boolean {
    const entry = this.channels.get(message.channelId);
    if (!entry || entry.transport === 'relay') return false;
    const target = from === entry.cli ? entry.agent : from === entry.agent ? entry.cli : undefined;
    if (!target || !isOpen(target)) return false;
    if (message.type === 'p2p.error' && !entry.p2pFailed && entry.readyAt === undefined) {
      entry.p2pFailed = true;
      if (entry.transport === 'turn') this.options.onTurnFailure?.();
      else this.options.onP2PFailure();
    }
    send(target, message);
    return true;
  }

  /** 关闭通道：通知两端并清理。 */
  closeChannel(channelId: number, reason?: string): void {
    const entry = this.channels.get(channelId);
    if (!entry) return;
    this.channels.delete(channelId);
    this.options.onRemoved?.(channelId);
    this.scheduler.drop(channelId);
    if (entry.readyAt !== undefined) this.options.onClosed(entry.transport, entry.readyAt, Date.now());
    this.unindex(channelId);
    const parsed = channelClosedSchema.safeParse({ type: 'channel.closed', channelId, ...(reason ? { reason } : {}) });
    const message = parsed.success ? parsed.data : { type: 'channel.closed' as const, channelId };
    for (const socket of [entry.cli, entry.agent]) {
      if (socket && isOpen(socket)) send(socket, message);
    }
  }

  /** 处理 channel.close 控制消息；返回是否命中已有通道。 */
  handleCloseRequest(conn: WebSocket, raw: unknown): boolean {
    const parsed = channelCloseSchema.safeParse(raw);
    if (!parsed.success) return false;
    const entry = this.channels.get(parsed.data.channelId);
    if (!entry) return false;
    if (conn !== entry.cli && conn !== entry.agent) return false;
    this.closeChannel(parsed.data.channelId, parsed.data.reason ?? '对端请求关闭');
    return true;
  }

  /** 连接断开时清理其全部通道并通知对端。 */
  closeChannelsOf(conn: WebSocket, reason: string): void {
    this.abortPendingFor(conn, reason);
    const channelIds = [...(this.channelsByConn.get(conn) ?? [])];
    for (const channelId of channelIds) this.closeChannel(channelId, reason);
    this.channelsByConn.delete(conn);
  }

  channelCount(): number {
    return this.channels.size;
  }

  close(): void {
    this.scheduler.close();
    for (const pending of this.pendingAcks.values()) pending.resolve({ ok: false, error: 'Cloud closed' });
    this.pendingAcks.clear();
    for (const id of [...this.channels.keys()]) this.closeChannel(id, 'Cloud closed');
  }

  countIncludingPending(): number { return this.channels.size + this.pendingAcks.size; }
  countForAgent(agent: WebSocket): number {
    return [...this.channels.values()].filter(entry => entry.agent === agent).length
      + [...this.pendingAcks.values()].filter(entry => entry.agent === agent).length;
  }
  countForCli(cli: WebSocket): number {
    return [...this.channels.values()].filter(entry => entry.cli === cli).length
      + [...this.pendingAcks.values()].filter(entry => entry.cli === cli).length;
  }
}
