import type { Socket } from 'node:net';
import { PeerConnection, cleanup, type DataChannel, type Track } from 'node-datachannel';
import type { P2PSignalMessage } from './protocol.js';
import type { IceServerConfig } from '../ice.js';
import { nodeIceServers } from '../node-ice.js';
import { iceCandidatePairSchema } from '../ice.js';

const CHUNK_BYTES = 16 * 1024;
const INITIAL_CREDIT = 256 * 1024;
const MAX_CHANNEL_BUFFERED_BYTES = 1024 * 1024;
const LOW_CHANNEL_BUFFERED_BYTES = 256 * 1024;
const DATA = 0;
const CREDIT = 1;
let activePeers = 0;
const closingPeers = new Set<Promise<void>>();
const liveChannels = new Map<DataChannel, { closed: Promise<void>; listeners: Set<() => void> }>();
const liveMediaTracks = new Map<Track, Promise<void>>();
let runtimeShutdown = false;

/** 媒体轨道显式注册关闭回调并保持存活，直到绑定层完成该回调的原生清理。 */
export function retainMediaTrack(track: Track): void {
  if (liveMediaTracks.has(track)) return;
  let resolveClosed!: () => void;
  liveMediaTracks.set(track, new Promise<void>(resolve => { resolveClosed = resolve; }));
  track.onClosed(() => setImmediate(() => {
    liveMediaTracks.delete(track);
    resolveClosed();
  }));
}

/** 媒体与 DataChannel 共用原生运行时；等待关闭回调退出后才能全局清理。 */
export function retainMediaPeer() {
  if (runtimeShutdown) throw new Error('WebRTC runtime is shut down');
  activePeers++;
  let resolveClosed!: () => void, released = false;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
  return {
    state(state: string) { if (state === 'closed') setImmediate(resolveClosed); },
    release() {
      if (released) return;
      released = true; activePeers--;
      closingPeers.add(closed);
      void closed.then(() => closingPeers.delete(closed));
    },
  };
}

/** 仅在承载 P2P 的进程结束时调用；原生全局清理会销毁后续连接所需状态。 */
export async function shutdownP2PRuntime(): Promise<void> {
  if (runtimeShutdown) return;
  if (activePeers !== 0) throw new Error('P2P peers are still active');
  await Promise.all(closingPeers);
  await Promise.all(Array.from(liveChannels.values(), channel => channel.closed));
  await Promise.all(liveMediaTracks.values());
  // 原生关闭回调返回后才清理全局状态，让绑定层完成该回调的资源释放。
  await new Promise<void>(resolve => setImmediate(resolve));
  if (activePeers !== 0) throw new Error('P2P peers became active during shutdown');
  cleanup();
  runtimeShutdown = true;
}

/** 保持原生通道存活到关闭回调返回；握手和未建立 TCP 的通道也必须完成绑定层清理。 */
function trackDataChannel(channel: DataChannel) {
  const existing = liveChannels.get(channel);
  if (existing) return existing;
  let resolveClosed!: () => void;
  const tracked = { closed: new Promise<void>(resolve => { resolveClosed = resolve; }), listeners: new Set<() => void>() };
  liveChannels.set(channel, tracked);
  channel.onClosed(() => {
    for (const listener of tracked.listeners) listener();
    setImmediate(() => {
      liveChannels.delete(channel);
      resolveClosed();
    });
  });
  return tracked;
}

/** 单条可靠、有序 DataChannel 与本机 TCP 流互转；信用额度约束接收端写缓冲。 */
export function bridgeDataChannel(channel: DataChannel, socket: Socket, onTraffic?: (bytes: number, direction: 'send' | 'receive') => void): void {
  let closed = false;
  let sendCredit = 0;
  let receiveAllowance = 0;
  let pendingCredit = 0;
  let pending: Buffer | undefined;
  channel.setBufferedAmountLowThreshold(LOW_CHANNEL_BUFFERED_BYTES);
  socket.pause();

  const close = () => {
    if (closed) return;
    closed = true;
    socket.destroy();
    try { channel.close(); } catch { /* 通道已关闭 */ }
  };
  const sendFrame = (frame: Buffer): boolean => {
    try {
      if (channel.sendMessageBinary(frame)) return true;
    } catch { /* 通道可能在发送时关闭 */ }
    close();
    return false;
  };

  const sendControlCredit = (bytes: number) => {
    if (closed || !channel.isOpen() || bytes <= 0) return;
    const frame = Buffer.allocUnsafe(5);
    frame[0] = CREDIT;
    frame.writeUInt32BE(bytes, 1);
    if (sendFrame(frame)) receiveAllowance += bytes;
  };
  const flush = () => {
    if (closed || !channel.isOpen()) return;
    while (pending && sendCredit > 0 && channel.bufferedAmount() < MAX_CHANNEL_BUFFERED_BYTES) {
      const size = Math.min(CHUNK_BYTES, sendCredit, pending.length);
      const frame = Buffer.allocUnsafe(size + 1);
      frame[0] = DATA;
      pending.copy(frame, 1, 0, size);
      if (!sendFrame(frame)) return;
      onTraffic?.(size, 'send');
      sendCredit -= size;
      pending = size === pending.length ? undefined : pending.subarray(size);
    }
    if (!pending && sendCredit > 0 && channel.bufferedAmount() < MAX_CHANNEL_BUFFERED_BYTES) socket.resume();
    else socket.pause();
  };
  socket.on('data', chunk => {
    if (pending) { close(); return; }
    pending = chunk;
    flush();
  });
  socket.on('drain', () => {
    const bytes = pendingCredit;
    pendingCredit = 0;
    sendControlCredit(bytes);
  });
  socket.on('close', close);
  socket.on('error', close);
  channel.onOpen(() => { sendControlCredit(INITIAL_CREDIT); flush(); });
  channel.onBufferedAmountLow(flush);
  trackDataChannel(channel).listeners.add(close);
  channel.onError(close);
  channel.onMessage(raw => {
    if (closed || typeof raw === 'string') { close(); return; }
    const frame = Buffer.isBuffer(raw) ? raw : Buffer.from(new Uint8Array(raw));
    if (frame[0] === CREDIT && frame.length === 5) {
      const bytes = frame.readUInt32BE(1);
      if (!bytes || sendCredit + bytes > INITIAL_CREDIT * 2) { close(); return; }
      sendCredit += bytes;
      flush();
      return;
    }
    if (frame[0] !== DATA || frame.length < 2 || frame.length > CHUNK_BYTES + 1 || frame.length - 1 > receiveAllowance) {
      close();
      return;
    }
    const data = frame.subarray(1);
    onTraffic?.(data.length, 'receive');
    receiveAllowance -= data.length;
    if (socket.write(data)) sendControlCredit(data.length);
    else pendingCredit += data.length;
  });
  if (channel.isOpen()) { sendControlCredit(INITIAL_CREDIT); flush(); }
}

/** 一条 ICE 连接承载多个 TCP 流，各流使用独立 DataChannel。 */
export class P2PPeer {
  private readonly peer: PeerConnection;
  private handshakeReady = false;
  private readonly pendingCandidates: Array<{ candidate: string; mid: string }> = [];
  private readonly localCandidates: Array<{ candidate: string; mid: string }> = [];
  private readonly channels = new Set<DataChannel>();
  private remoteDescriptionSet = false;
  private closed = false;
  private readonly nativeClosed: Promise<void>;
  private resolveNativeClosed!: () => void;

  constructor(
    private readonly channelId: number,
    iceServers: IceServerConfig[],
    private readonly send: (message: P2PSignalMessage) => void,
    private readonly onChannel: (channel: DataChannel) => void,
    private readonly onFailure: (error: string) => void,
    transportPolicy: 'all' | 'relay' = 'all',
  ) {
    if (runtimeShutdown) throw new Error('P2P runtime is shut down');
    this.nativeClosed = new Promise(resolve => { this.resolveNativeClosed = resolve; });
    this.peer = new PeerConnection(`endlesst-${channelId}`, {
      iceServers: nodeIceServers(iceServers),
      iceTransportPolicy: transportPolicy,
      disableAutoNegotiation: true,
    });
    activePeers++;
    this.peer.onLocalDescription((sdp, type) => {
      if (this.closed) return;
      if (type === 'offer') this.send({ type: 'p2p.offer', channelId, sdp });
      if (type === 'answer') this.send({ type: 'p2p.answer', channelId, sdp });
    });
    this.peer.onLocalCandidate((candidate, mid) => {
      if (this.closed) return;
      // 发起端先安装 answer，再公布地址，防止对端 UDP 检查抢先启动缺少指纹的 DTLS。
      if (!this.remoteDescriptionSet) this.localCandidates.push({ candidate, mid });
      else this.send({ type: 'p2p.candidate', channelId, candidate, mid });
    });
    this.peer.onDataChannel(channel => {
      this.trackChannel(channel);
      if (this.closed) { channel.close(); return; }
      // 握手通道保留到 Peer 关闭，避免一端立即关闭而另一端尚未注册关闭回调。
      if (channel.getLabel() === 'endlesst.handshake') { this.handshake(channel); return; }
      this.onChannel(channel);
    });
    this.peer.onStateChange(state => {
      if (state === 'closed') setImmediate(() => this.resolveNativeClosed());
      if (!this.closed && (state === 'failed' || state === 'disconnected' || state === 'closed')) this.onFailure(`ICE ${state}`);
    });
  }

  offer(): void {
    const handshake = this.peer.createDataChannel('endlesst.handshake', { unordered: false });
    this.trackChannel(handshake);
    this.handshake(handshake);
    this.peer.setLocalDescription('offer');
  }

  createDataChannel(): DataChannel {
    if (!this.connected()) throw new Error('P2P connection is not connected');
    const channel = this.peer.createDataChannel('endlesst.device.v1', { unordered: false });
    this.trackChannel(channel);
    return channel;
  }

  handleSignal(message: P2PSignalMessage): void {
    if (this.closed) return;
    try {
      if (message.type === 'p2p.offer' || message.type === 'p2p.answer') {
        this.peer.setRemoteDescription(message.sdp, message.type === 'p2p.offer' ? 'offer' : 'answer');
        // 应答端先生成本地描述以初始化 ICE transport，再添加提前到达的候选。
        if (message.type === 'p2p.offer') this.peer.setLocalDescription('answer');
        this.remoteDescriptionSet = true;
        for (const { candidate, mid } of this.pendingCandidates.splice(0)) this.peer.addRemoteCandidate(candidate, mid);
        for (const { candidate, mid } of this.localCandidates.splice(0))
          this.send({ type: 'p2p.candidate', channelId: this.channelId, candidate, mid });
      } else if (message.type === 'p2p.candidate') {
        if (this.remoteDescriptionSet) this.peer.addRemoteCandidate(message.candidate, message.mid);
        else this.pendingCandidates.push({ candidate: message.candidate, mid: message.mid });
      } else {
        this.onFailure(message.type === 'p2p.error' ? message.error : message.reason ?? 'P2P peer closed');
      }
    } catch (error) {
      this.onFailure(error instanceof Error ? error.message : String(error));
    }
  }

  connected(): boolean { return !this.closed && this.handshakeReady && this.peer.state() === 'connected'; }

  /** 对端登记握手通道后才发送 ready，防止短 RPC 在对端尚未登记关闭回调时结束。 */
  private handshake(channel: DataChannel): void {
    const announce = () => {
      if (this.closed) return;
      try { channel.sendMessage('endlesst.ready'); }
      catch { this.onFailure('P2P handshake failed'); }
    };
    channel.onOpen(announce);
    channel.onMessage(message => { if (message === 'endlesst.ready') this.handshakeReady = true; });
    if (channel.isOpen()) announce();
  }

  /** 只暴露候选类型，诊断不输出 IP、SDP 或 TURN 凭据。 */
  candidateTypes() {
    const pair = this.peer.getSelectedCandidatePair();
    if (!pair) return undefined;
    const parsed = iceCandidatePairSchema.safeParse({ local: pair.local.type, remote: pair.remote.type });
    return parsed.success ? parsed.data : undefined;
  }

  private trackChannel(channel: DataChannel): void {
    this.channels.add(channel);
    void trackDataChannel(channel).closed.then(() => this.channels.delete(channel));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.localCandidates.length = 0;
    this.pendingCandidates.length = 0;
    // 保留 Peer 与接收回调，直到所有已登记及晚到的通道完成原生关闭，再关闭 Peer。
    const drained = (async () => {
      while (this.channels.size) {
        const channels = [...this.channels];
        for (const channel of channels) {
          try { channel.close(); } catch { /* 原生关闭回调可能已完成 */ }
        }
        await Promise.all(channels.map(channel => trackDataChannel(channel).closed));
      }
      this.peer.close();
      await this.nativeClosed;
    })();
    closingPeers.add(drained);
    void drained.then(() => closingPeers.delete(drained), () => {});
    activePeers--;
  }
}
