import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isValidDeviceId } from '../common/identity.js';
import type { CloudSecurityStore, EnrollmentMode, DeviceBan } from './security.js';
import type { DeviceRegistry } from './registry.js';
import type { ChannelManager } from './channels.js';
import type { CloudStore } from './store.js';
import type { CloudMetrics } from './metrics.js';

const SESSION_MS = 8 * 60 * 60 * 1000;
const COOKIE = 'et_cloud_admin';
export const ADMIN_BODY_LIMIT = 16 * 1024;

export interface EnrollmentRequestInfo {
  requestId: string;
  deviceId: string;
  name: string;
  pairingCode: string;
  createdAt: string;
  expiresAt: string;
}

export interface AdminOptions {
  security: CloudSecurityStore;
  registry: DeviceRegistry;
  channels: ChannelManager;
  store: CloudStore;
  metrics(): ReturnType<CloudMetrics['snapshot']>;
  adminOrigin: string;
  connectedIds(): Set<string>;
  enrollments(): EnrollmentRequestInfo[];
  approve(requestId: string): Promise<boolean>;
  reject(requestId: string): boolean;
  kick(deviceId: string, reason: string): void;
  ban(deviceId: string, reason: string, expiresAt: string | null): Promise<DeviceBan>;
}

interface Session { csrf: string; expiresAt: number }

declare module 'fastify' {
  interface FastifyRequest {
    adminOrigin?: string;
    adminSession?: Session;
  }
}

const deviceListQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: z.enum(['all', 'online', 'offline', 'banned']).default('all'),
  q: z.string().trim().max(100).default(''),
});

type DeviceListQuery = z.infer<typeof deviceListQuerySchema>;

function localAddress(value: string | undefined): boolean {
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
}

function clientIp(request: FastifyRequest): string {
  const forwarded = localAddress(request.socket.remoteAddress) ? request.headers['x-forwarded-for'] : undefined;
  return (typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : undefined) || request.socket.remoteAddress || 'unknown';
}

function allowedOrigin(request: FastifyRequest, adminOrigin: string): string | undefined {
  const host = request.headers.host;
  if (!host) return undefined;
  if (adminOrigin && new URL(adminOrigin).host === host
    && localAddress(request.socket.remoteAddress) && request.headers['x-forwarded-proto'] === 'https') return adminOrigin;
  let hostname = '';
  try { hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, ''); } catch { return undefined; }
  if (localAddress(request.socket.remoteAddress) && ['localhost', '127.0.0.1', '::1'].includes(hostname)) return `http://${host}`;
  return undefined;
}

/** 管理面（/admin 静态页与 /api/admin/*）来源守卫：回环或配置的 HTTPS 反代来源，写操作校验 Origin 头。 */
export function guardAdminOrigin(adminOrigin: string) {
  return (request: FastifyRequest, reply: FastifyReply, done: (error?: Error) => void): void => {
    const path = request.url.split('?')[0]!;
    if (path !== '/admin' && !path.startsWith('/admin/') && !path.startsWith('/api/admin/')) { done(); return; }
    const origin = allowedOrigin(request, adminOrigin);
    if (!origin) { reply.code(403).send({ error: 'ADMIN_ORIGIN_REQUIRED' }); return; }
    request.adminOrigin = origin;
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin !== origin) {
      reply.code(403).send({ error: 'INVALID_ORIGIN' }); return;
    }
    done();
  };
}

function cookieSession(request: FastifyRequest): string | undefined {
  const cookie = request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(`${COOKIE}=`));
  return cookie?.slice(COOKIE.length + 1);
}

export async function registerCloudAdmin(app: FastifyInstance, options: AdminOptions): Promise<void> {
  const { security } = options;
  const sessions = new Map<string, Session>();
  const loginFailures = new Map<string, { count: number; until: number }>();

  const sessionOf = (request: FastifyRequest): Session | undefined => {
    const id = cookieSession(request);
    const session = id ? sessions.get(id) : undefined;
    if (session && session.expiresAt > Date.now()) return session;
    if (id) sessions.delete(id);
    return undefined;
  };
  const setSession = (reply: FastifyReply): Session => {
    for (const [key, value] of sessions) if (value.expiresAt <= Date.now()) sessions.delete(key);
    if (sessions.size >= 128) sessions.delete(sessions.keys().next().value!);
    const id = randomBytes(32).toString('hex');
    const session = { csrf: randomBytes(32).toString('hex'), expiresAt: Date.now() + SESSION_MS };
    sessions.set(id, session);
    reply.header('Set-Cookie', `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${(reply.request.adminOrigin ?? '').startsWith('https:') ? '; Secure' : ''}`);
    return session;
  };
  const clearSession = (request: FastifyRequest, reply: FastifyReply): void => {
    const id = cookieSession(request);
    if (id) sessions.delete(id);
    reply.header('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${(request.adminOrigin ?? '').startsWith('https:') ? '; Secure' : ''}`);
  };
  const requireSession = (request: FastifyRequest, reply: FastifyReply, done: (error?: Error) => void): void => {
    const session = sessionOf(request);
    if (!session) { reply.code(401).send({ error: 'UNAUTHORIZED' }); return; }
    request.adminSession = session;
    if (!['GET', 'HEAD'].includes(request.method) && request.headers['x-csrf-token'] !== session.csrf) {
      reply.code(403).send({ error: 'INVALID_CSRF' }); return;
    }
    done();
  };
  const requirePasswordChanged = (request: FastifyRequest, reply: FastifyReply, done: (error?: Error) => void): void => {
    if (security.mustChangePassword) { reply.code(403).send({ error: 'PASSWORD_CHANGE_REQUIRED' }); return; }
    done();
  };
  const objectBody = (request: FastifyRequest): Record<string, unknown> => {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('INVALID_BODY');
    return body as Record<string, unknown>;
  };
  const routeOptions = { bodyLimit: ADMIN_BODY_LIMIT };

  app.get('/api/admin/session', async (request, reply) => {
    const session = sessionOf(request);
    return { authenticated: Boolean(session), mustChangePassword: session ? security.mustChangePassword : false, ...(session ? { csrfToken: session.csrf } : {}) };
  });

  app.post('/api/admin/login', routeOptions, async (request, reply) => {
    const ip = clientIp(request);
    const failures = loginFailures.get(ip);
    if (failures && failures.until > Date.now() && failures.count >= 5) return reply.code(429).send({ error: 'TOO_MANY_ATTEMPTS' });
    const body = objectBody(request);
    if (typeof body.username !== 'string' || typeof body.password !== 'string' || !security.verifyAdmin(body.username, body.password)) {
      loginFailures.set(ip, { count: (failures?.until && failures.until > Date.now() ? failures.count : 0) + 1, until: Date.now() + 15 * 60_000 });
      await security.audit('admin.login.failed', { ip });
      return reply.code(401).send({ error: 'INVALID_CREDENTIALS' });
    }
    loginFailures.delete(ip);
    await security.audit('admin.login', { ip });
    const session = setSession(reply);
    return { authenticated: true, mustChangePassword: security.mustChangePassword, csrfToken: session.csrf };
  });

  app.post('/api/admin/logout', { preHandler: requireSession, ...routeOptions }, async (request, reply) => {
    clearSession(request, reply);
    return { ok: true };
  });

  app.post('/api/admin/password', { preHandler: requireSession, ...routeOptions }, async (request, reply) => {
    const body = objectBody(request);
    if (typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string' || !security.verifyAdmin('admin', body.currentPassword) || body.newPassword.length < 12 || body.newPassword.length > 256) {
      return reply.code(400).send({ error: 'INVALID_PASSWORD' });
    }
    await security.audit('admin.password.change.attempt', { ip: clientIp(request) });
    await security.changeAdminPassword(body.newPassword);
    sessions.clear();
    const next = setSession(reply);
    await security.audit('admin.password.changed', { ip: clientIp(request) });
    return { ok: true, csrfToken: next.csrf };
  });

  app.get('/api/admin/overview', { preHandler: [requireSession, requirePasswordChanged] }, async (request, reply) => {
    const connected = options.connectedIds();
    const onlineDevices = [...connected].filter(id => !security.activeBan(id)).length;
    const bans = security.bans();
    const total = options.store.countDevices();
    const bannedDevices = bans.filter(ban => security.activeBan(ban.deviceId)).length;
    return {
      onlineDevices,
      historicalDevices: total,
      activeChannels: options.channels.channelCount(),
      bannedDevices,
      offlineDevices: Math.max(0, total - onlineDevices - bannedDevices),
      bans,
      enrollmentMode: security.enrollmentMode,
      enrollments: options.enrollments(),
      traffic: options.metrics(),
    };
  });

  app.get('/api/admin/devices', { preHandler: [requireSession, requirePasswordChanged] }, async (request, reply) => {
    const params = new URL(request.url, 'http://localhost').searchParams;
    const parsed = deviceListQuerySchema.safeParse(Object.fromEntries([...params].filter(([, value]) => value !== '')));
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_QUERY' });
    const connected = options.connectedIds();
    const query = parsed.data;
    const needle = query.q.toLowerCase();
    const filtered = options.registry.list().map(record => ({
      ...record,
      online: connected.has(record.deviceId) && !security.activeBan(record.deviceId),
      ban: security.activeBan(record.deviceId) ?? null,
    })).filter(device => {
      if (query.status === 'online' && !device.online) return false;
      if (query.status === 'offline' && (device.online || device.ban)) return false;
      if (query.status === 'banned' && !device.ban) return false;
      if (needle && !`${device.deviceId} ${device.name}`.toLowerCase().includes(needle)) return false;
      return true;
    });
    filtered.sort((a, b) => Date.parse(b.lastHeartbeat ?? b.lastSeen) - Date.parse(a.lastHeartbeat ?? a.lastSeen) || (a.deviceId < b.deviceId ? -1 : 1));
    return { total: filtered.length, offset: query.offset, limit: query.limit, devices: filtered.slice(query.offset, query.offset + query.limit) };
  });

  app.put('/api/admin/enrollment-mode', { preHandler: [requireSession, requirePasswordChanged], ...routeOptions }, async (request, reply) => {
    const body = objectBody(request);
    if (!['manual', 'approval', 'auto'].includes(String(body.mode))) return reply.code(400).send({ error: 'INVALID_MODE' });
    const mode = body.mode as EnrollmentMode;
    await security.audit('enrollment.mode.attempt', { ip: clientIp(request), mode });
    await security.setEnrollmentMode(mode);
    await security.audit('enrollment.mode.changed', { ip: clientIp(request), mode });
    return { mode };
  });

  app.post('/api/admin/devices/:deviceId/credential', { preHandler: [requireSession, requirePasswordChanged], ...routeOptions }, async (request, reply) => {
    const deviceId = (request.params as { deviceId: string }).deviceId;
    if (!/^dev-[0-9a-f]{16}$/.test(deviceId) || !isValidDeviceId(deviceId)) return reply.code(404).send({ error: 'NOT_FOUND' });
    const body = objectBody(request);
    if (security.hasCredential(deviceId) && body.rotate !== true) return reply.code(409).send({ error: 'ROTATE_REQUIRED' });
    await security.audit('credential.issue.attempt', { ip: clientIp(request), deviceId });
    const credential = await security.issueCredential(deviceId);
    options.kick(deviceId, '设备注册凭据已轮换');
    await security.audit('credential.issued', { ip: clientIp(request), deviceId });
    return { deviceId, credential };
  });

  app.post('/api/admin/devices/:deviceId/ban', { preHandler: [requireSession, requirePasswordChanged], ...routeOptions }, async (request, reply) => {
    const deviceId = (request.params as { deviceId: string }).deviceId;
    if (!/^dev-[0-9a-f]{16}$/.test(deviceId) || !isValidDeviceId(deviceId)) return reply.code(404).send({ error: 'NOT_FOUND' });
    const body = objectBody(request);
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const expiresAt = body.expiresAt === null ? null : body.expiresAt;
    if (!reason || reason.length > 500 || (expiresAt !== null && (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()))) {
      return reply.code(400).send({ error: 'INVALID_BAN' });
    }
    await security.audit('device.ban.attempt', { ip: clientIp(request), deviceId, reason, expiresAt });
    const ban = await options.ban(deviceId, reason, expiresAt);
    await security.audit('device.banned', { ip: clientIp(request), deviceId, reason, expiresAt });
    return { ban };
  });

  app.delete('/api/admin/devices/:deviceId/ban', { preHandler: [requireSession, requirePasswordChanged] }, async (request, reply) => {
    const deviceId = (request.params as { deviceId: string }).deviceId;
    if (!/^dev-[0-9a-f]{16}$/.test(deviceId) || !isValidDeviceId(deviceId)) return reply.code(404).send({ error: 'NOT_FOUND' });
    await security.audit('device.unban.attempt', { ip: clientIp(request), deviceId });
    await security.unban(deviceId);
    await security.audit('device.unbanned', { ip: clientIp(request), deviceId });
    return { ok: true };
  });

  app.post('/api/admin/enrollments/:requestId/:action', { preHandler: [requireSession, requirePasswordChanged], ...routeOptions }, async (request, reply) => {
    const { requestId, action } = request.params as { requestId: string; action: string };
    if (!/^[0-9a-f-]{36}$/.test(requestId) || !['approve', 'reject'].includes(action)) return reply.code(404).send({ error: 'NOT_FOUND' });
    await security.audit(`enrollment.${action}.attempt`, { ip: clientIp(request), requestId });
    const ok = action === 'approve' ? await options.approve(requestId) : options.reject(requestId);
    if (!ok) return reply.code(404).send({ error: 'ENROLLMENT_NOT_FOUND' });
    await security.audit(`enrollment.${action}`, { ip: clientIp(request), requestId });
    return { ok: true };
  });
}
