import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { z } from 'zod';
import { DeviceError } from '../../common/device/protocol.js';
import { accountStatusSchema } from '../../common/account.js';

const savedSchema = z.object({ cloud: z.string().url(), accessToken: z.string().min(1).max(4096),
  refreshToken: z.string().min(1).max(4096).optional(), expiresAt: z.number().int().positive() }).strict();
type Saved = z.infer<typeof savedSchema>;
type Status = z.infer<typeof accountStatusSchema>;
const memberReplySchema = z.looseObject({
  member: z.looseObject({ username: z.string(), displayName: z.string(), planLabel: z.string() }),
  devices: accountStatusSchema.shape.devices.unwrap(),
  usage: z.looseObject({ devices: z.number().int().nonnegative(), relay: z.looseObject({ usedBytes: z.number().nonnegative(), limitBytes: z.number().nonnegative().nullable() }) }),
});
interface AgentState { agent: { enabled: boolean; cloudUrl: string; name: string; paired: boolean }; status?: { deviceId: string; pairingCode?: string; pairingStatus?: string } }
interface Options { configDir: string; deviceId: string; agentGet(): Promise<AgentState>; enable(repair?: boolean): Promise<void> }

/** 密码只用于一次 HTTPS 登录；持久化令牌不返回 Web UI，设备操作继续使用统一 gateway。 */
export class TerminalAccountService {
  private readonly path: string;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly options: Options) { this.path = join(options.configDir, 'account.json'); }
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task); this.queue = result.catch(() => {}); return result;
  }
  private base(url: string): string {
    const value = new URL(url);
    if (value.username || value.password || !(value.protocol === 'wss:' || value.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(value.hostname))) throw new DeviceError('INVALID_ARGUMENT', '账号服务需要安全的 Cloud 地址。');
    value.protocol = value.protocol === 'wss:' ? 'https:' : 'http:';
    value.pathname = '/'; value.search = ''; value.hash = ''; return value.origin;
  }
  private async save(value: Saved | null): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${randomBytes(8).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(value) + '\n', { mode: 0o600 }); await rename(tmp, this.path);
  }
  private async load(): Promise<Saved | undefined> {
    try { const parsed = savedSchema.safeParse(JSON.parse(await readFile(this.path, 'utf8'))); return parsed.success ? parsed.data : undefined; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw new DeviceError('UNAVAILABLE', '无法读取账号会话。'); }
  }
  private async request(cloud: string, path: string, body?: unknown, token?: string): Promise<Record<string, unknown>> {
    let response: Response;
    try { response = await fetch(`${cloud}/api/account/${path}`, { method: body ? 'POST' : 'GET', redirect: 'error',
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10_000) }); }
    catch { throw new DeviceError('UNAVAILABLE', '账号服务暂时不可用，请检查网络后重试。'); }
    const value = z.record(z.string(), z.unknown()).safeParse(await response.json().catch(() => undefined));
    if (!value.success) throw new DeviceError('UNAVAILABLE', '账号服务响应无效，请稍后重试。');
    if (!response.ok) {
      const code = typeof value.data.error === 'string' && /^[A-Z_]{1,64}$/.test(value.data.error) ? value.data.error : 'ACCOUNT_UNAVAILABLE';
      throw new DeviceError(response.status === 401 ? 'FORBIDDEN' : 'UNAVAILABLE', code, response.status, { accountError: code });
    }
    return value.data;
  }
  private async session(): Promise<Saved | undefined> {
    const saved = await this.load(); if (!saved) return;
    if (saved.cloud !== this.base((await this.options.agentGet()).agent.cloudUrl)) { await this.save(null); return; }
    if (saved.expiresAt <= Date.now() + 30_000) {
      if (!saved.refreshToken) { await this.save(null); return; }
      try {
        const tokens = await this.request(saved.cloud, 'refresh', { refreshToken: saved.refreshToken });
        const renewed = savedSchema.parse({ cloud: saved.cloud, ...tokens }); await this.save(renewed); return renewed;
      } catch (error) { if (error instanceof DeviceError && error.status === 401) await this.save(null); throw error; }
    }
    return saved;
  }
  private async view(saved: Saved): Promise<Status> {
    let value;
    try { value = memberReplySchema.parse(await this.request(saved.cloud, 'me', undefined, saved.accessToken)); }
    catch (error) { if (error instanceof DeviceError && error.status === 401) await this.save(null); throw error; }
    const current = await this.options.agentGet();
    return accountStatusSchema.parse({ authenticated: true,
      member: { username: value.member.username, displayName: value.member.displayName, planLabel: value.member.planLabel },
      devices: value.devices, currentDevice: { name: current.agent.name || hostname(), bound: value.devices.some((device: { deviceId: string }) => device.deviceId === this.options.deviceId) },
      usage: { devices: value.usage.devices,
        relayUsedBytes: value.usage.relay.usedBytes, relayLimitBytes: value.usage.relay.limitBytes } });
  }
  private async bindSession(saved: Saved): Promise<Status> {
    let view = await this.view(saved);
    if (view.currentDevice?.bound) { await this.options.enable(); return view; }
    try { await this.request(saved.cloud, `devices/${this.options.deviceId}/availability`, undefined, saved.accessToken); }
    catch (error) { if (error instanceof DeviceError) return { ...view, bindingError: String((error.data as { accountError?: string })?.accountError ?? 'PAIRING_FAILED') }; throw error; }
    await this.options.enable((await this.options.agentGet()).agent.paired);
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
      const current = await this.options.agentGet();
      if (current.agent.paired) return { ...view, bindingError: 'DEVICE_ALREADY_CLAIMED' };
      const pairingCode = current.status?.pairingCode;
      if (pairingCode && ['pending', 'guest'].includes(current.status?.pairingStatus ?? '')) {
        try { await this.request(saved.cloud, 'devices/claim', { deviceId: this.options.deviceId, pairingCode }, saved.accessToken); }
        catch (error) {
          if (error instanceof DeviceError) return { ...view, bindingError: String((error.data as { accountError?: string })?.accountError ?? 'PAIRING_FAILED') };
          throw error;
        }
        while (Date.now() < until && !(await this.options.agentGet()).agent.paired) await new Promise(resolve => setTimeout(resolve, 50));
        view = await this.view(saved); return view;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return { ...view, bindingError: 'PAIRING_FAILED' };
  }
  status(): Promise<Status> { return this.serial(async () => { const saved = await this.session(); return saved ? this.view(saved) : { authenticated: false }; }); }
  login(username: string, password: string): Promise<Status> {
    return this.serial(async () => {
      const cloud = this.base((await this.options.agentGet()).agent.cloudUrl);
      const tokens = await this.request(cloud, 'login/password', { username, password, kind: 'terminal' });
      const saved = savedSchema.parse({ cloud, accessToken: tokens.accessToken, ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}), expiresAt: tokens.expiresAt });
      await this.view(saved); await this.save(saved);
      try { return await this.bindSession(saved); }
      catch (error) { if (error instanceof DeviceError) return { ...await this.view(saved), bindingError: 'PAIRING_FAILED' }; throw error; }
    });
  }
  bind(): Promise<Status> { return this.serial(async () => { const saved = await this.session(); if (!saved) throw new DeviceError('FORBIDDEN', 'AUTH_FAILED', 401); return this.bindSession(saved); }); }
  logout(): Promise<Status> { return this.serial(async () => { await this.save(null); return { authenticated: false }; }); }
}
