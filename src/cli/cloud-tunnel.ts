import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import {
  CLOUD_PROTOCOL_VERSION,
  decodeDataFrame,
  encodeDataFrame,
  normalizeCloudUrl,
  parseCloudMessage,
  type ChannelOpenedMessage,
  type CloudControlMessage,
} from '../common/cloud/protocol.js';
import { bridgeDataChannel, P2PPeer } from '../common/cloud/p2p.js';
import { guestProof } from '../common/cloud/guest.js';
import { memberDeviceToken, type MemberClient } from '../common/cloud/member-access.js';
import { CliError, DeviceClient } from './client.js';
import type { ConnectionDiagnostics } from '../common/cloud/diagnostics.js';
import { stunUrl } from '../common/ice.js';
import { accessProof, invitationProof, type AccessCredential, type AccessInvitation, type AccessGrant, type AccessRequest } from '../common/device-access.js';

const HELLO_TIMEOUT_MS = 10_000;
const CHANNEL_TIMEOUT_MS = 15_000;
const P2P_PROBE_TIMEOUT_MS = 12_000;
const P2P_ATTEMPTS = 3;
const MAX_RELAY_BUFFERED_BYTES = 16 * 1024 * 1024;
const RETRYABLE_ICE_ERRORS = new Set(['CONNECTION_FAILED', 'CONNECTION_CLOSED', 'REQUEST_TIMEOUT', 'CHANNEL_FAILED']);

export interface CloudDeviceOptions {
  cloudUrl: string;
  cloudToken: string;
  deviceId: string;
  deviceToken?: string;
  memberClient?: MemberClient;
  accessCredential?: AccessCredential;
  invitation?: AccessInvitation;
  clientName?: string;
  onAuthorized?: (grant: AccessGrant) => Promise<void>;
  transport: 'auto' | 'relay' | 'p2p' | 'turn';
  stunServer?: string;
  /** 可为慢速网络调整 ICE 探测期限，默认 12 秒。 */
  p2pTimeoutMs?: number;
  /** TURN 探测可独立于直连调整，默认 12 秒。 */
  turnTimeoutMs?: number;
  /**
   * 调用方的持久客户端 ID：必须在建立前传入。P2P 探活会提前打开 RPC 连接，
   * 身份来晚一步就会把会话参与权错绑到探活的随机身份上。
   */
  clientId?: string;
  /** 建立后意外断开（cloud WS 掉线或 P2P 通道被关闭）时通知；主动 close 不触发。 */
  onDisconnected?: () => void;
}

export interface CloudDeviceClient {
  client: DeviceClient;
  transport: 'relay' | 'p2p' | 'turn';
  close(): Promise<void>;
}

/**
 * 通过 cloud 与远端 device-agent 建立数据面，把远端 svr 映射为本机
 * 127.0.0.1:<port>，复用既有 DeviceClient 与全部命令。
 *
 * - relay：cloud WSS 透明转发；本地监听器每条入站 TCP 连接各开一条通道。
 * - p2p：Cloud 仅转发 ICE/SDP 信令，DataChannel 直连后验证设备 RPC。
 * - turn：强制使用 coturn，DataChannel 经 TURN 加密中继。
 * - auto：最多三次直连，再最多三次 TURN，最后回落 Cloud relay。
 */
export async function createCloudDeviceClient(options: CloudDeviceOptions): Promise<CloudDeviceClient> {
  options = options.accessCredential ? { ...options, clientId: options.accessCredential.clientId, deviceToken: options.accessCredential.key, memberClient: undefined, cloudToken: '' }
    : options.memberClient ? { ...options, clientId: options.memberClient.id, deviceToken: memberDeviceToken(options.memberClient, options.deviceId) } : options;
  const tunnel = new CloudTunnel(options);
  try { return await tunnel.establish(); }
  catch (error) { const failure = tunnel.describeError(error); await tunnel.close(); throw failure; }
}

interface PendingOpen {
  resolve: (opened: ChannelOpenedMessage) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  socket?: net.Socket;
}

class CloudTunnel {
  private ws?: WebSocket;
  private closed = false;
  private readonly pendingOpens = new Map<string, PendingOpen>();
  private readonly activeChannels = new Map<number, net.Socket>();
  private relayListener?: net.Server;
  /** relay 监听器接受的全部 socket；关闭时强制销毁，防止握手残留挂住进程。 */
  private readonly relaySockets = new Set<net.Socket>();
  private p2pListener?: net.Server;
  private readonly p2pSockets = new Set<net.Socket>();
  private readonly p2pPeers = new Map<number, { peer: P2PPeer; failed?: string }>();
  private helloWaiter?: { resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout };
  private readonly startedAt = performance.now();
  private p2pAttempts = 0;
  private turnAttempts = 0;
  private iceCandidates: ConnectionDiagnostics['iceCandidates'] = null;
  private fallbackReason: ConnectionDiagnostics['fallbackReason'] = null;
  private relayUsage: ConnectionDiagnostics['relayUsage'] = null;
  private stage = 'cloud-handshake';
  private attemptedTransport?: 'p2p' | 'turn' | 'relay';
  private relayError?: CliError;

  constructor(private readonly options: CloudDeviceOptions) {}

  describeError(error: unknown): CliError {
    const original = this.relayError ?? (error instanceof CliError ? error : new CliError('CONNECTION_FAILED', error instanceof Error ? error.message : String(error), 3));
    const data = { ...(original.data && typeof original.data === 'object' ? original.data : {}),
      deviceId: this.options.deviceId, requestedTransport: this.options.transport, attemptedTransport: this.attemptedTransport,
      stage: this.stage, p2pAttempts: this.p2pAttempts, turnAttempts: this.turnAttempts, fallbackReason: this.fallbackReason };
    const fallback = this.options.transport === 'auto' && this.fallbackReason
      ? ` Direct connection was not established (${this.fallbackReason}); fallback did not complete.` : '';
    const reason = original.code !== 'AUTH_FAILED' ? original.message : this.options.memberClient
      ? 'Cloud rejected the account credentials; they may have expired or been invalidated. Run cloud login again for this Cloud.'
      : this.options.cloudToken ? 'Cloud rejected its access token. Verify the saved token for this private Cloud; a membership Cloud requires account login or a device invitation.'
      : 'Cloud rejected device-key authentication. Check the device access key, device ID and Cloud address, or request a new invitation from Terminal > Let Agent connect.';
    return Object.assign(new CliError(original.code, `${reason}${fallback} Device: ${this.options.deviceId}; stage: ${this.stage}; transport: ${this.attemptedTransport ?? this.options.transport}.`, original.exitCode, data),
      { cause: original.cause ?? original });
  }

  private result(client: DeviceClient, transport: 'relay' | 'p2p' | 'turn'): CloudDeviceClient {
    const establishmentMs = Math.round(performance.now() - this.startedAt);
    client.expectedDeviceId = this.options.deviceId;
    client.transport = transport;
    client.connectionDiagnostics = () => ({ source: 'inline', requestedTransport: this.options.transport, transport,
      p2pAttempts: this.p2pAttempts, turnAttempts: this.turnAttempts, iceCandidates: this.iceCandidates,
      fallbackReason: this.fallbackReason, establishmentMs, relayUsage: this.relayUsage });
    return { client, transport, close: () => this.close() };
  }

  async establish(): Promise<CloudDeviceClient> {
    await this.connectCloud();
    if (this.options.transport === 'auto' || this.options.transport === 'p2p') {
      const p2p = await this.establishICE('p2p');
      if (p2p) return p2p;
    }
    if (this.options.transport === 'auto' || this.options.transport === 'turn') {
      const turn = await this.establishICE('turn');
      if (turn) return turn;
    }
    return this.establishRelay();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failPending('连接已关闭。');
    // 先完成控制面的关闭握手，保证 channel.ready 已到达 Cloud。
    // 先关直连会让 agent 的断开信号抢在延迟的确认消息之前到达，误记为建立失败。
    const ws = this.ws;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { ws.terminate(); resolve(); }, 2000);
        ws.once('close', () => { clearTimeout(timer); resolve(); });
        ws.close();
      });
    }
    if (this.relayListener) {
      const listener = this.relayListener;
      this.relayListener = undefined;
      // server.close 只等连接排空；握手残留等不关闭的连接必须先销毁，否则进程无法退出。
      for (const socket of this.relaySockets) socket.destroy();
      this.relaySockets.clear();
      await new Promise<void>(resolve => listener.close(() => resolve()));
    }
    for (const socket of this.activeChannels.values()) socket.destroy();
    this.activeChannels.clear();
    await this.stopP2P();
    this.ws = undefined;
  }

  // ---- P2P / 中继建立 ----

  private async establishICE(transport: 'p2p' | 'turn'): Promise<CloudDeviceClient | null> {
    const forced = this.options.transport === transport;
    const failureCode = transport === 'turn' ? 'TURN_UNAVAILABLE' : 'P2P_UNAVAILABLE';
    for (let attempt = 0; attempt < P2P_ATTEMPTS; attempt++) {
      let opened: ChannelOpenedMessage;
      try {
        opened = await this.requestChannel(transport);
      } catch (err) {
        if (err instanceof CliError && !RETRYABLE_ICE_ERRORS.has(err.code)) throw err;
        if (!this.ws || this.ws.readyState !== this.ws.OPEN) throw err;
        if (attempt + 1 < P2P_ATTEMPTS) continue;
        if (forced) throw Object.assign(new CliError(failureCode, `ICE signaling failed after ${P2P_ATTEMPTS} attempts. Cause: ${err instanceof Error ? err.message : String(err)}. Check the Cloud connection.`, 3), { cause: err });
        this.fallbackReason = 'SIGNAL_TIMEOUT'; return null;
      }
      if (!opened.ok || opened.transport !== transport || !opened.iceServers?.length) {
        // 鉴权与设备归属错误必须直接返回，不能被下一种传输掩盖。
        if (!opened.ok && !['P2P_UNAVAILABLE', 'TURN_UNAVAILABLE'].includes(opened.error ?? '')) throw connectionError(opened.error ?? 'CHANNEL_FAILED', opened.errorMessage, opened.errorDetails);
        if (forced) {
          throw connectionError(opened.error ?? failureCode, opened.errorMessage, opened.errorDetails);
        }
        if (opened.ok && opened.channelId !== undefined) {
          this.send({ type: 'channel.close', channelId: opened.channelId, reason: '降级为中继' });
        }
        if (transport === 'p2p') this.fallbackReason = 'P2P_UNAVAILABLE';
        return null;
      }
      try {
        if (transport === 'turn') this.turnAttempts++; else this.p2pAttempts++;
        const channelId = opened.channelId!;
        this.stage = 'ice-connect';
        const iceServers = transport === 'p2p' && this.options.stunServer
          ? [{ urls: [stunUrl(this.options.stunServer.slice(0, this.options.stunServer.lastIndexOf(':')).replace(/^\[|\]$/g, ''), Number(this.options.stunServer.slice(this.options.stunServer.lastIndexOf(':') + 1)))] }]
          : opened.iceServers;
        const entry: { peer: P2PPeer; failed?: string } = {
          peer: new P2PPeer(channelId, iceServers, message => this.send(message), channel => channel.close(), error => { entry.failed = error; }, transport === 'turn' ? 'relay' : 'all'),
        };
        this.p2pPeers.set(channelId, entry);
        entry.peer.offer();
        await this.waitP2P(entry, transport);
        const bindPort = await this.startP2PListener(entry.peer);
        const client = new DeviceClient(`http://127.0.0.1:${bindPort}/`, this.options.deviceToken);
        if (this.options.clientId) client.clientId = this.options.clientId;
        client.expectedDeviceId = this.options.deviceId;
        this.stage = 'device-rpc';
        await client.capabilities(P2P_PROBE_TIMEOUT_MS);
        this.iceCandidates = entry.peer.candidateTypes() ?? null;
        // 一端使用 relay 即已经过 TURN；同机互通可能选中 srflx ↔ relay。
        if (transport === 'turn' && (!this.iceCandidates || !Object.values(this.iceCandidates).includes('relay')))
          throw new Error(`TURN connection did not select relay candidates (local=${this.iceCandidates?.local ?? 'missing'}, remote=${this.iceCandidates?.remote ?? 'missing'})`);
        if (transport === 'p2p') this.fallbackReason = null;
        this.send({ type: 'channel.ready', channelId });
        return this.result(client, transport);
      } catch (err) {
        const securityError = err instanceof CliError && !RETRYABLE_ICE_ERRORS.has(err.code);
        this.iceCandidates = null;
        this.fallbackReason = transport === 'turn' ? 'TURN_FAILED' : err instanceof Error && err.message === 'ICE connection timeout' ? 'ICE_TIMEOUT' : 'P2P_FAILED';
        if (!securityError && opened.channelId !== undefined) this.send({ type: 'p2p.error', channelId: opened.channelId, error: this.fallbackReason });
        await this.stopP2P();
        if (opened.channelId !== undefined) {
          this.send({ type: 'channel.close', channelId: opened.channelId, reason: 'ICE connection failed' });
        }
        if (securityError) throw err;
        if (attempt + 1 < P2P_ATTEMPTS) continue;
        if (forced) throw Object.assign(new CliError(failureCode, `ICE connection failed after ${P2P_ATTEMPTS} attempts. Cause: ${err instanceof Error ? err.message : String(err)}. Check STUN/TURN and UDP connectivity at both ends.`, 3), { cause: err });
        return null; // 回落中继
      }
    }
    return null;
  }

  private async establishRelay(): Promise<CloudDeviceClient> {
    const port = await this.startRelayListener();
    // 预检通道：cloud 对离线设备会立即拒绝，把原因（如「设备不在线」）直接抛给调用方，
    // 避免每条命令都要等本地 WS 握手超时才发现隧道不可用；daemon 也据此走重连退避。
    const probe = await this.requestChannel('relay');
    if (!probe.ok) {
      const error = connectionError(probe.error ?? 'AGENT_UNAVAILABLE', probe.errorMessage, probe.errorDetails);
      await this.close();
      throw error;
    }
    if (probe.channelId !== undefined) {
      this.send({ type: 'channel.close', channelId: probe.channelId, reason: '预检完成' });
    }
    const client = new DeviceClient(`http://127.0.0.1:${port}/`, this.options.deviceToken);
    if (this.options.clientId) client.clientId = this.options.clientId;
    client.expectedDeviceId = this.options.deviceId;
    // 中继也验证实际 RPC，不能只凭 Cloud 可达就报告设备连接成功。
    this.stage = 'device-rpc';
    await client.capabilities();
    return this.result(client, 'relay');
  }

  // ---- cloud 连接与控制面 ----

  private connectCloud(): Promise<void> {
    let url: string;
    try {
      url = normalizeCloudUrl(this.options.cloudUrl);
    } catch (err) {
      return Promise.reject(new CliError('INVALID_URL', (err as Error).message, 2));
    }
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { handshakeTimeout: HELLO_TIMEOUT_MS });
      this.ws = ws;
      const fail = (message: string, code = 'CONNECTION_FAILED', data?: unknown) => {
        const error = new CliError(code, message, 3, data);
        this.helloWaiter?.reject(error);
        this.failPending(message);
      };
      const timer = setTimeout(() => fail('Cloud did not complete the handshake within 10 seconds. Check the Cloud address, network and proxy.'), HELLO_TIMEOUT_MS);
      this.helloWaiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: err => { clearTimeout(timer); reject(err); },
        timer,
      };
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'cli', ...(this.options.accessCredential
          ? { deviceId: this.options.deviceId, access: this.accessRequest() }
          : { ...(this.options.memberClient ? { client: this.options.memberClient } : {}), ...(this.options.cloudToken ? { token: this.options.cloudToken } : { guest: true, deviceId: this.options.deviceId }) }) }));
      });
      ws.on('message', (data: RawData, isBinary: boolean) => this.onMessage(data, isBinary));
      ws.on('error', (error: NodeJS.ErrnoException) => fail(`Cannot connect to Cloud: ${error.message}. Check the Cloud address, DNS, certificate and network.`, 'CONNECTION_FAILED', { causeCode: error.code }));
      ws.on('close', (code, reason) => {
        this.helloWaiter?.reject(new CliError('CONNECTION_FAILED', `Cloud closed the connection before authentication completed (WebSocket ${code}${reason.length ? `: ${reason.toString()}` : ''}). Check the Cloud service and network.`, 3));
        this.helloWaiter = undefined;
        if (!this.closed) {
          fail('与 cloud 的连接已断开。');
          this.options.onDisconnected?.();
        }
      });
    });
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    const buffer = toBuffer(data);
    if (isBinary) {
      const frame = decodeDataFrame(buffer);
      if (!frame) return;
      const socket = this.activeChannels.get(frame.channelId);
      if (socket) {
        if (socket.writableLength + frame.payload.length > MAX_RELAY_BUFFERED_BYTES) socket.destroy();
        else socket.write(frame.payload);
      }
      return;
    }
    const message = parseCloudMessage(buffer.toString('utf8'));
    if (!message) return;
    if (message.type === 'relay.usage') { this.relayUsage = message.usage; return; }

    if (message.type === 'access.challenge' && this.helloWaiter && this.options.accessCredential) {
      if (message.deviceId !== this.options.deviceId) { this.helloWaiter.reject(connectionError('ACCESS_DENIED')); return; }
      const access = this.accessRequest(), key = this.options.accessCredential.key;
      const proof = this.options.invitation ? invitationProof(this.options.invitation.secret, access, message, key, this.options.clientName ?? 'Agent')
        : accessProof(key, access, message);
      this.send({ type: 'access.proof', requestId: message.requestId, proof }); return;
    }

    if (message.type === 'guest.challenge' && this.helloWaiter && !this.options.cloudToken) {
      if (message.deviceId !== this.options.deviceId || !this.options.deviceToken) {
        const waiter = this.helloWaiter; this.helloWaiter = undefined;
        waiter.reject(new CliError('TOKEN_REQUIRED', '游客连接需要设备访问秘钥，请使用 device connect --token-prompt。', 2)); return;
      }
      this.send({ type: 'guest.proof', requestId: message.requestId, proof: guestProof(this.options.deviceToken, message.deviceId, message.requestId, message.nonce) });
      return;
    }

    if (message.type === 'helloAck') {
      const waiter = this.helloWaiter;
      this.helloWaiter = undefined;
      if (!waiter) return;
      if (message.ok && this.options.accessCredential) {
        const grant = message.access, saved = this.options.accessCredential;
        if (!grant || grant.id !== saved.id || grant.clientId !== saved.clientId || grant.mode !== saved.mode
          || grant.expiresAt !== null && grant.expiresAt <= Date.now()) {
          waiter.reject(connectionError('ACCESS_DENIED')); return;
        }
        this.options.accessCredential = { ...saved, ...grant }; delete this.options.invitation;
        void Promise.resolve().then(() => this.options.onAuthorized?.(grant)).then(waiter.resolve, waiter.reject);
      } else if (message.ok) waiter.resolve();
      else waiter.reject(connectionError(message.code ?? 'AUTH_FAILED', message.error));
      return;
    }

    if (message.type === 'channel.opened') {
      const pending = this.pendingOpens.get(message.requestId);
      if (!pending) return;
      this.pendingOpens.delete(message.requestId);
      clearTimeout(pending.timer);
      if (message.ok && pending.socket && message.channelId !== undefined) {
        this.bindChannel(message.channelId, pending.socket);
      }
      pending.resolve(message);
      return;
    }

    if (message.type === 'channel.closed') {
      const p2p = this.p2pPeers.get(message.channelId);
      if (p2p) {
        p2p.failed = message.reason ?? 'P2P channel closed';
        p2p.peer.close();
        this.p2pPeers.delete(message.channelId);
        void this.stopP2P();
        // P2P 数据面被关闭即隧道不可用，通知常驻进程重建。
        if (!this.closed) this.options.onDisconnected?.();
      }
      const socket = this.activeChannels.get(message.channelId);
      if (socket) {
        this.activeChannels.delete(message.channelId);
        socket.destroy();
      }
      return;
    }

    if (message.type === 'p2p.offer' || message.type === 'p2p.answer' || message.type === 'p2p.candidate' || message.type === 'p2p.close' || message.type === 'p2p.error') {
      this.p2pPeers.get(message.channelId)?.peer.handleSignal(message);
      return;
    }

    if (message.type === 'error') {
      const error = connectionError(message.code, message.message);
      if (this.helloWaiter) this.helloWaiter.reject(error);
      for (const pending of this.pendingOpens.values()) { clearTimeout(pending.timer); pending.reject(error); }
      this.pendingOpens.clear();
    }
  }

  private requestChannel(transport: 'relay' | 'p2p' | 'turn', socket?: net.Socket): Promise<ChannelOpenedMessage> {
    this.stage = 'channel-open'; this.attemptedTransport = transport;
    const ws = this.ws;
    if (!ws || ws.readyState !== ws.OPEN || this.closed) {
      return Promise.reject(new CliError('CONNECTION_FAILED', '与 cloud 的连接不可用。', 3));
    }
    const requestId = randomUUID();
    return new Promise<ChannelOpenedMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOpens.delete(requestId);
        reject(new CliError('CHANNEL_FAILED', 'Cloud did not confirm the device channel within 15 seconds. Check Terminal connectivity and retry.', 3));
      }, CHANNEL_TIMEOUT_MS);
      this.pendingOpens.set(requestId, { resolve, reject, timer, socket });
      this.send({ type: 'channel.open', requestId, deviceId: this.options.deviceId, transport });
    });
  }

  private send(message: CloudControlMessage): void {
    if (this.ws && this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(message));
  }

  private accessRequest(): AccessRequest {
    const grant = this.options.accessCredential!;
    return { kind: this.options.invitation ? 'invite' : 'grant', id: grant.id, clientId: grant.clientId };
  }

  private failPending(reason: string): void {
    for (const [requestId, pending] of [...this.pendingOpens]) {
      clearTimeout(pending.timer);
      pending.reject(new CliError('CONNECTION_FAILED', reason, 3));
      this.pendingOpens.delete(requestId);
    }
    for (const socket of this.activeChannels.values()) socket.destroy();
    this.activeChannels.clear();
  }

  // ---- relay 数据面 ----

  private async startRelayListener(): Promise<number> {
    const listener = net.createServer(socket => this.onRelayConnection(socket));
    listener.on('connection', socket => {
      this.relaySockets.add(socket);
      socket.once('close', () => this.relaySockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', () => {
        listener.removeListener('error', reject);
        listener.on('error', () => {});
        resolve();
      });
    });
    this.relayListener = listener;
    const address = listener.address();
    return typeof address === 'object' && address ? address.port : 0;
  }

  private onRelayConnection(socket: net.Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.requestChannel('relay', socket)
      // cloud 拒绝（设备离线/封禁/超限）时必须立即断开本地连接，否则对端 WS 只能等握手超时。
      .then(opened => { if (!opened.ok) { this.relayError = connectionError(opened.error ?? 'AGENT_UNAVAILABLE', opened.errorMessage, opened.errorDetails); socket.destroy(); } })
      .catch(() => socket.destroy());
  }

  private bindChannel(channelId: number, socket: net.Socket): void {
    this.activeChannels.set(channelId, socket);
    this.send({ type: 'channel.ready', channelId });
    const ws = this.ws;
    socket.on('data', chunk => {
      if (!ws || ws.readyState !== ws.OPEN || ws.bufferedAmount + chunk.length + 4 > MAX_RELAY_BUFFERED_BYTES) {
        socket.destroy();
        return;
      }
      ws.send(encodeDataFrame(channelId, chunk));
    });
    socket.on('close', () => {
      if (this.activeChannels.delete(channelId)) {
        this.send({ type: 'channel.close', channelId, reason: '客户端连接关闭' });
      }
    });
    socket.on('error', () => { /* close 事件统一处理 */ });
  }

  // ---- P2P 数据面 ----

  private async waitP2P(entry: { peer: P2PPeer; failed?: string }, transport: 'p2p' | 'turn'): Promise<void> {
    const deadline = Date.now() + ((transport === 'turn' ? this.options.turnTimeoutMs : this.options.p2pTimeoutMs) ?? P2P_PROBE_TIMEOUT_MS);
    while (Date.now() < deadline) {
      if (entry.failed) throw new Error(entry.failed);
      if (entry.peer.connected()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('ICE connection timeout');
  }

  private async startP2PListener(peer: P2PPeer): Promise<number> {
    const listener = net.createServer(socket => {
      this.p2pSockets.add(socket);
      socket.once('close', () => this.p2pSockets.delete(socket));
      try { bridgeDataChannel(peer.createDataChannel(), socket); }
      catch { socket.destroy(); }
    });
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', () => { listener.removeListener('error', reject); resolve(); });
    });
    this.p2pListener = listener;
    const address = listener.address();
    return typeof address === 'object' && address ? address.port : 0;
  }

  private async stopP2P(): Promise<void> {
    for (const socket of this.p2pSockets) socket.destroy();
    this.p2pSockets.clear();
    const listener = this.p2pListener;
    this.p2pListener = undefined;
    // 必须在首次 await 前移除本轮资源；延迟的关闭回调不能误关下一次重试的新 Peer。
    for (const [channelId, entry] of this.p2pPeers) {
      this.send({ type: 'p2p.close', channelId, reason: 'CLI closed' });
      this.send({ type: 'channel.close', channelId, reason: 'CLI closed' });
      entry.peer.close();
      this.p2pPeers.delete(channelId);
    }
    if (listener) await new Promise<void>(resolve => listener.close(() => resolve()));
  }
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

function connectionError(code: string, message?: string, data?: ChannelOpenedMessage['errorDetails']): CliError {
  const hints: Record<string, string> = {
    RELAY_ACCOUNT_REQUIRED: 'This Terminal is not bound to an account, so Cloud relay and TURN are unavailable. Direct P2P is free: use --transport p2p. To enable relay, sign in and bind this device in Terminal > Account. An authorized Agent does not need a separate sign-in.',
    RELAY_QUOTA_EXCEEDED: 'The device owner account has used its monthly relay allowance. Use --transport p2p, wait for the next UTC month, or check the allowance in Terminal > Account. Direct traffic is free; existing connections remain active.',
    CLOUD_RELAY_QUOTA_EXCEEDED: 'The Cloud service has reached its total monthly relay budget. Contact the Cloud administrator or use --transport p2p. This is a service budget, not your account allowance. Existing connections remain active.',
    INVITE_INVALID: 'The device invitation is invalid. Copy a new invitation from Terminal > Let Agent connect.',
    INVITE_USED: 'This invitation has already been redeemed. Reconnect using the saved device authorization, or request a new invitation for another client.',
    INVITE_EXPIRED: 'The invitation expired before redemption. Create a new invitation in Terminal > Let Agent connect.',
    ACCESS_DENIED: 'Terminal rejected this device authorization proof. Verify that the saved authorization belongs to this device, or request a new invitation.',
    ACCESS_NOT_FOUND: 'Terminal no longer has this device authorization. It may have been removed or Terminal settings may have been reset. Request a new invitation.',
    ACCESS_REVOKED: 'The device owner revoked this client or ended this assistance session. Automatic retries cannot restore access. Request a new invitation from the owner.',
    ACCESS_EXPIRED: 'This stored device authorization has expired. Request a new invitation from Terminal > Let Agent connect.',
    ACCESS_UNAVAILABLE: 'Device authorization could not be verified because Terminal connectivity or device ownership changed. Check Terminal connectivity and retry.',
    DEVICE_AUTH_TIMEOUT: 'Terminal did not answer the device authorization challenge within 8 seconds. Check Terminal connectivity and service health, then retry; a timeout does not mean the key is wrong.',
    OWNER_UNAVAILABLE: 'The device owner account is disabled, deleted or unavailable. Check the bound account in Terminal > Account. Device-authorized P2P remains available.',
    IDENTITY_UNAVAILABLE: 'The account service could not be reached or returned an invalid response. Retry later or contact the service administrator. Device-authorized P2P does not require this service.',
    MEMBERSHIP_UNAVAILABLE: 'The account relay allowance could not be verified. Retry later or contact the service administrator. This is not a quota-exhausted response.',
    CLIENT_ACCESS_REVOKED: 'This account client is not authorized or its access was revoked. Run cloud login to authorize this client again, or use an independent invitation from Terminal.',
    LOGIN_REQUIRED: 'Account authentication is missing or expired. Run cloud login again, or use a saved device invitation authorization.',
    GUEST_NOT_REGISTERED: 'This device is not registered for device-key access on this Cloud. Check the device ID and Cloud address, then enable free direct access in Terminal > Account.',
    DEVICE_GUEST_DISABLED: 'Terminal has disabled device-key access. Enable it in Terminal > Account and check the device access key, or request an independent device invitation.',
    GUEST_UNAVAILABLE: 'This older Cloud returned a generic device-key access rejection. It did not identify whether the device is offline, bound, disabled or blocked. Check Terminal and Cloud status; update the Cloud for a specific reason.',
    AUTH_FAILED: 'Authentication was rejected. For device-key access, check the key in Terminal; for account access, run cloud login again; for a private Cloud, check its token.',
    TOKEN_REQUIRED: 'Device-key access requires a device key. Use device connect --token-prompt, or accept an invitation from Terminal > Let Agent connect.',
    INCOMPATIBLE_SERVER: 'The CLI, Cloud or Terminal protocol versions are incompatible. Update them to compatible releases and retry.',
    DEVICE_BANNED: 'This device is blocked by the Cloud administrator. Contact the administrator; signing in or changing transport will not remove the block.',
    DEVICE_OFFLINE: 'Terminal is offline on this Cloud. Keep Terminal running and check its network and Cloud connection, then retry.',
    DEVICE_NOT_OWNED: 'This device does not belong to the signed-in account. Select the correct account/device, or ask the owner for an independent device invitation.',
    DEVICE_MISMATCH: 'The connected Terminal reports a different device ID. Verify the saved device and Cloud address before reconnecting.',
    AGENT_UNAVAILABLE: 'Terminal could not open its local device service. Check the Terminal service and its logs, then retry.',
    AGENT_TIMEOUT: 'Terminal did not confirm channel creation within 10 seconds. Check the Terminal service and Cloud connection, then retry.',
    P2P_UNAVAILABLE: 'A direct P2P channel could not be established. Check Terminal P2P support, STUN and UDP connectivity. Relay requires the device to be bound to an account.',
    TURN_UNAVAILABLE: 'TURN relay is not available on this Cloud or Terminal. Try --transport auto or --transport relay, or ask the administrator to check TURN configuration.',
    RATE_LIMITED: 'Cloud temporarily rejected repeated connection or authentication attempts. Wait one minute, verify the credentials, and retry.',
    CHANNEL_FAILED: 'The device channel could not be established. Check Terminal connectivity and retry.',
  };
  const quota = data && 'usedBytes' in data
    ? ` ${data.scope} relay usage: ${data.usedBytes} / ${data.limitBytes ?? 'unlimited'} bytes; period: ${data.period}; resets at ${data.resetsAt} (UTC).`
    : data ? ` ${data.scope}: ${data.current}/${data.limit}; retry after ${data.retryAfterMs} ms.` : '';
  const reason = hints[code] ?? `Cloud rejected the connection (${code}). Keep this error code and contact the Cloud administrator for details.`;
  const serverMessage = message && message !== code ? message : undefined;
  return new CliError(code, reason + quota + (serverMessage ? ` Server detail: ${serverMessage}` : ''), 3,
    serverMessage ? { ...data, serverMessage } : data);
}
