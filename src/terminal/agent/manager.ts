import net from 'node:net';
import { hostname } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import {
  CLOUD_PROTOCOL_VERSION,
  channelOpenForAgentSchema,
  decodeDataFrame,
  encodeDataFrame,
  normalizeCloudUrl,
  parseCloudMessage,
  type ChannelOpenForAgentMessage,
  type CloudControlMessage,
} from '../../common/cloud/protocol.js';
import { bridgeDataChannel, P2PPeer } from '../../common/cloud/p2p.js';
import { verifyGuestProof } from '../../common/cloud/guest.js';
import type { RelayUsage } from '../../common/cloud/protocol.js';
import { officialCloudUrl } from '../../common/cloud/official.js';
import { startTunnelGateway, type GatewayHandle } from './gateway.js';
import type { AgentConfig, AppConfigStore } from '../config/store.js';
import type { TokenStore } from '../config/token-store.js';
import { AccessError } from '../../common/device-access.js';
import type { DeviceAccessService } from '../services/device-access.js';

const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_RELAY_BUFFERED_BYTES = 16 * 1024 * 1024;

/** 地址校验失败时显示在 Terminal 界面的提示；界面把这一端统称“云平台”。 */
export const INVALID_PLATFORM_URL = '云平台地址无效：远程地址须为 wss://，本机可用 ws://。';

export interface AgentManagerOptions {
  offline?: boolean;
  access?: DeviceAccessService;
  memberGrants?: import('../../common/cloud/member-access.js').MemberGrants;
  configStore: AppConfigStore;
  tokenStore: TokenStore;
  /** 由服务端身份 provider 提供；agent 不再自行生成或持久化 deviceId。 */
  deviceId: string;
  mainPort: () => number;
  version: string;
  capabilities: () => string[];
}

export interface AgentChannelStatus {
  channelId: number;
  transport: 'relay' | 'p2p' | 'turn';
  since: string;
}

export interface AgentStatus {
  enabled: boolean;
  deviceId?: string;
  cloudUrl?: string;
  connected: boolean;
  p2pAvailable: boolean;
  lastError?: string;
  pairingCode?: string;
  pairingStatus?: 'pending' | 'guest' | 'paired' | 'unpaired';
  relayUsage?: RelayUsage;
  channels: AgentChannelStatus[];
}

interface ChannelEntry {
  accessId?: string;
  transport: 'relay' | 'p2p' | 'turn';
  since: string;
  socket?: net.Socket;
  peer?: P2PPeer;
  sockets?: Set<net.Socket>;
}

/**
 * device-agent：把本机 endlesst-terminal 以唯一 deviceId 注册到 endlesst-cloud。
 * - 出站 WSS（NAT 友好），心跳保活，指数退避重连，重连后重新注册。
 * - relay 通道：net.connect 本机网关（源地址 127.0.0.2，强制 bearer 鉴权），
 *   socket 与 WS 二进制帧互转。
 * - p2p 通道：Cloud 转发 ICE 信令，可靠有序 DataChannel 承载本机网关字节流。
 */
export class AgentManager {
  private enabled = false;
  private stopped = false;
  private authFailed = false;
  private connected = false;
  private cloudUrl = '';
  private registrationToken = '';
  private enrolling = false;
  private enrollmentRecoveryAttempted = false;
  private pairingCode = '';
  private guestEnabled = false;
  private relayUsage?: RelayUsage;
  private pairingStatus: 'pending' | 'guest' | 'paired' | 'unpaired' = 'unpaired';
  private mode: AgentConfig['mode'] = 'official';
  private deviceId = '';
  private deviceName = '';
  private p2pAvailable = true;
  private lastError?: string;
  private backoffMs = 1_000;
  private reconnectTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private ws?: WebSocket;
  private gateway?: GatewayHandle;
  private readonly channels = new Map<number, ChannelEntry>();
  private readonly openingChannels = new Set<number>();

  constructor(private readonly options: AgentManagerOptions) {}

  async start(): Promise<void> {
    if (this.options.offline) return;
    let config = await this.options.configStore.readAgentConfig();
    this.enabled = config.enabled;
    this.stopped = false;
    this.authFailed = false;
    this.enrollmentRecoveryAttempted = false;
    this.lastError = undefined;
    this.mode = config.mode;
    if (!config.enabled) return;
    // 官方云平台默认走免费连接（游客）：新设备不需要账号，也没有管理员审批环节。
    // 已归属账号的设备不重复登记；免密启动时无法证明设备身份，只能靠账号绑定或先生成秘钥。
    const officialFreeAccess = config.mode === 'official' && config.registrationState !== 'paired' && this.options.tokenStore.authRequired();
    if (!config.registrationToken || (officialFreeAccess && !config.guestEnabled)) {
      config = {
        ...config,
        ...(config.registrationToken ? {} : { registrationToken: randomBytes(32).toString('hex'), registrationState: 'unpaired' as const }),
        ...(officialFreeAccess ? { guestEnabled: true } : {}),
      };
      await this.options.configStore.writeAgentConfig(config);
    }
    this.registrationToken = config.registrationToken;
    this.guestEnabled = config.guestEnabled;
    this.relayUsage = undefined;
    this.enrolling = config.registrationState === 'unpaired';
    this.pairingStatus = config.registrationState;
    this.pairingCode = config.registrationState !== 'paired' ? randomBytes(4).toString('hex').toUpperCase() : '';
    this.deviceName = config.name || hostname();
    this.deviceId = this.options.deviceId;
    try {
      if (config.mode === 'official') {
        this.cloudUrl = normalizeCloudUrl(officialCloudUrl());
      } else {
        this.cloudUrl = normalizeCloudUrl(config.cloudUrl);
      }
    } catch (error) {
      this.lastError = INVALID_PLATFORM_URL;
      console.warn(`cloud agent 注册失败：${error instanceof Error ? error.message : this.lastError}`);
      return;
    }
    if (!this.options.tokenStore.authRequired()) {
      console.warn('cloud agent 已启用，但服务端处于免密模式：经 cloud 中继的连接不会校验秘钥，请确认 cloud 可信。');
    }
    await this.ensureGateway();
    this.connect();
  }

  /** 按当前持久化配置重建连接；配置 enabled=false 时停止并保持关闭。 */
  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** 合并写入 agent 配置并立即按新配置重连；cloud 地址非法时抛错且不改配置。 */
  async configure(patch: Partial<AgentConfig>): Promise<AgentConfig> {
    if (this.options.offline) throw new Error("Offline mode");
    const current = await this.options.configStore.readAgentConfig();
    const next: AgentConfig = {
      enabled: patch.enabled ?? current.enabled,
      guestEnabled: patch.guestEnabled ?? current.guestEnabled,
      mode: patch.mode ?? (patch.cloudUrl !== undefined ? 'custom' : current.mode),
      cloudUrl: patch.cloudUrl ?? current.cloudUrl,
      registrationToken: patch.registrationToken ?? current.registrationToken,
      registrationState: patch.registrationToken !== undefined ? (patch.registrationToken ? 'paired' : 'unpaired') : patch.registrationState ?? current.registrationState,
      name: patch.name ?? current.name,
    };
    if (next.guestEnabled && !this.options.tokenStore.authRequired()) throw new Error('免费云端连接需要启用设备访问秘钥，请先在访问权限中生成。');
    if (next.cloudUrl) normalizeCloudUrl(next.cloudUrl);
    await this.options.configStore.writeAgentConfig(next);
    await this.restart();
    return next;
  }

  /** 供本机管理界面读取完整 agent 配置（含设备注册凭据，仅限 localhost 管理入口暴露）。 */
  async readConfig(): Promise<AgentConfig> {
    const config = await this.options.configStore.readAgentConfig();
    return this.options.offline ? { ...config, enabled: false } : config;
  }

  /**
   * 本次注册是否按免费连接（游客）登记：官方云平台默认开启，自建云由本机显式启用。
   * 设备归属不改变本机授权开关；密钥连接仍需证明设备身份，免密启动时不可用。
   */
  private get freeAccess(): boolean {
    return this.guestEnabled && this.options.tokenStore.authRequired();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.closeWebSocket();
    for (const channelId of new Set([...this.channels.keys(), ...this.openingChannels])) this.closeChannel(channelId, 'agent 已停止');
    this.options.memberGrants?.clear();
    if (this.gateway) {
      await this.gateway.close().catch(() => {});
      this.gateway = undefined;
    }
  }

  status(): AgentStatus {
    return {
      enabled: this.enabled,
      ...(this.enabled ? { deviceId: this.deviceId, ...(this.mode === 'custom' ? { cloudUrl: this.cloudUrl } : {}) } : {}),
      connected: this.connected,
      p2pAvailable: this.p2pAvailable,
      ...(this.enabled ? { pairingStatus: this.pairingStatus, ...(this.pairingCode ? { pairingCode: this.pairingCode } : {}) } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.relayUsage ? { relayUsage: this.relayUsage } : {}),
      channels: [...this.channels.entries()].map(([channelId, channel]) => ({
        channelId,
        transport: channel.transport,
        since: channel.since,
      })),
    };
  }

  // ---- 连接生命周期 ----

  private connect(): void {
    if (this.stopped || this.authFailed) return;
    this.lastError = undefined;
    const ws = new WebSocket(this.cloudUrl);
    this.ws = ws;

    ws.on('open', () => {
      if (this.enrolling) this.send({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'enroll' });
      else this.send({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'agent', deviceId: this.deviceId, token: this.registrationToken });
    });

    ws.on('message', (data: unknown, isBinary: boolean) => {
      if (this.ws !== ws) return;
      if (isBinary) {
        this.routeFrame(data as Buffer);
        return;
      }
      const message = parseCloudMessage(String(data));
      if (message) void this.handleControl(message).catch(() => { this.lastError = 'Cloud control request failed'; });
    });

    ws.on('error', () => { /* close 事件统一处理 */ });

    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.connected = false;
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
      for (const channelId of new Set([...this.channels.keys(), ...this.openingChannels])) this.closeChannel(channelId, '与 cloud 的连接已断开');
      this.options.memberGrants?.clear();
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.authFailed) return;
    const jitter = this.backoffMs * (0.8 + 0.4 * Math.random());
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
      this.connect();
    }, jitter);
  }

  private closeWebSocket(): void {
    const ws = this.ws;
    this.ws = undefined;
    if (!ws) return;
    try { ws.terminate(); } catch { /* 忽略 */ }
  }

  private send(message: CloudControlMessage): void {
    if (this.ws && this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(message));
  }

  private async handleControl(message: CloudControlMessage): Promise<void> {
    if (message.type === 'helloAck') {
      if (!message.ok) {
        // 云端解绑或丢失登记后，以原身份重新申请；已有凭据仍由云端核验，避免覆盖其他归属。
        if (message.code === 'AUTH_FAILED' && !this.enrolling && !this.enrollmentRecoveryAttempted) {
          this.enrollmentRecoveryAttempted = true;
          this.enrolling = true;
          this.pairingStatus = 'unpaired';
          this.pairingCode = randomBytes(4).toString('hex').toUpperCase();
          this.closeWebSocket();
          this.connect();
          return;
        }
        const retry = message.code === 'DEVICE_BANNED' || message.code === 'RATE_LIMITED';
        this.authFailed = !retry;
        // 协议不兼容的原文带内部组件名，界面只说明该怎么处理。
        this.lastError = message.code === 'INCOMPATIBLE_SERVER' ? '云平台协议版本不兼容，请升级 Terminal 或云平台后重试。' : message.error ?? '云平台拒绝连接。';
        console.warn(`cloud agent 注册失败：${message.error ?? this.lastError}`);
        this.closeWebSocket();
        if (retry) this.scheduleReconnect();
        return;
      }
      if (this.enrolling) {
        this.send({ type: 'enroll.request', deviceId: this.deviceId, name: this.deviceName, credentialHash: createHash('sha256').update(this.registrationToken).digest('hex'), pairingCode: this.pairingCode, guest: this.freeAccess });
        return;
      }
      this.send({
        type: 'register',
        deviceId: this.deviceId,
        name: this.deviceName,
        version: this.options.version,
        capabilities: this.options.capabilities(),
        p2p: this.p2pAvailable,
        guest: this.freeAccess,
        ...(this.pairingCode ? { pairingCode: this.pairingCode } : {}),
      });
      return;
    }

    if (message.type === 'enroll.result') {
      if (message.status === 'pending') {
        this.pairingStatus = 'pending';
        // 会员云没有管理员审批入口，停在 pending 只能靠本机配对码绑定账号解决。
        this.lastError = this.mode === 'official'
          ? '官方云平台无需审批：请先生成设备访问秘钥以启用免费连接，或登录账号由本机配对码绑定。'
          : '正在等待云平台管理员审批配对申请。';
      } else if (message.status === 'approved') {
        void this.finishEnrollment(message.access === 'guest' ? 'guest' : 'paired').catch(error => {
          this.lastError = error instanceof Error ? error.message : '无法保存设备注册凭据。';
          this.authFailed = true;
          this.closeWebSocket();
        });
      } else {
        this.authFailed = true;
        this.pairingStatus = 'unpaired';
        this.lastError = message.error ?? '配对申请被拒绝。';
        this.closeWebSocket();
      }
      return;
    }

    if (message.type === 'registerAck') {
      if (message.ok) {
        this.relayUsage = message.relayUsage;
        if (message.access === 'account' && this.pairingStatus === 'guest') void this.markClaimed();
        this.connected = true;
        this.enrollmentRecoveryAttempted = false;
        this.backoffMs = 1_000;
        this.heartbeatTimer = setInterval(() => this.send({ type: 'heartbeat', ts: Date.now() }), HEARTBEAT_INTERVAL_MS);
        console.log(`cloud agent 已注册：deviceId=${this.deviceId} -> ${this.mode === 'official' ? '官方 Cloud' : this.cloudUrl}`);
      } else {
        this.lastError = message.error ?? '云平台注册失败。';
        console.warn(`cloud agent 注册失败：${this.lastError}`);
        const retry = message.code === 'DEVICE_ALREADY_ONLINE' || message.code === 'DEVICE_BANNED' || message.code === 'RATE_LIMITED' || message.code === 'PERSIST_FAILED';
        this.authFailed = !retry;
        this.closeWebSocket();
        if (retry) this.scheduleReconnect();
      }
      return;
    }

    if (message.type === 'access.verify') {
      try {
        if (!this.options.access) throw new AccessError('ACCESS_UNAVAILABLE');
        const grant = await this.options.access.verify(message.access, message, message.proof);
        this.send({ type: 'access.verified', requestId: message.requestId, ok: true, grant });
      } catch (error) {
        this.send({ type: 'access.verified', requestId: message.requestId, ok: false, code: error instanceof AccessError ? error.code : 'ACCESS_UNAVAILABLE' });
      }
      return;
    }
    if (message.type === 'guest.verify') {
      this.send({ type: 'guest.verified', requestId: message.requestId, ok: this.freeAccess
        && message.deviceId === this.deviceId && verifyGuestProof(this.options.tokenStore.current(), this.deviceId, message.requestId, message.nonce, message.proof) });
      return;
    }
    if (message.type === 'device.claimed') { void this.markClaimed(); return; }
    if (message.type === 'relay.usage') { this.relayUsage = message.usage; return; }

    // 'channel.open' 的 agent 变体（带 channelId、transport 与 ICE 配置）。
    if (message.type === 'channel.open' && 'channelId' in message) {
      const request = channelOpenForAgentSchema.parse(message);
      void this.handleChannelOpen(request);
      return;
    }

    if (message.type === 'channel.close' && 'channelId' in message) {
      this.closeChannel(message.channelId, message.reason);
      return;
    }
    if (message.type === 'channel.closed') {
      this.closeChannel(message.channelId, message.reason);
      return;
    }
    if (message.type === 'p2p.offer' || message.type === 'p2p.answer' || message.type === 'p2p.candidate' || message.type === 'p2p.close' || message.type === 'p2p.error') {
      this.channels.get(message.channelId)?.peer?.handleSignal(message);
      return;
    }
  }

  private async finishEnrollment(state: 'guest' | 'paired'): Promise<void> {
    const current = await this.options.configStore.readAgentConfig();
    if (current.registrationToken !== this.registrationToken) return;
    await this.options.configStore.writeAgentConfig({ ...current, registrationState: state });
    this.enrolling = false;
    this.pairingStatus = state;
    if (state === 'paired') this.pairingCode = '';
    this.lastError = undefined;
    this.closeWebSocket();
    this.connect();
  }

  /** 账号接管保留注册凭据与当前通道，不重新连接或重置 deviceId。 */
  private async markClaimed(): Promise<void> {
    this.pairingStatus = 'paired'; this.pairingCode = ''; this.relayUsage = undefined;
    try {
      const current = await this.options.configStore.readAgentConfig();
      if (current.registrationToken === this.registrationToken) await this.options.configStore.writeAgentConfig({ ...current, registrationState: 'paired' });
    } catch { this.lastError = '账号已绑定，但本机状态保存失败，请检查配置目录。'; }
  }

  // ---- 通道处理 ----

  revokeAccess(id: string, code: 'ACCESS_REVOKED' | 'ACCESS_EXPIRED'): void {
    for (const [channelId, channel] of this.channels) if (channel.accessId === id) this.closeChannel(channelId, code);
    this.send({ type: 'access.revoked', id, code });
  }

  private async handleChannelOpen(request: ChannelOpenForAgentMessage): Promise<void> {
    const { channelId, transport, iceServers } = request;
    this.openingChannels.add(channelId);
    try {
      if (request.accessGrant) {
        if (!this.options.access) throw new AccessError('ACCESS_UNAVAILABLE');
        this.options.access.requireGrant(request.accessGrant.id, request.accessGrant.clientId);
      }
      if (request.memberGrant) {
        if (this.pairingStatus !== 'paired') throw new Error('Account device is not paired');
        this.options.memberGrants?.add(channelId, request.memberGrant);
      }
      const gateway = await this.ensureGateway();
      if (!this.connected || !this.openingChannels.has(channelId)) throw new Error('Channel opening cancelled');
      if (request.accessGrant) this.options.access!.requireGrant(request.accessGrant.id, request.accessGrant.clientId);
      if (transport !== 'relay') {
        if (!iceServers?.length) throw new Error('ICE configuration is missing');
        const sockets = new Set<net.Socket>();
        const usage = { uploadBytes: 0, downloadBytes: 0 };
        const peer = new P2PPeer(channelId, iceServers, message => this.send(message), channel => {
          const socket = net.connect({ port: gateway.port, host: '127.0.0.1' });
          sockets.add(socket);
          socket.once('close', () => sockets.delete(socket));
          socket.once('connect', () => bridgeDataChannel(channel, socket, transport === 'turn' ? (bytes, direction) => {
            usage[direction === 'send' ? 'downloadBytes' : 'uploadBytes'] += bytes;
            this.send({ type: 'channel.usage', channelId, ...usage });
          } : undefined));
          socket.once('error', () => channel.close());
        }, error => {
          this.send({ type: 'p2p.error', channelId, error });
          this.closeChannel(channelId, error);
        }, transport === 'turn' ? 'relay' : 'all');
        this.channels.set(channelId, { transport, since: new Date().toISOString(), peer, sockets, accessId: request.accessGrant?.id });
        this.send({ type: 'channel.openAck', channelId, ok: true });
        return;
      }

      const socket = net.connect({ port: gateway.port, host: '127.0.0.1' });
      this.channels.set(channelId, { transport, since: new Date().toISOString(), socket, accessId: request.accessGrant?.id });
      await new Promise<void>((resolve, reject) => {
        const onClose = () => reject(new Error('Channel opening cancelled'));
        const onError = (err: Error) => { socket.removeListener('close', onClose); reject(err); };
        socket.once('connect', () => { socket.removeListener('error', onError); socket.removeListener('close', onClose); resolve(); });
        socket.once('close', onClose);
        socket.once('error', onError);
      });
      if (!this.connected || !this.openingChannels.has(channelId)) throw new Error('Channel opening cancelled');
      if (request.accessGrant) this.options.access!.requireGrant(request.accessGrant.id, request.accessGrant.clientId);
      socket.on('data', chunk => {
        if (!this.ws || this.ws.readyState !== this.ws.OPEN || this.ws.bufferedAmount + chunk.length + 4 > MAX_RELAY_BUFFERED_BYTES) {
          this.closeChannel(channelId, 'Relay send buffer overflow');
          return;
        }
        this.ws.send(encodeDataFrame(channelId, chunk));
      });
      socket.on('close', () => {
        if (this.channels.has(channelId)) this.closeChannel(channelId, '上游连接已关闭');
      });
      socket.on('error', () => { /* close 事件统一处理 */ });
      this.send({ type: 'channel.openAck', channelId, ok: true });
    } catch (error) {
      this.closeChannel(channelId, '通道初始化失败');
      this.send({
        type: 'channel.openAck',
        channelId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.openingChannels.delete(channelId);
    }
  }

  private closeChannel(channelId: number, reason?: string): void {
    this.openingChannels.delete(channelId);
    this.options.memberGrants?.remove(channelId, reason === 'Client access revoked');
    const channel = this.channels.get(channelId);
    if (!channel) return;
    this.channels.delete(channelId);
    channel.socket?.destroy();
    for (const socket of channel.sockets ?? []) socket.destroy();
    channel.peer?.close();
    if (this.ws && this.ws.readyState === this.ws.OPEN) {
      this.send({ type: 'channel.close', channelId, ...(reason ? { reason } : {}) });
    }
  }

  private routeFrame(data: Buffer): void {
    const frame = decodeDataFrame(data);
    if (!frame) return;
    const channel = this.channels.get(frame.channelId);
    if (!channel?.socket) return;
    if (channel.socket.writableLength + frame.payload.length > MAX_RELAY_BUFFERED_BYTES) {
      this.closeChannel(frame.channelId, 'Local socket send buffer overflow');
      return;
    }
    channel.socket.write(frame.payload);
  }

  // ---- 资源准备 ----

  private async ensureGateway(): Promise<GatewayHandle> {
    if (!this.gateway) {
      this.gateway = await startTunnelGateway(this.options.mainPort());
    }
    return this.gateway;
  }

}
