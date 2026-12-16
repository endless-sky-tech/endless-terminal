import http from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import Fastify from 'fastify';
import {
  CLOUD_PROTOCOL_VERSION,
  channelOpenedSchema,
  channelOpenFromClientSchema,
  parseCloudMessage,
  type StunInfo,
  type ChannelOpenedMessage,
} from '../common/cloud/protocol.js';
import { applyOverrides, loadCloudConfig, saveCloudConfig, DEFAULT_CLOUD_LIMITS, type CloudConfig } from './config.js';
import { ChannelManager } from './channels.js';
import { CloudMetrics } from './metrics.js';
import { DeviceRegistry } from './registry.js';
import { MAX_REQUEST_BODY_BYTES } from '../common/limits.js';
import { CloudSecurityStore } from './security.js';
import { CloudStore } from './store.js';
import { registerCloudAdmin, guardAdminOrigin, type EnrollmentRequestInfo } from './admin.js';
import { MembershipService, type MemberAccess } from './membership.js';
import { MembershipError } from './casdoor.js';
import { registerAccount } from './account.js';
import { credentialHash, memberDeviceToken, type MemberClient } from '../common/cloud/member-access.js';
import { GuestAuthenticator } from './guest.js';
import { DeviceAccessAuthenticator } from './device-access.js';
import { AccessError, type AccessGrant } from '../common/device-access.js';
import { relayPeriod } from '../common/cloud/guest.js';
import { CloudTurnCredentials } from './turn.js';
import { stunUrl, type IceServerConfig } from '../common/ice.js';

interface ConnMeta {
  role?: 'agent' | 'cli' | 'enroll';
  deviceId?: string;
  credentialHash?: string;
  registered?: boolean;
  ip: string;
  p2p?: boolean;
  alive: boolean;
  helloTimer?: NodeJS.Timeout;
  phaseTimer?: NodeJS.Timeout;
  authenticating?: boolean;
  member?: MemberAccess;
  memberToken?: string;
  memberClient?: MemberClient;
  guestDeviceId?: string;
  guestEnabled?: boolean;
  accessDeviceId?: string;
  accessGrant?: AccessGrant;
  accessOwner?: MemberAccess;
}

type TaggedWebSocket = WebSocket & { __meta?: ConnMeta };

export interface CloudServerOptions {
  port?: number;
  host?: string;
  configDir: string;
  version: string;
  /** 启动参数/env 覆盖项（STUN 公网地址等）。 */
  configOverrides?: Partial<CloudConfig>;
}

export interface CloudServerHandle {
  port: number;
  config: CloudConfig;
  registry: DeviceRegistry;
  channels: ChannelManager;
  security: CloudSecurityStore;
  store: CloudStore;
  metrics: CloudMetrics;
  stun?: StunInfo;
  /** 本次启动是否新生成了访问 token（首启提示用）。 */
  tokenGenerated: boolean;
  close(): Promise<void>;
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

function tokensEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

function send(socket: WebSocket, message: unknown): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

function metaOf(conn: WebSocket): ConnMeta | undefined {
  return (conn as TaggedWebSocket).__meta;
}

function p2pOf(conn: WebSocket): boolean {
  return metaOf(conn)?.p2p === true;
}

function clientIp(request: http.IncomingMessage): string {
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '');
  const forwarded = local ? request.headers['x-forwarded-for'] : undefined;
  return (typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : undefined) || request.socket.remoteAddress || 'unknown';
}

/**
 * endlesst-cloud：唯一 ID 设备目录 + CLI/agent 信令路由 + 可选中继数据面。
 * 所有连接均由客户端出站发起（agent/CLI 都可能在 NAT 后）。
 */
export async function startCloudServer(options: CloudServerOptions): Promise<CloudServerHandle> {
  const port = options.port ?? (Number(process.env.ENDLESS_CLOUD_PORT) || 38767);
  const host = options.host ?? '127.0.0.1';

  let config = await loadCloudConfig(options.configDir);
  const tokenGenerated = !config;
  if (!config) {
    config = {
      token: randomBytes(32).toString('hex'), adminOrigin: '', name: 'endlesst-cloud',
      stunAddr: '', stunPort: 3478,
      limits: DEFAULT_CLOUD_LIMITS,
      relay: { bytesPerSecond: null, monthlyBytes: null },
    };
  }
  config = applyOverrides(config, options.configOverrides ?? {});
  await saveCloudConfig(options.configDir, config);
  const membership = config.membership ? new MembershipService(config.membership) : undefined;

  const store = new CloudStore(join(options.configDir, 'cloud.db'), options.configDir);
  try { store.open(); }
  catch (error) { throw new Error(`Cloud 持久层初始化失败（${join(options.configDir, 'cloud.db')}）：${error instanceof Error ? error.message : error}`); }
  const deviceRegistry = new DeviceRegistry(store);
  await deviceRegistry.load();
  const security = new CloudSecurityStore(store, join(options.configDir, 'initial-admin-password'));
  try { await security.load(); }
  catch (error) { store.close(); throw error; }
  const guestAuth = new GuestAuthenticator();
  const accessAuth = new DeviceAccessAuthenticator();
  const metrics = new CloudMetrics(store, config.relay);
  let turnCredentials: CloudTurnCredentials | undefined;
  const getTurnCredentials = () => {
    if (!config.turn) throw new Error('TURN is not configured');
    return turnCredentials ??= new CloudTurnCredentials(config.turn, options.configDir);
  };
  if (config.turn) {
    try { getTurnCredentials(); }
    catch { console.error('TURN credential store is unavailable; Cloud relay remains available'); }
  }
  const channels = new ChannelManager({
    relay: config.relay,
    onRelay: (agent, _cli, bytes, direction) => {
      metrics.relay(bytes, direction);
      const deviceId = metaOf(agent)?.deviceId;
      if (membership && deviceId) store.recordRelayBytes(deviceId, bytes, relayPeriod());
    },
    onReady: transport => metrics.count(transport + '.connected'),
    onClosed: (transport, start, end) => metrics.duration(transport, start, end),
    onP2PFailure: () => metrics.count('p2p.failed'),
    onTurnFailure: () => metrics.count('turn.failed'),
    onRemoved: channelId => turnCredentials?.release(channelId),
  });
  const stun: StunInfo | undefined = config.stunAddr
    ? { addr: config.stunAddr, port: config.stunPort } : undefined;

  const agentConns = new Map<string, WebSocket>();
  const conns = new Set<WebSocket>();
  const countUserChannels = (userId: string): number => [...conns].reduce((total, conn) => {
    const meta = metaOf(conn), deviceId = meta?.accessDeviceId ?? meta?.guestDeviceId;
    return total + (meta?.member?.userId === userId || deviceId && store.deviceOwner(deviceId) === userId ? channels.countForCli(conn) : 0);
  }, 0);
  const pendingBans = new Set<string>();
  const blocked = (deviceId: string): boolean => pendingBans.has(deviceId) || Boolean(security.activeBan(deviceId));
  const requireAccessAgent = (deviceId: string, grant?: AccessGrant): WebSocket => {
    if (blocked(deviceId)) throw new AccessError('DEVICE_BANNED');
    if (grant?.expiresAt != null && grant.expiresAt <= Date.now()) throw new AccessError('ACCESS_EXPIRED');
    const agent = agentConns.get(deviceId);
    if (!agent || agent.readyState !== WebSocket.OPEN || !deviceRegistry.get(deviceId)?.online) throw new AccessError('DEVICE_OFFLINE');
    return agent;
  };
  const accessOwner = async (deviceId: string): Promise<MemberAccess | undefined> => {
    const userId = store.deviceOwner(deviceId);
    const member = userId && membership ? await membership.owner(userId) : undefined;
    if (store.deviceOwner(deviceId) !== userId) throw new AccessError('ACCESS_UNAVAILABLE');
    return member;
  };
  const requireGuestAgent = (deviceId: string): WebSocket => {
    if (!membership) throw new MembershipError('AUTH_FAILED', 401);
    if (blocked(deviceId)) throw new MembershipError('DEVICE_BANNED');
    if (!store.isGuestDevice(deviceId) && !store.deviceOwner(deviceId)) throw new MembershipError('GUEST_NOT_REGISTERED', 401);
    const agent = agentConns.get(deviceId);
    if (!agent || agent.readyState !== WebSocket.OPEN || !deviceRegistry.get(deviceId)?.online) throw new MembershipError('DEVICE_OFFLINE');
    if (!metaOf(agent)?.guestEnabled) throw new MembershipError('DEVICE_GUEST_DISABLED');
    return agent;
  };

  const enrollments = new Map<string, EnrollmentRequestInfo & { credentialHash: string; conn?: WebSocket }>();
  const rates = new Map<string, { count: number; until: number }>();
  const allow = (key: string, max: number, periodMs: number): boolean => {
    const previous = rates.get(key);
    const entry = previous && previous.until > Date.now() ? previous : { count: 0, until: Date.now() + periodMs };
    entry.count++;
    rates.set(key, entry);
    return entry.count <= max;
  };
  const sendUsage = (conn: WebSocket): void => {
    const meta = metaOf(conn);
    if (!membership || meta?.role !== 'cli') return;
    if (meta.accessDeviceId || meta.guestDeviceId) {
      const deviceId = meta.accessDeviceId ?? meta.guestDeviceId!;
      const owner = meta.accessOwner;
      if (owner && store.deviceOwner(deviceId) === owner.userId) send(conn, { type: 'relay.usage', usage: { period: relayPeriod(), usedBytes: store.relayBytes('user', owner.userId, relayPeriod()), limitBytes: owner.entitlements.relayMonthlyBytes } });
    }
    else if (meta.member) send(conn, { type: 'relay.usage', usage: { period: relayPeriod(), usedBytes: store.relayBytes('user', meta.member.userId, relayPeriod()), limitBytes: meta.member.entitlements.relayMonthlyBytes } });
  };
  const pruneEnrollments = (): void => {
    for (const [id, item] of enrollments) if (Date.parse(item.expiresAt) <= Date.now()) {
      if (store.isGuestDevice(item.deviceId) && item.conn === agentConns.get(item.deviceId) && item.conn && item.conn.readyState === item.conn.OPEN) { item.expiresAt = new Date(Date.now() + 15 * 60_000).toISOString(); continue; }
      if (item.conn) send(item.conn, { type: 'enroll.result', status: 'rejected', error: '配对申请已过期。' });
      enrollments.delete(id);
    }
  };
  const kick = (deviceId: string, reason: string): void => {
    for (const [id, item] of enrollments) if (item.deviceId === deviceId) {
      if (item.conn) send(item.conn, { type: 'enroll.result', status: 'rejected', requestId: id, error: reason });
      enrollments.delete(id);
    }
    const conn = agentConns.get(deviceId);
    if (!conn) return;
    agentConns.delete(deviceId);
    deviceRegistry.setOnline(deviceId, false);
    channels.closeChannelsOf(conn, reason);
    send(conn, { type: 'error', code: 'DEVICE_REVOKED', message: reason });
    conn.close(1008, reason);
  };
  const app = Fastify({ logger: false });
  // 与原实现契约一致：application/json + 空 body 容忍为 undefined（审批/解封等无 body 写操作）。
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    if (typeof body !== 'string' || body === '') { done(null, undefined); return; }
    try { done(null, JSON.parse(body)); } catch (error) { done(error as Error); }
  });
  const webDir = fileURLToPath(new URL('./web', import.meta.url));
  app.addHook('onRequest', guardAdminOrigin(config.adminOrigin));
  await app.register(import('@fastify/static'), {
    root: webDir,
    prefix: '/admin/',
    cacheControl: false, // 关闭底层默认 public,max-age=0，由 setHeaders 统一 no-store
    setHeaders: response => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
      response.setHeader('X-Content-Type-Options', 'nosniff');
    },
  });
  app.get('/admin', (_request, reply) => { void reply.sendFile('index.html', webDir); });
  if (membership) {
    await app.register(import('@fastify/static'), {
      root: join(webDir, 'account'), prefix: '/account/', decorateReply: false,
      setHeaders: response => {
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Referrer-Policy', 'no-referrer');
        response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
        response.setHeader('X-Content-Type-Options', 'nosniff');
      },
    });
    app.get('/account', (_request, reply) => reply.redirect('/account/'));
    await app.register(registerAccount, { membership, store, countChannels: countUserChannels,
      revokeClient: (userId, clientId) => {
        for (const conn of conns) {
          const meta = metaOf(conn);
          if (meta?.member?.userId !== userId || meta.memberClient?.id !== clientId) continue;
          channels.abortPendingFor(conn, 'Client access revoked');
          channels.closeChannelsOf(conn, 'Client access revoked');
          conn.close(1008, 'client access revoked');
        }
      },
      devices: userId => store.ownedDevices(userId).map(deviceId => ({ deviceId,
        name: deviceRegistry.get(deviceId)?.name ?? 'Unnamed device',
        online: !blocked(deviceId) && agentConns.get(deviceId)?.readyState === WebSocket.OPEN })),
      claim: (member, deviceId, pairingCode) => {
        pruneEnrollments();
        const item = [...enrollments.values()].find(value => value.deviceId === deviceId && value.pairingCode === pairingCode);
        if (!item || blocked(deviceId)) throw new MembershipError('PAIRING_FAILED', 404);
        try { security.claimDevice(deviceId, member.userId, item.credentialHash); }
        catch (error) {
          const code = error instanceof Error ? error.message : '';
          if (code === 'DEVICE_ALREADY_CLAIMED') throw new MembershipError(code, 409);
          throw error;
        }
        enrollments.delete(item.requestId);
        if (item.conn) send(item.conn, item.conn === agentConns.get(deviceId) ? { type: 'device.claimed' } : { type: 'enroll.result', status: 'approved', access: 'account', requestId: item.requestId });
        security.audit('member.device.claimed', { userId: member.userId, deviceId });
      },
      release: (member, deviceId) => {
        if (!security.releaseDevice(deviceId, member.userId)) return false;
        kick(deviceId, 'Device ownership released');
        security.audit('member.device.released', { userId: member.userId, deviceId });
        return true;
      },
    });
  }
  await app.register(registerCloudAdmin, {
    security, registry: deviceRegistry, channels, store, metrics: () => metrics.snapshot(channels.activeUsage()), adminOrigin: config.adminOrigin,
    connectedIds: () => new Set([...agentConns.entries()].filter(([, conn]) => conn.readyState === conn.OPEN).map(([id]) => id)),
    enrollments: () => { pruneEnrollments(); return [...enrollments.values()].map(({ requestId, deviceId, name, pairingCode, createdAt, expiresAt }) => ({ requestId, deviceId, name, pairingCode, createdAt, expiresAt })); },
    approve: async requestId => {
      if (membership) return false; // 会员云必须由用户配对，管理员审批不能绕过设备归属。
      pruneEnrollments();
      const item = enrollments.get(requestId);
      if (!item || blocked(item.deviceId) || security.hasCredential(item.deviceId)) return false;
      await security.bindCredentialHash(item.deviceId, item.credentialHash);
      enrollments.delete(requestId);
      if (item.conn) send(item.conn, { type: 'enroll.result', status: 'approved', requestId });
      return true;
    },
    reject: requestId => {
      const item = enrollments.get(requestId);
      if (!item) return false;
      enrollments.delete(requestId);
      if (item.conn) send(item.conn, { type: 'enroll.result', status: 'rejected', requestId });
      return true;
    },
    kick,
    ban: async (deviceId, reason, expiresAt) => {
      pendingBans.add(deviceId);
      try {
        const ban = await security.ban(deviceId, reason, expiresAt);
        kick(deviceId, '设备已被封禁');
        return ban;
      } finally {
        pendingBans.delete(deviceId);
      }
    },
  });

  const httpMember = async (auth: string): Promise<MemberAccess | undefined> => {
    if (!auth.startsWith('Bearer ')) throw new MembershipError('AUTH_FAILED', 401);
    if (membership) return membership.access(auth.slice(7));
    if (!tokensEqual(auth.slice(7), config.token)) throw new MembershipError('AUTH_FAILED', 401);
    return undefined;
  };

  app.get('/api/cloud/info', async (request, reply) => {
    if (request.headers.authorization || !membership) await httpMember(request.headers.authorization ?? '');
    return { name: 'endlesst-cloud', version: options.version, protocol: CLOUD_PROTOCOL_VERSION, guest: Boolean(membership) };
  });
  app.get('/api/devices', async (request, reply) => {
    const member = await httpMember(request.headers.authorization ?? '');
    const url = new URL(request.url, 'http://localhost');
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 500, 1), 2000);
    const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
    const devices = deviceRegistry.list().filter(device => !blocked(device.deviceId) && (!member || store.deviceOwner(device.deviceId) === member.userId));
    return { total: devices.length, offset, limit, devices: devices.slice(offset, offset + limit).map(device => ({ ...device, online: agentConns.get(device.deviceId)?.readyState === WebSocket.OPEN })) };
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof MembershipError) { void reply.code(error.statusCode).send({ error: error.code }); return; }
    const statusCode = typeof (error as { statusCode?: unknown }).statusCode === 'number' ? (error as { statusCode: number }).statusCode : 500;
    if (statusCode >= 500) console.error('cloud HTTP 错误：', error);
    if (statusCode === 400 || statusCode === 413 || statusCode === 415) { void reply.code(400).send({ error: 'INVALID_REQUEST' }); return; }
    void reply.code(statusCode).send({ error: statusCode >= 500 ? 'INTERNAL_ERROR' : 'INVALID_REQUEST' });
  });
  app.setNotFoundHandler((_request, reply) => { void reply.code(404).send({ error: 'NOT_FOUND' }); });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_REQUEST_BODY_BYTES + 4, perMessageDeflate: false });
  app.server.on('upgrade', (request, socket, head) => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    if (pathname === '/cloud') wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws, request));
    else socket.destroy();
  });

  const negotiateTransport = (transport: 'auto' | 'p2p' | 'turn' | 'relay', agentP2P: boolean): { transport: 'relay' | 'p2p' | 'turn'; iceServers?: IceServerConfig[] } => {
    if (transport === 'turn' && agentP2P && config.turn) return { transport: 'turn' };
    const p2pPossible = agentP2P && Boolean(stun);
    if (transport === 'relay' || !p2pPossible) return { transport: 'relay' };
    return {
      transport: 'p2p',
      iceServers: [{ urls: [stunUrl(stun!.addr, stun!.port)] }],
    };
  };

  const handleControl = async (conn: WebSocket, meta: ConnMeta, raw: string): Promise<void> => {
    const message = parseCloudMessage(raw);
    if (!message) return; // 丢弃非法消息，不中断连接

    if (message.type === 'guest.proof') { guestAuth.prove(conn, message.requestId, message.proof); return; }
    if (message.type === 'guest.verified' && meta.role === 'agent' && meta.registered) { guestAuth.verified(conn, message.requestId, message.ok); return; }
    if (message.type === 'access.proof') { accessAuth.prove(conn, message.requestId, message.proof); return; }
    if (message.type === 'access.verified' && meta.role === 'agent' && meta.registered) {
      accessAuth.verified(conn, message.requestId, message.ok ? message.grant : undefined, message.code); return;
    }
    if (message.type === 'access.revoked' && meta.role === 'agent' && meta.registered && agentConns.get(meta.deviceId!) === conn) {
      for (const cli of conns) {
        const client = metaOf(cli);
        if (!client || client.accessDeviceId !== meta.deviceId || client.accessGrant?.id !== message.id) continue;
        delete client.accessGrant;
        channels.abortPendingFor(cli, message.code); channels.closeChannelsOf(cli, message.code);
        send(cli, { type: 'error', code: message.code, message: message.code }); cli.close(1008, message.code);
      }
      return;
    }

    if (message.type === 'hello') {
      if (meta.role || meta.authenticating) return;
      const failures = rates.get(`auth-fail:${meta.ip}`);
      if (failures && failures.until > Date.now() && failures.count >= config.limits.maxFailedAuthPerIpMinute) {
        metrics.reject('RATE_LIMITED');
        send(conn, { type: 'helloAck', ok: false, code: 'RATE_LIMITED', error: '鉴权尝试过于频繁。' });
        conn.close(1008, 'rate limited'); return;
      }
      if (!allow(`hello:${meta.ip}`, 120, 60_000)) {
        metrics.reject('RATE_LIMITED');
        send(conn, { type: 'helloAck', ok: false, code: 'RATE_LIMITED', error: '连接过于频繁。' });
        conn.close(1008, 'rate limited'); return;
      }
      if (message.v !== CLOUD_PROTOCOL_VERSION) {
        metrics.reject('INCOMPATIBLE_SERVER');
        send(conn, { type: 'helloAck', ok: false, code: 'INCOMPATIBLE_SERVER', error: `Cloud protocol ${CLOUD_PROTOCOL_VERSION} required. Update CLI and Terminal.` });
        conn.close(1008, 'protocol version mismatch');
        return;
      }
      if (message.role === 'cli') {
        meta.authenticating = true;
        try {
          if (message.access) {
            if (!message.deviceId || message.token || message.guest || message.client) throw new AccessError('ACCESS_DENIED');
            const agent = requireAccessAgent(message.deviceId);
            const grant = await accessAuth.authenticate(conn, agent, message.deviceId, message.access);
            if (conn.readyState !== conn.OPEN) return;
            if (requireAccessAgent(message.deviceId, grant) !== agent) throw new AccessError('ACCESS_UNAVAILABLE');
            meta.accessDeviceId = message.deviceId; meta.accessGrant = grant;
          } else if (message.guest && message.deviceId && !message.token) {
            const agent = requireGuestAgent(message.deviceId);
            const verified = await guestAuth.authenticate(conn, agent, message.deviceId);
            if (conn.readyState !== conn.OPEN) return;
            // 挑战期间可能绑定账号、封禁或离线，先报告当前准入原因，再判断密钥证明。
            if (requireGuestAgent(message.deviceId) !== agent) throw new MembershipError('AGENT_UNAVAILABLE');
            if (verified !== 'ok') throw new MembershipError(verified, 401);
            meta.guestDeviceId = message.deviceId;
          } else if (!message.token) throw new MembershipError('AUTH_FAILED', 401);
          else if (membership) {
            meta.member = await membership.access(message.token);
            if (!message.client || !store.verifyAccountClient(meta.member.userId, message.client)) throw new MembershipError('CLIENT_ACCESS_REVOKED', 401);
            meta.memberClient = message.client;
            meta.memberToken = message.token;
          } else if (!tokensEqual(message.token, config.token)) throw new MembershipError('AUTH_FAILED', 401);
        } catch (error) {
          allow(`auth-fail:${meta.ip}`, config.limits.maxFailedAuthPerIpMinute, 60_000);
          const code = error instanceof MembershipError || error instanceof AccessError ? error.code : 'AUTH_FAILED';
          metrics.reject(code);
          send(conn, { type: 'helloAck', ok: false, code, error: code });
          conn.close(1008, 'unauthorized'); return;
        } finally { meta.authenticating = false; }
        if (conn.readyState !== conn.OPEN) return;
      } else if (message.role === 'agent') {
        if (!message.deviceId || !message.token || !security.verifyDevice(message.deviceId, message.token)) {
          allow(`auth-fail:${meta.ip}`, config.limits.maxFailedAuthPerIpMinute, 60_000);
          metrics.reject('AUTH_FAILED');
          send(conn, { type: 'helloAck', ok: false, code: 'AUTH_FAILED', error: '设备注册凭据无效。' });
          conn.close(1008, 'unauthorized'); return;
        }
        if (blocked(message.deviceId)) {
          metrics.reject('DEVICE_BANNED');
          send(conn, { type: 'helloAck', ok: false, code: 'DEVICE_BANNED', error: '设备已被封禁。' });
          conn.close(1008, 'banned'); return;
        }
        meta.deviceId = message.deviceId;
        meta.credentialHash = createHash('sha256').update(message.token).digest('hex');
      }
      meta.role = message.role;
      if (meta.helloTimer) clearTimeout(meta.helloTimer);
      if (message.role !== 'cli') meta.phaseTimer = setTimeout(() => conn.close(1008, 'registration timeout'), message.role === 'enroll' ? 30_000 : 10_000);
      send(conn, { type: 'helloAck', ok: true, cloudName: config.name, cloudVersion: options.version, protocol: CLOUD_PROTOCOL_VERSION, ...(meta.accessGrant ? { access: meta.accessGrant } : {}) });
      return;
    }

    if (!meta.role) return; // hello 之前只接受 hello

    if (message.type === 'enroll.request' && meta.role === 'enroll') {
      pruneEnrollments();
      if (!allow(`enroll:${meta.ip}`, config.limits.maxEnrollmentsPerIpHour, 60 * 60_000) || enrollments.size >= 1000) {
        send(conn, { type: 'enroll.result', status: 'rejected', error: '配对申请过于频繁。' }); return;
      }
      if (blocked(message.deviceId)) {
        send(conn, { type: 'enroll.result', status: 'rejected', error: '设备已被封禁。' }); return;
      }
      if (security.hasCredential(message.deviceId)) {
        send(conn, { type: 'enroll.result', access: store.isGuestDevice(message.deviceId) ? 'guest' : 'account', status: security.credentialMatches(message.deviceId, message.credentialHash) ? 'approved' : 'rejected', error: security.credentialMatches(message.deviceId, message.credentialHash) ? undefined : '设备已有凭据，需管理员轮换。' });
        return;
      }
      if (membership && message.guest) {
        security.enrollGuest(message.deviceId, message.credentialHash);
        send(conn, { type: 'enroll.result', status: 'approved', access: 'guest' });
        return;
      }
      if (security.enrollmentMode === 'manual') {
        send(conn, { type: 'enroll.result', status: 'rejected', error: '当前仅允许管理员签发凭据。' }); return;
      }
      if (!membership && security.enrollmentMode === 'auto') {
        await security.bindCredentialHash(message.deviceId, message.credentialHash);
        send(conn, { type: 'enroll.result', status: 'approved' }); return;
      }
      const existingRequest = [...enrollments.values()].find(item => item.deviceId === message.deviceId);
      if (existingRequest) {
        if (existingRequest.credentialHash !== message.credentialHash) {
          send(conn, { type: 'enroll.result', status: 'rejected', error: '此设备已有待审批申请。' }); return;
        }
        existingRequest.conn = conn;
        // Terminal 每次重新入网都会生成新的配对码，界面显示的以最新一次为准；沿用旧码会让绑定校验必然失败。
        existingRequest.pairingCode = message.pairingCode;
        existingRequest.name = message.name;
        if (meta.phaseTimer) clearTimeout(meta.phaseTimer);
        meta.phaseTimer = setTimeout(() => conn.close(1000, 'enrollment wait expired'), 16 * 60_000);
        send(conn, { type: 'enroll.result', status: 'pending', requestId: existingRequest.requestId }); return;
      }
      const requestId = randomUUID();
      enrollments.set(requestId, { requestId, deviceId: message.deviceId, name: message.name, pairingCode: message.pairingCode, credentialHash: message.credentialHash, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), conn });
      if (meta.phaseTimer) clearTimeout(meta.phaseTimer);
      meta.phaseTimer = setTimeout(() => conn.close(1000, 'enrollment wait expired'), 16 * 60_000);
      send(conn, { type: 'enroll.result', status: 'pending', requestId });
      return;
    }

    if (message.type === 'register' && meta.role === 'agent') {
      const reject = (code: string, error: string): void => { send(conn, { type: 'registerAck', ok: false, code, error }); conn.close(1008, 'register rejected'); };
      if (meta.registered || meta.deviceId !== message.deviceId || !meta.credentialHash || !security.credentialMatches(message.deviceId, meta.credentialHash)) {
        reject('AUTH_FAILED', '设备注册身份不匹配。'); return;
      }
      if (blocked(message.deviceId)) { reject('DEVICE_BANNED', '设备已被封禁。'); return; }
      if (!allow(`register-ip:${meta.ip}`, config.limits.maxRegistersPerIpMinute, 60_000) || !allow(`register-device:${message.deviceId}`, config.limits.maxRegistersPerDeviceMinute, 60_000)) {
        reject('RATE_LIMITED', '设备注册过于频繁。'); return;
      }
      meta.p2p = message.p2p;
      meta.guestEnabled = message.guest === true;
      const existing = agentConns.get(message.deviceId);
      if (existing && existing !== conn && existing.readyState === existing.OPEN) {
        send(conn, { type: 'registerAck', ok: false, code: 'DEVICE_ALREADY_ONLINE', error: '设备已有在线连接。' });
        conn.close(1008, 'already online'); return;
      }
      meta.registered = true;
      if (meta.phaseTimer) clearTimeout(meta.phaseTimer);
      agentConns.set(message.deviceId, conn);
      try { deviceRegistry.upsert({ deviceId: message.deviceId, name: message.name, version: message.version, capabilities: message.capabilities, p2p: message.p2p }); }
      catch {
        agentConns.delete(message.deviceId);
        deviceRegistry.setOnline(message.deviceId, false);
        send(conn, { type: 'registerAck', ok: false, code: 'PERSIST_FAILED', error: '无法保存设备目录。' });
        conn.close(1011, 'registry persistence failed'); return;
      }
      const guest = Boolean(membership && store.isGuestDevice(message.deviceId) && !store.deviceOwner(message.deviceId));
      if (guest && message.pairingCode) {
        const requestId = randomUUID();
        for (const [id, item] of enrollments) if (item.deviceId === message.deviceId) enrollments.delete(id);
        enrollments.set(requestId, { requestId, deviceId: message.deviceId, name: message.name, pairingCode: message.pairingCode,
          credentialHash: meta.credentialHash, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), conn });
      }
      send(conn, { type: 'registerAck', ok: true, ...(membership ? { access: guest ? 'guest' : 'account' } : {}) });
      return;
    }

    if (message.type === 'heartbeat' && meta.role === 'agent' && meta.registered && meta.deviceId) {
      deviceRegistry.touch(meta.deviceId);
      return;
    }

    // 'channel.open' 有两个变体（CLI 请求 / cloud 指派 agent），按字段判别。
    if (message.type === 'channel.open' && meta.role === 'cli' && 'requestId' in message) {
      const request = message;
      const rejectChannel = (code: string, errorDetails?: ChannelOpenedMessage['errorDetails']): void => {
        metrics.reject(code);
        send(conn, { type: 'channel.opened', requestId: request.requestId, ok: false, error: code, ...(errorDetails ? { errorDetails } : {}) });
      };
      const quotaExceeded = (scope: 'account' | 'cloud', usedBytes: number, limitBytes: number | null): boolean => {
        if (limitBytes === null || usedBytes < limitBytes) return false;
        const now = new Date();
        rejectChannel(scope === 'account' ? 'RELAY_QUOTA_EXCEEDED' : 'CLOUD_RELAY_QUOTA_EXCEEDED', {
          scope, period: relayPeriod(now), usedBytes, limitBytes,
          resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString(),
        });
        return true;
      };
      if (meta.accessDeviceId) {
        try {
          if (!meta.accessGrant || request.deviceId !== meta.accessDeviceId) throw new AccessError('ACCESS_DENIED');
          requireAccessAgent(request.deviceId, meta.accessGrant);
        } catch (error) { rejectChannel(error instanceof AccessError ? error.code : 'ACCESS_DENIED'); return; }
      }
      if (membership) {
        try {
          if (meta.accessDeviceId || meta.guestDeviceId) {
            const deviceId = meta.accessDeviceId ?? meta.guestDeviceId!;
            if (request.deviceId !== deviceId) throw new MembershipError('AUTH_FAILED', 401);
            const candidate = meta.accessDeviceId ? requireAccessAgent(deviceId, meta.accessGrant) : requireGuestAgent(deviceId);
            const { transport } = negotiateTransport(request.transport, p2pOf(candidate));
            if (request.transport === 'p2p' && transport !== 'p2p') { rejectChannel('P2P_UNAVAILABLE'); return; }
            // 设备授权已由 Terminal 验证；只有中继准入才需要查询所属账号的流量额度。
            if (transport !== 'p2p' || request.transport === 'turn') {
              const owner = await accessOwner(deviceId); meta.accessOwner = owner;
              if (!owner) throw new MembershipError('RELAY_ACCOUNT_REQUIRED');
              if (quotaExceeded('account', store.relayBytes('user', owner.userId, relayPeriod()), owner.entitlements.relayMonthlyBytes)) return;
            }
          } else {
            if (!meta.memberToken) throw new MembershipError('AUTH_FAILED', 401);
            meta.member = await membership.access(meta.memberToken);
            const member = meta.member;
            if (!meta.memberClient || !store.verifyAccountClient(member.userId, meta.memberClient)) throw new MembershipError('CLIENT_ACCESS_REVOKED', 401);
            if (store.deviceOwner(request.deviceId) !== member.userId) throw new MembershipError('DEVICE_NOT_OWNED');
            if (blocked(request.deviceId)) throw new MembershipError('DEVICE_BANNED');
            const candidate = agentConns.get(request.deviceId);
            if (!candidate || candidate.readyState !== candidate.OPEN || !deviceRegistry.get(request.deviceId)?.online) throw new MembershipError('DEVICE_OFFLINE');
            const { transport } = negotiateTransport(request.transport, p2pOf(candidate));
            if (request.transport === 'p2p' && transport !== 'p2p') { rejectChannel('P2P_UNAVAILABLE'); return; }
            if (transport !== 'p2p' && quotaExceeded('account', store.relayBytes('user', member.userId, relayPeriod()), member.entitlements.relayMonthlyBytes)) return;
          }
        } catch (error) {
          const code = error instanceof MembershipError || error instanceof AccessError ? error.code : 'MEMBERSHIP_UNAVAILABLE';
          rejectChannel(code); return;
        }
        if (conn.readyState !== conn.OPEN) return;
      }
      const agent = agentConns.get(request.deviceId);
      const record = deviceRegistry.get(request.deviceId);
      if (blocked(request.deviceId)) {
        rejectChannel('DEVICE_BANNED'); return;
      }
      if (!agent || !record?.online) {
        rejectChannel('DEVICE_OFFLINE');
        return;
      }
      const { transport } = negotiateTransport(request.transport, p2pOf(agent));
      if (request.transport === 'p2p' && transport !== 'p2p') { rejectChannel('P2P_UNAVAILABLE'); return; }
      if (request.transport === 'turn' && transport !== 'turn') { rejectChannel('TURN_UNAVAILABLE'); return; }
      if (transport !== 'p2p' && quotaExceeded('cloud', metrics.snapshot(channels.activeUsage()).relay.usedBytes, config.relay.monthlyBytes)) return;
      const channelId = channels.allocateChannelId();
      let iceServers: IceServerConfig[] | undefined;
      if (transport === 'p2p') iceServers = [{ urls: [stunUrl(stun!.addr, stun!.port)] }];
      if (transport === 'turn') {
        try { iceServers = [getTurnCredentials().issue(channelId)]; }
        catch { rejectChannel('TURN_UNAVAILABLE'); return; }
      }
      void channels
        .openChannel(agent, { channelId, transport, ...(iceServers ? { iceServers } : {}),
          ...(meta.accessGrant ? { accessGrant: meta.accessGrant } : {}),
          ...(meta.memberClient ? { memberGrant: { clientId: meta.memberClient.id, tokenHash: credentialHash(memberDeviceToken(meta.memberClient, request.deviceId)) } } : {}) }, conn)
        .then(result => {
          if (meta.accessDeviceId && (!meta.accessGrant || meta.accessGrant.expiresAt !== null && meta.accessGrant.expiresAt <= Date.now())) {
            const code = meta.accessGrant ? 'ACCESS_EXPIRED' : 'ACCESS_REVOKED';
            if (result.ok) channels.closeChannel(channelId, code); rejectChannel(code); return;
          }
          if (meta.guestDeviceId) {
            try { requireGuestAgent(request.deviceId); }
            catch (error) {
              const code = error instanceof MembershipError ? error.code : 'AGENT_UNAVAILABLE';
              if (result.ok) channels.closeChannel(channelId, code);
              rejectChannel(code); return;
            }
          }
          const changedCode = blocked(request.deviceId) ? 'DEVICE_BANNED'
            : !agentConns.get(request.deviceId) ? 'DEVICE_OFFLINE'
            : agentConns.get(request.deviceId) !== agent ? 'AGENT_UNAVAILABLE'
            : meta.member && store.deviceOwner(request.deviceId) !== meta.member.userId ? 'DEVICE_NOT_OWNED'
            : meta.member && (!meta.memberClient || !store.verifyAccountClient(meta.member.userId, meta.memberClient)) ? 'CLIENT_ACCESS_REVOKED' : undefined;
          if (changedCode) {
            if (result.ok) channels.closeChannel(channelId, changedCode);
            rejectChannel(changedCode);
            return;
          }
          if (conn.readyState !== conn.OPEN) {
            if (result.ok) channels.closeChannel(channelId, 'CLI 已断开');
            return;
          }
          const errorCode = result.error && /^[A-Z][A-Z0-9_]{0,63}$/.test(result.error) ? result.error : 'AGENT_UNAVAILABLE';
          if (result.ok) channels.attachClient(channelId, conn);
          else metrics.reject(errorCode);
          const opened = {
            type: 'channel.opened' as const,
            requestId: request.requestId,
            ok: result.ok,
            ...(result.ok ? {} : { error: errorCode, ...(result.error && result.error !== errorCode ? { errorMessage: result.error.slice(0, 512) } : {}) }),
            ...(result.ok ? { transport, channelId } : {}),
            ...(result.ok && iceServers ? { iceServers } : {}),
          };
          const parsed = channelOpenedSchema.safeParse(opened);
          send(conn, parsed.success ? parsed.data : { type: 'channel.opened', requestId: request.requestId, ok: false, error: 'INTERNAL_ERROR' });
        });
      return;
    }

    if (message.type === 'channel.openAck' && meta.role === 'agent') {
      const { channelId, ok, error } = message;
      channels.resolveAck(channelId, conn, { ok, error });
      return;
    }

    if (message.type === 'channel.usage' && meta.role === 'agent' && meta.registered) {
      channels.recordTurnUsage(conn, message); return;
    }
    if (message.type === 'channel.ready' && meta.role === 'cli') {
      if (channels.ready(conn, message.channelId)) sendUsage(conn);
      return;
    }

    if (message.type === 'channel.close') {
      channels.handleCloseRequest(conn, message);
      return;
    }

    if (message.type === 'p2p.offer' || message.type === 'p2p.answer' || message.type === 'p2p.candidate' || message.type === 'p2p.close' || message.type === 'p2p.error') {
      channels.routeSignal(conn, message);
      return;
    }
  };

  wss.on('connection', (conn, request) => {
    const ip = clientIp(request);
    const meta: ConnMeta = { alive: true, ip, helloTimer: setTimeout(() => conn.close(1008, 'hello timeout'), 10_000) };
    (conn as TaggedWebSocket).__meta = meta;
    conns.add(conn);

    conn.on('pong', () => { meta.alive = true; });
    conn.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        if (meta.role === 'cli' || (meta.role === 'agent' && meta.registered)) channels.routeFrame(conn, toBuffer(data));
        return;
      }
      void handleControl(conn, meta, toBuffer(data).toString('utf8')).catch(() => { conn.close(1011, 'internal error'); });
    });
    conn.on('close', () => {
      guestAuth.disconnect(conn);
      accessAuth.disconnect(conn);
      conns.delete(conn);
      if (meta.helloTimer) clearTimeout(meta.helloTimer);
      if (meta.phaseTimer) clearTimeout(meta.phaseTimer);
      channels.closeChannelsOf(conn, '连接已断开');
      for (const item of enrollments.values()) if (item.conn === conn) item.conn = undefined;
      if (meta.role === 'agent' && meta.deviceId && agentConns.get(meta.deviceId) === conn) {
        agentConns.delete(meta.deviceId);
        deviceRegistry.setOnline(meta.deviceId, false);
      }
    });
    conn.on('error', () => { /* close 事件会跟进清理 */ });
  });

  const keepalive = setInterval(() => {
    pruneEnrollments();
    for (const [key, value] of rates) if (value.until < Date.now()) rates.delete(key);
    for (const conn of conns) {
      const meta = metaOf(conn);
      if (!meta) continue;
      sendUsage(conn);
      if (!meta.alive) {
        conn.terminate();
        continue;
      }
      meta.alive = false;
      conn.ping();
    }
  }, 20_000);
  let checkingMembers = false;
  const memberChecks = membership ? setInterval(() => {
    if (checkingMembers) return;
    checkingMembers = true;
    void Promise.all([...conns].filter(conn => metaOf(conn)?.memberToken || metaOf(conn)?.accessDeviceId).map(async conn => {
      const meta = metaOf(conn)!;
      try {
        if (meta.accessDeviceId) {
          requireAccessAgent(meta.accessDeviceId, meta.accessGrant);
          return;
        }
        const current = await membership.access(meta.memberToken!);
        if (!meta.memberClient || !store.verifyAccountClient(current.userId, meta.memberClient)) throw new MembershipError('CLIENT_ACCESS_REVOKED', 401);
        meta.member = current;
        // 订阅只改变后续中继准入额度，不中断已经建立的连接。
      } catch { channels.closeChannelsOf(conn, 'Membership unavailable'); conn.close(1008, 'membership unavailable'); }
    })).finally(() => { checkingMembers = false; });
  }, 5000) : undefined;

  try {
    await app.listen({ port, host });
  } catch (error) {
    clearInterval(keepalive);
    if (memberChecks) clearInterval(memberChecks);
    throw error;
  }
  const address = app.server.address() as AddressInfo;

  return {
    port: address.port,
    config,
    registry: deviceRegistry,
    channels,
    security,
    store,
    metrics,
    ...(stun ? { stun } : {}),
    tokenGenerated,
    close: async () => {
      clearInterval(keepalive);
      if (memberChecks) clearInterval(memberChecks);
      for (const conn of conns) conn.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      channels.close();
      await deviceRegistry.close();
      turnCredentials?.close();
      store.close();
      await app.close();
    },
  };
}
