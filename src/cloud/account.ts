import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { MembershipError, type MemberTokens } from './casdoor.js';
import type { MemberAccess, MembershipService } from './membership.js';
import type { CloudStore } from './store.js';
import { deviceIdSchema } from '../common/identity.js';
import { relayPeriod } from '../common/cloud/guest.js';
import { accountLoginSchema, accountSignupSchema } from '../common/account.js';

const COOKIE = 'et_member';
interface Session { tokens: MemberTokens; csrf: string; until: number; refreshing?: Promise<MemberTokens> }
interface Login { deviceCode: string; kind: 'browser' | 'cli'; clientName: string; until: number; interval: number; nextPoll: number; busy: boolean }
interface AccountOptions {
  membership: MembershipService; store: CloudStore;
  countChannels(userId: string): number;
  claim(member: MemberAccess, deviceId: string, pairingCode: string): void;
  release(member: MemberAccess, deviceId: string): boolean;
  devices(userId: string): unknown[];
  revokeClient(userId: string, clientId: string): void;
}
function local(value: string | undefined): boolean { return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(value ?? ''); }
function cookie(request: FastifyRequest): string | undefined {
  return request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
}

/** 账号页面采用 HttpOnly 会话，CLI 使用自己的访问令牌；设备命令仍只走原有 gateway。 */
export async function registerAccount(app: FastifyInstance, options: AccountOptions): Promise<void> {
  const { membership, store } = options;
  const sessions = new Map<string, Session>();
  const logins = new Map<string, Login>();
  const rates = new Map<string, { count: number; until: number }>();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof MembershipError) { void reply.code(error.statusCode).send({ error: error.code }); return; }
    throw error;
  });
  const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
  const requestOrigin = (request: FastifyRequest): string => {
    const host = request.headers.host ?? '';
    if (host === new URL(membership.config.origin).host && (membership.config.origin.startsWith('http:')
      ? local(request.socket.remoteAddress) : local(request.socket.remoteAddress) && request.headers['x-forwarded-proto'] === 'https')) return membership.config.origin;
    const url = new URL(`http://${host}`);
    if (local(request.socket.remoteAddress) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return url.origin;
    throw new MembershipError('INVALID_ORIGIN');
  };
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/account/')) return;
    reply.header('Cache-Control', 'no-store');
    reply.header('Referrer-Policy', 'no-referrer');
    if (request.headers.origin && request.headers.origin !== requestOrigin(request)) throw new MembershipError('INVALID_ORIGIN');
  });
  const rate = (request: FastifyRequest, scope: string, maximum: number): void => {
    const forwarded = local(request.socket.remoteAddress) ? request.headers['x-forwarded-for'] : undefined;
    const ip = typeof forwarded === 'string' ? forwarded.split(',')[0]!.trim() : request.socket.remoteAddress;
    const key = `${scope}:${ip}`;
    for (const [id, value] of rates) if (value.until <= Date.now()) rates.delete(id);
    const previous = rates.get(key);
    const value = previous ?? { count: 0, until: Date.now() + 60_000 };
    if (rates.size >= 8192 && !previous) throw new MembershipError('RATE_LIMITED', 429);
    value.count++;
    rates.set(key, value);
    if (value.count > maximum) throw new MembershipError('RATE_LIMITED', 429);
  };
  const setCookie = (request: FastifyRequest, reply: FastifyReply, id: string, maxAge: number): void => {
    reply.header('Set-Cookie', `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${requestOrigin(request).startsWith('https:') ? '; Secure' : ''}`);
  };
  const authenticate = async (request: FastifyRequest, fresh = false): Promise<{ member: MemberAccess; session?: Session }> => {
    const auth = request.headers.authorization;
    if (auth?.startsWith('Bearer ')) return { member: await membership.access(auth.slice(7), fresh) };
    const id = cookie(request);
    const session = id ? sessions.get(id) : undefined;
    if (!session || session.until <= Date.now()) {
      if (id) sessions.delete(id);
      throw new MembershipError('AUTH_FAILED', 401);
    }
    requestOrigin(request);
    if (request.method !== 'GET' && request.headers['x-csrf-token'] !== session.csrf) throw new MembershipError('INVALID_CSRF');
    if (session.tokens.expiresAt <= Date.now() + 30_000) {
      if (!session.tokens.refreshToken) { sessions.delete(id!); throw new MembershipError('AUTH_FAILED', 401); }
      session.refreshing ??= membership.casdoor.refresh(session.tokens.refreshToken);
      try { session.tokens = await session.refreshing; }
      finally { session.refreshing = undefined; }
    }
    return { member: await membership.access(session.tokens.accessToken, fresh), session };
  };
  const bodyLimit = { bodyLimit: 16 * 1024 };
  const browserSession = (request: FastifyRequest, reply: FastifyReply, tokens: MemberTokens, member: MemberAccess) => {
    for (const [id, value] of sessions) if (value.until <= Date.now()) sessions.delete(id);
    if (sessions.size >= 4096) throw new MembershipError('LOGIN_BUSY', 429);
    const old = cookie(request); if (old) sessions.delete(old);
    const id = randomBytes(32).toString('hex');
    const session = { tokens, csrf: randomBytes(32).toString('hex'), until: Date.now() + 8 * 3600_000 };
    sessions.set(id, session); setCookie(request, reply, id, 28800);
    return { authenticated: true, member, csrfToken: session.csrf };
  };
  app.get('/api/account/plans', async () => ({ enabled: true, paymentsEnabled: membership.config.paymentsEnabled, free: membership.config.free, plans: membership.config.plans.map(({ id, label, checkoutUrl, relayMonthlyBytes }) => ({ id, label, checkoutUrl, relayMonthlyBytes })) }));
  app.post('/api/account/register', bodyLimit, async (request, reply) => {
    if (request.headers.origin !== requestOrigin(request)) throw new MembershipError('INVALID_ORIGIN');
    rate(request, 'register', 5);
    const parsed = accountSignupSchema.safeParse(request.body);
    if (!parsed.success) throw new MembershipError('INVALID_REQUEST', 400);
    await membership.casdoor.signup(parsed.data.username, parsed.data.password);
    const tokens = await membership.casdoor.login(parsed.data.username, parsed.data.password);
    return browserSession(request, reply, tokens, await membership.access(tokens.accessToken, true));
  });
  app.post('/api/account/login/password', bodyLimit, async (request, reply) => {
    rate(request, 'password', 10);
    const parsed = z.object({ ...accountLoginSchema.shape, kind: z.enum(['browser', 'terminal', 'cli']) }).strict().safeParse(request.body);
    if (!parsed.success) throw new MembershipError('INVALID_REQUEST', 400);
    if (parsed.data.kind === 'browser' ? request.headers.origin !== requestOrigin(request) : Boolean(request.headers.origin)) throw new MembershipError('INVALID_ORIGIN');
    const tokens = await membership.casdoor.login(parsed.data.username, parsed.data.password);
    const member = await membership.access(tokens.accessToken, true);
    return parsed.data.kind === 'browser' ? browserSession(request, reply, tokens, member) : { authenticated: true, ...tokens };
  });
  app.post('/api/account/login/start', bodyLimit, async (request, reply) => {
    rate(request, 'login', 10);
    const parsed = z.object({ kind: z.enum(['browser', 'cli']), clientName: z.string().trim().min(1).max(128).optional() }).strict().safeParse(request.body);
    if (!parsed.success) throw new MembershipError('INVALID_REQUEST', 400);
    if (parsed.data.kind === 'browser' ? request.headers.origin !== requestOrigin(request) : Boolean(request.headers.origin)) throw new MembershipError('INVALID_ORIGIN');
    for (const [id, value] of logins) if (value.until <= Date.now()) logins.delete(id);
    if (logins.size >= 1024) throw new MembershipError('LOGIN_BUSY', 429);
    const result = await membership.casdoor.startLogin();
    const pollCode = randomBytes(32).toString('hex');
    logins.set(hash(pollCode), { deviceCode: result.deviceCode, kind: parsed.data.kind, clientName: parsed.data.clientName ?? 'CLI', until: Date.now() + result.expiresIn * 1000,
      interval: result.interval, nextPoll: Date.now() + result.interval * 1000, busy: false });
    return { pollCode, userCode: result.userCode, verificationUrl: result.verificationUrl, expiresIn: result.expiresIn, interval: result.interval };
  });
  app.post('/api/account/login/poll', bodyLimit, async (request, reply) => {
    rate(request, 'poll', 120);
    const parsed = z.object({ pollCode: z.string().regex(/^[0-9a-f]{64}$/) }).strict().safeParse(request.body);
    if (!parsed.success) throw new MembershipError('INVALID_REQUEST', 400);
    const key = hash(parsed.data.pollCode);
    const login = logins.get(key);
    if (!login || login.until <= Date.now()) { logins.delete(key); throw new MembershipError('LOGIN_EXPIRED', 401); }
    if (login.kind === 'browser' ? request.headers.origin !== requestOrigin(request) : Boolean(request.headers.origin)) throw new MembershipError('INVALID_ORIGIN');
    if (login.busy || login.nextPoll > Date.now()) return { pending: true, interval: login.interval };
    login.busy = true;
    login.nextPoll = Date.now() + login.interval * 1000;
    try {
      const result = await membership.casdoor.pollLogin(login.deviceCode);
      if ('pending' in result) {
        if (result.slowDown) login.interval = Math.min(login.interval + 5, 60);
        return { pending: true, interval: login.interval };
      }
      const member = await membership.access(result.accessToken);
      logins.delete(key);
      if (login.kind === 'cli') {
        return { authenticated: true, ...result, client: store.issueAccountClient(member.userId, login.clientName) };
      }
      return browserSession(request, reply, result, member);
    } catch (error) {
      if (error instanceof MembershipError && error.statusCode === 401) logins.delete(key);
      throw error;
    } finally { login.busy = false; }
  });
  app.post('/api/account/refresh', bodyLimit, async request => {
    rate(request, 'refresh', 30);
    const parsed = z.object({ refreshToken: z.string().min(1).max(4096) }).strict().safeParse(request.body);
    if (!parsed.success) throw new MembershipError('INVALID_REQUEST', 400);
    return membership.casdoor.refresh(parsed.data.refreshToken);
  });
  app.get('/api/account/me', async request => {
    if (!cookie(request) && !request.headers.authorization) return { authenticated: false };
    const { member, session } = await authenticate(request, true);
    return { authenticated: true, member, clients: store.accountClients(member.userId), ...(session ? { csrfToken: session.csrf } : {}),
      usage: { devices: store.ownedDevices(member.userId).length, channels: options.countChannels(member.userId), relay: { period: relayPeriod(), usedBytes: store.relayBytes('user', member.userId, relayPeriod()), limitBytes: member.entitlements.relayMonthlyBytes } }, devices: options.devices(member.userId) };
  });
  app.post('/api/account/logout', bodyLimit, async (request, reply) => {
    await authenticate(request);
    const id = cookie(request); if (id) sessions.delete(id);
    setCookie(request, reply, '', 0);
    return { ok: true };
  });
  app.delete('/api/account/clients/:clientId', async request => {
    const { member } = await authenticate(request, true);
    const parsed = z.object({ clientId: z.string().regex(/^[0-9a-f]{32}$/) }).safeParse(request.params);
    if (!parsed.success) throw new MembershipError('INVALID_REQUEST', 400);
    if (!store.revokeAccountClient(member.userId, parsed.data.clientId)) throw new MembershipError('CLIENT_NOT_FOUND', 404);
    options.revokeClient(member.userId, parsed.data.clientId);
    return { ok: true };
  });
  app.post('/api/account/devices/claim', bodyLimit, async request => {
    const { member } = await authenticate(request);
    rate(request, 'claim', 10);
    const parsed = z.object({ deviceId: deviceIdSchema, pairingCode: z.string().regex(/^[0-9A-F]{8}$/) }).strict().safeParse(request.body);
    if (!parsed.success) throw new MembershipError('INVALID_REQUEST', 400);
    if (store.deviceOwner(parsed.data.deviceId) === member.userId) return { ok: true, deviceId: parsed.data.deviceId };
    options.claim(member, parsed.data.deviceId, parsed.data.pairingCode);
    return { ok: true, deviceId: parsed.data.deviceId };
  });
  app.get('/api/account/devices/:deviceId/availability', async request => {
    const { member } = await authenticate(request);
    const parsed = deviceIdSchema.safeParse((request.params as { deviceId: string }).deviceId);
    if (!parsed.success) throw new MembershipError('INVALID_REQUEST', 400);
    const owner = store.deviceOwner(parsed.data);
    if (owner && owner !== member.userId) throw new MembershipError('DEVICE_ALREADY_CLAIMED', 409);
    return { available: true };
  });
  app.delete('/api/account/devices/:deviceId', async request => {
    const { member } = await authenticate(request);
    const parsed = deviceIdSchema.safeParse((request.params as { deviceId: string }).deviceId);
    if (!parsed.success || !options.release(member, parsed.data)) throw new MembershipError('DEVICE_NOT_OWNED', 404);
    return { ok: true };
  });
  app.addHook('onClose', async () => { sessions.clear(); logins.clear(); rates.clear(); });
}
