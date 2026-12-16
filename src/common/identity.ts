import { randomBytes } from 'node:crypto';
import { z } from 'zod';

/**
 * 设备身份与访问秘钥的共享定义：服务端、CLI、cloud 和 agent 校验同一套格式，
 * 各入口不再各自复制正则。deviceId 不是机密，秘钥只在握手时以 Bearer 传输。
 */

/** 唯一设备 ID：`dev-` 加 16 位小写 hex，服务端首次启动生成并持久化，重启保持不变。 */
export const deviceIdSchema = z.string().regex(/^dev-[0-9a-f]{16}$/);
export type DeviceId = z.infer<typeof deviceIdSchema>;

export function generateDeviceId(): string {
  return `dev-${randomBytes(8).toString('hex')}`;
}

export function isValidDeviceId(value: unknown): value is DeviceId {
  return deviceIdSchema.safeParse(value).success;
}

/**
 * 访问秘钥沿用 bearer token 的 wire 语义：非空、无空白或控制字符、最多 4096 字符。
 * 自动生成的秘钥是 32 字节随机值的 64 位 hex；`--token` 允许自定义值，但仍须满足该格式。
 */
export const authTokenSchema = z.string().min(1).max(4096).regex(/^[^\s\x00-\x1f\x7f]+$/);

export function isValidAuthToken(value: unknown): value is string {
  return authTokenSchema.safeParse(value).success;
}

export function generateAuthToken(): string {
  return randomBytes(32).toString('hex');
}
