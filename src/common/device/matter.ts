import { z } from 'zod';

/** Matter 的 64 位身份使用十进制字符串，避免 JSON number 丢失精度。 */
export const matterNodeIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/).refine(value => BigInt(value) <= 0xffffffffffffffffn);
export const matterEndpointIdSchema = z.number().int().min(0).max(65534);
export const matterElementIdSchema = z.number().int().min(0).max(0xffffffff);
export const matterValueSchema = z.json();
export type MatterValue = z.infer<typeof matterValueSchema>;

export const matterDeviceSchema = z.object({
  nodeId: matterNodeIdSchema,
  name: z.string().min(1).max(128),
  status: z.enum(['connected', 'connecting', 'disconnected']),
  manufacturer: z.string().optional(),
  product: z.string().optional(),
  endpoints: z.array(z.object({
    endpointId: matterEndpointIdSchema,
    deviceTypes: z.array(z.object({ id: matterElementIdSchema, name: z.string() }).strict()),
    clusters: z.array(z.object({
      id: matterElementIdSchema, name: z.string(),
      attributes: z.array(z.object({
        id: matterElementIdSchema, name: z.string(), writable: z.boolean(), value: matterValueSchema.optional(),
      }).strict()),
      commands: z.array(z.object({ id: matterElementIdSchema, name: z.string() }).strict()),
    }).strict()),
  }).strict()).max(128),
}).strict();
export type MatterDevice = z.infer<typeof matterDeviceSchema>;
export const matterSnapshotSchema = z.object({ revision: z.number().int().nonnegative(), devices: z.array(matterDeviceSchema).max(128) }).strict();
export const matterPathSchema = z.object({
  nodeId: matterNodeIdSchema, endpointId: matterEndpointIdSchema, clusterId: matterElementIdSchema,
}).strict();

/** 通用 RPC 值中的 bigint 和字节串使用带类型的对象，可无损往返。 */
export function encodeMatterValue(value: unknown): MatterValue {
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return value.map(encodeMatterValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== undefined).map(([key, item]) => [key, encodeMatterValue(item)]));
  if (value === undefined) return null;
  return matterValueSchema.parse(value);
}

export function decodeMatterValue(value: MatterValue): unknown {
  if (Array.isArray(value)) return value.map(decodeMatterValue);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 1 && typeof value.$bigint === 'string') {
      if (!/^-?[0-9]{1,20}$/.test(value.$bigint)) throw new Error('Invalid Matter bigint');
      return BigInt(value.$bigint);
    }
    if (entries.length === 1 && typeof value.$bytes === 'string') {
      const data = Buffer.from(value.$bytes, 'base64');
      if (data.toString('base64') !== value.$bytes) throw new Error('Invalid Matter byte string');
      return new Uint8Array(data);
    }
    return Object.fromEntries(entries.map(([key, item]) => [key, decodeMatterValue(item)]));
  }
  return value;
}
