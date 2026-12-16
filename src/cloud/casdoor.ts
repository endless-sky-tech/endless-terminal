import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import type { MembershipConfig } from './membership-config.js';

export class MembershipError extends Error {
  constructor(readonly code: string, readonly statusCode = 403) { super(code); }
}
export interface MemberIdentity { userId: string; username: string; displayName: string; expiresAt: number }
export const subscriptionSchema = z.object({
  owner: z.string(), user: z.string(), plan: z.string(), state: z.string(),
  startTime: z.string(), endTime: z.string(),
});
export type Subscription = z.infer<typeof subscriptionSchema>;
const tokenSchema = z.object({
  access_token: z.string().min(1).max(4096),
  refresh_token: z.string().min(1).max(4096).optional(),
  expires_in: z.number().int().positive(),
});
export interface MemberTokens { accessToken: string; refreshToken?: string; expiresAt: number }

/** 只与部署者指定的 Casdoor 通信；访问令牌验签及在线账号检查都不能被购买回跳替代。 */
export class CasdoorClient {
  private readonly keys;
  private readonly secret: string;
  constructor(readonly config: MembershipConfig) {
    this.secret = process.env[config.clientSecretEnv] ?? '';
    if (!this.secret) throw new Error(`Missing Casdoor secret environment variable: ${config.clientSecretEnv}`);
    this.keys = createRemoteJWKSet(new URL(`/.well-known/${encodeURIComponent(config.application)}/jwks`, config.issuer), { timeoutDuration: 8000 });
  }

  private async request(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    try {
      const response = await fetch(new URL(path, this.config.issuer), { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (response.status >= 500) { await response.body?.cancel(); throw new Error('Casdoor unavailable'); }
      const text = await response.text();
      if (text.length > 1024 * 1024) throw new Error('Oversized Casdoor response');
      const data: unknown = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Casdoor response');
      if (!response.ok && !(typeof (data as Record<string, unknown>).error === 'string')) throw new Error('Casdoor request failed');
      return data as Record<string, unknown>;
    } catch { throw new MembershipError('IDENTITY_UNAVAILABLE', 503); }
  }

  async identify(token: string): Promise<MemberIdentity> {
    try {
      const { payload } = await jwtVerify(token, this.keys, {
        issuer: this.config.issuer, audience: this.config.clientId,
        algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'owner', 'name', 'tokenType'],
      });
      if (payload.tokenType !== 'access-token' || payload.owner !== this.config.organization
        || typeof payload.sub !== 'string' || !payload.sub || typeof payload.name !== 'string' || !payload.name
        || payload.isForbidden === true || payload.isDeleted === true) throw new Error('Invalid member identity');
      return { userId: payload.sub, username: payload.name,
        displayName: typeof payload.displayName === 'string' ? payload.displayName : payload.name,
        expiresAt: payload.exp! * 1000 };
    } catch (error) {
      if (error instanceof Error && ['JWKSTimeout', 'TypeError'].includes(error.name)) throw new MembershipError('IDENTITY_UNAVAILABLE', 503);
      throw new MembershipError('AUTH_FAILED', 401);
    }
  }

  async subscriptions(token: string, member: MemberIdentity): Promise<Subscription[]> {
    const headers = { authorization: `Bearer ${token}` };
    const info = await this.request('/api/userinfo', { headers });
    if (info.sub !== member.userId || info.error || info.status === 'error') throw new MembershipError('AUTH_FAILED', 401);
    return this.memberSubscriptions(member);
  }

  /** 设备授权不携带账号令牌；仅以 Cloud 已登记的归属查询账号状态与权益。 */
  async owner(userId: string): Promise<{ member: MemberIdentity; subscriptions: Subscription[] }> {
    const params = new URLSearchParams({ owner: this.config.organization, userId });
    const result = await this.request(`/api/get-user?${params}`, { headers: {
      authorization: `Basic ${Buffer.from(`${this.config.clientId}:${this.secret}`).toString('base64')}`,
    } });
    const parsed = z.object({ id: z.literal(userId), owner: z.literal(this.config.organization), name: z.string().min(1),
      displayName: z.string().optional(), isForbidden: z.boolean(), isDeleted: z.boolean() }).safeParse(result.data);
    if (result.status !== 'ok' || !parsed.success || parsed.data.isForbidden || parsed.data.isDeleted) throw new MembershipError('OWNER_UNAVAILABLE');
    const member = { userId, username: parsed.data.name, displayName: parsed.data.displayName ?? parsed.data.name, expiresAt: Date.now() + 30_000 };
    return { member, subscriptions: await this.memberSubscriptions(member) };
  }

  private async memberSubscriptions(member: MemberIdentity): Promise<Subscription[]> {
    const params = new URLSearchParams({ owner: this.config.organization, field: 'user', value: member.username });
    // Casdoor 管理 API 使用服务端应用凭据；查询范围必须来自已验签且在线核验的用户。
    const result = await this.request(`/api/get-subscriptions?${params}`, { headers: {
      authorization: `Basic ${Buffer.from(`${this.config.clientId}:${this.secret}`).toString('base64')}`,
    } });
    if (result.status !== 'ok') throw new MembershipError('MEMBERSHIP_UNAVAILABLE', 503);
    const parsed = z.array(subscriptionSchema).safeParse(result.data ?? []);
    if (!parsed.success) throw new MembershipError('MEMBERSHIP_UNAVAILABLE', 503);
    // 即使上游权限配置错误也不能把别人的订阅当作当前用户的权益。
    return parsed.data.filter(sub => sub.owner === this.config.organization && sub.user === member.username);
  }

  async startLogin(): Promise<{ deviceCode: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number }> {
    const result = await this.request('/api/device-auth', {
      method: 'POST', body: new URLSearchParams({ client_id: this.config.clientId, scope: 'openid profile offline_access' }),
    });
    const parsed = z.object({ device_code: z.string().min(1).max(4096), user_code: z.string().min(1).max(100),
      verification_uri: z.string().url(), verification_uri_complete: z.string().url().optional(),
      expires_in: z.number().int().positive().max(3600), interval: z.number().int().positive().max(60).default(5) }).safeParse(result);
    if (!parsed.success) throw new MembershipError('LOGIN_UNAVAILABLE', 503);
    const data = parsed.data;
    const verificationUrl = data.verification_uri_complete ?? data.verification_uri;
    if (new URL(verificationUrl).origin !== this.config.issuer) throw new MembershipError('LOGIN_UNAVAILABLE', 503);
    return { deviceCode: data.device_code, userCode: data.user_code, verificationUrl, expiresIn: data.expires_in, interval: data.interval };
  }

  private async tokenRequest(params: Record<string, string>): Promise<MemberTokens | { pending: true; slowDown: boolean }> {
    const result = await this.request('/api/login/oauth/access_token', {
      method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${this.config.clientId}:${this.secret}`).toString('base64')}` },
      body: new URLSearchParams(params),
    });
    if (result.error === 'authorization_pending' || result.error === 'slow_down') return { pending: true, slowDown: result.error === 'slow_down' };
    if (result.error || result.status === 'error') throw new MembershipError('LOGIN_DENIED', 401);
    const parsed = tokenSchema.safeParse(result);
    if (!parsed.success) throw new MembershipError('LOGIN_UNAVAILABLE', 503);
    const tokens = parsed.data;
    const member = await this.identify(tokens.access_token);
    return { accessToken: tokens.access_token, ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
      expiresAt: Math.min(Date.now() + tokens.expires_in * 1000, member.expiresAt) };
  }
  pollLogin(deviceCode: string) { return this.tokenRequest({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode }); }
  async login(username: string, password: string): Promise<MemberTokens> {
    const result = await this.tokenRequest({ grant_type: 'password', username, password, scope: 'openid profile offline_access' });
    if ('pending' in result) throw new MembershipError('LOGIN_DENIED', 401);
    return result;
  }
  async signup(username: string, password: string): Promise<void> {
    const result = await this.request('/api/signup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ application: this.config.application, organization: this.config.organization,
        username, password, confirm: password, name: username, type: 'signup' }),
    });
    if (result.status !== 'ok') {
      // 上游错误可能包含用户输入；只返回固定错误码，不能透传密码或内部配置。
      const message = typeof result.msg === 'string' ? result.msg : '';
      throw new MembershipError(/already exists|already taken|已存在/i.test(message) ? 'USERNAME_TAKEN' : 'SIGNUP_DENIED', 400);
    }
  }
  async refresh(refreshToken: string): Promise<MemberTokens> {
    const result = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
    if ('pending' in result) throw new MembershipError('LOGIN_DENIED', 401);
    return { ...result, refreshToken: result.refreshToken ?? refreshToken };
  }
}
