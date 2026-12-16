import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { membershipConfigSchema, type MembershipConfig } from './membership-config.js';
import { z } from 'zod';
import { iceUrlSchema } from '../common/ice.js';

const cloudTurnSchema = z.object({
  url: iceUrlSchema.refine(value => value.startsWith('turn:')),
  realm: z.string().min(1).max(128),
  userdb: z.string().min(1).max(4096),
}).strict();
export type CloudTurnConfig = z.infer<typeof cloudTurnSchema>;

const relayLimitsSchema = z.object({
  bytesPerSecond: z.number().int().min(1024).max(1024 * 1024 * 1024).nullable().default(null),
  monthlyBytes: z.number().int().nonnegative().safe().nullable().default(null),
}).strict();
export type CloudRelayLimits = z.infer<typeof relayLimitsSchema>;

export interface CloudConfig {
  /** 把守 WS /cloud 连接与 REST 的访问令牌。 */
  token: string;
  /** 公网管理页的唯一 HTTPS 来源；空值时仅允许本机回环管理。 */
  adminOrigin: string;
  name: string;
  /** 外部 coturn 的公网 STUN 端点；空地址表示不提供 P2P 地址发现。 */
  stunAddr: string;
  stunPort: number;
  /** 与 coturn 共用的鉴权库；Cloud 按控制通道签发与撤销独立凭据。 */
  turn?: CloudTurnConfig;
  limits: CloudLimits;
  /** 总中继保护；空值表示只监测，不设置总带宽或月度准入额度。 */
  relay: CloudRelayLimits;
  /** 配置后启用 Casdoor 会员云；无此配置的私有 Cloud 使用部署者的访问令牌。 */
  membership?: MembershipConfig;
}

export interface CloudLimits {
  maxRegistersPerIpMinute: number;
  maxRegistersPerDeviceMinute: number;
  maxEnrollmentsPerIpHour: number;
  maxFailedAuthPerIpMinute: number;
}

export const DEFAULT_CLOUD_LIMITS: CloudLimits = {
  maxRegistersPerIpMinute: 120, maxRegistersPerDeviceMinute: 10,
  maxEnrollmentsPerIpHour: 120, maxFailedAuthPerIpMinute: 20,
};

export const DEFAULT_CLOUD_PORT = 38767;

export function getDefaultCloudConfigDir(): string {
  if (process.env.ENDLESS_CLOUD_CONFIG_DIR) return process.env.ENDLESS_CLOUD_CONFIG_DIR;
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'endlesst-cloud-source');
}

function configPath(configDir: string): string {
  return join(configDir, 'config.json');
}

function normalizePort(value: unknown, fallback: number): number {
  const numberValue = Number(value);
  return Number.isInteger(numberValue) && numberValue >= 1 && numberValue <= 65535 ? numberValue : fallback;
}

function normalizeLimits(value: unknown): CloudLimits {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return Object.fromEntries(Object.entries(DEFAULT_CLOUD_LIMITS).map(([key, fallback]) => {
    const numberValue = Number(input[key]);
    return [key, Number.isInteger(numberValue) && numberValue > 0 && numberValue <= 100_000 ? numberValue : fallback];
  })) as unknown as CloudLimits;
}

function normalizeAdminOrigin(value: unknown): string {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string') throw new Error('adminOrigin 必须是 HTTPS 来源。');
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
    return url.origin;
  } catch {
    throw new Error('adminOrigin 必须是无路径的 HTTPS 来源。');
  }
}

function normalize(config: Partial<CloudConfig>): CloudConfig {
  if (typeof config.token !== 'string' || config.token.length > 4096 || !/^[^\s\x00-\x1f\x7f]+$/.test(config.token)) throw new Error('Cloud token 无效。');
  return {
    token: config.token,
    adminOrigin: normalizeAdminOrigin(config.adminOrigin),
    name: typeof config.name === 'string' && config.name.trim() ? config.name.trim().slice(0, 64) : 'endlesst-cloud',
    stunAddr: typeof config.stunAddr === 'string' ? config.stunAddr.trim() : '',
    stunPort: normalizePort(config.stunPort, 3478),
    ...(config.turn ? { turn: cloudTurnSchema.parse(config.turn) } : {}),
    limits: normalizeLimits(config.limits),
    relay: relayLimitsSchema.parse(config.relay ?? {}),
    ...(config.membership ? { membership: membershipConfigSchema.parse(config.membership) } : {}),
  };
}

/** 读取 cloud 配置；文件不存在时返回 null（由调用方决定生成默认值）。 */
export async function loadCloudConfig(configDir: string): Promise<CloudConfig | null> {
  try {
    const parsed = JSON.parse(await readFile(configPath(configDir), 'utf8')) as Partial<CloudConfig>;
    return normalize(parsed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`cloud 配置文件无效：${configPath(configDir)}`);
  }
}

export async function saveCloudConfig(configDir: string, config: CloudConfig): Promise<void> {
  const path = configPath(configDir);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** 命令行/env 覆盖项，可启动时注入并持久化。 */
export function applyOverrides(config: CloudConfig, overrides: Partial<CloudConfig>): CloudConfig {
  const merged = normalize({ ...config, ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined && v !== '')) });
  return merged;
}
