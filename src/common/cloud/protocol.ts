import { z } from 'zod';
import { deviceIdSchema } from '../identity.js';
import { memberClientSchema, memberGrantSchema } from './member-access.js';
import { iceServerSchema } from '../ice.js';
import { accessIdSchema, accessRequestSchema, accessProofSchema, accessGrantSchema } from '../device-access.js';

/** cloud 协议版本；CLI/agent 与 cloud 握手时校验，不匹配视为不兼容。 */
export const CLOUD_PROTOCOL_VERSION = 8;

/** 归一化 cloud 连接地址：仅允许 ws/wss，补全 /cloud 路径。 */
export function normalizeCloudUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`cloud 地址无效：${value}`);
  }
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('cloud 地址必须是 ws:// 或 wss:// 形式。');
  }
  if (url.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('远程 cloud 必须使用 wss://。');
  }
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}/cloud`;
}

const portSchema = z.number().int().min(1).max(65535);
const tokenSchema = z.string().min(1).max(4096).regex(/^[^\s\x00-\x1f\x7f]+$/);
const requestIdSchema = z.string().min(8).max(64);
const channelIdSchema = z.number().int().min(1).max(0xffffffff);

/** Cloud 下发的外部 STUN 公网端点；仅用于 ICE 地址发现，不承载设备数据。 */
export const stunInfoSchema = z.object({
  addr: z.string().min(1).max(255),
  port: portSchema,
});
export type StunInfo = z.infer<typeof stunInfoSchema>;

// ---- 数据帧：二进制 WS 帧 = 4 字节 BE channelId + payload ----

export interface DataFrame {
  channelId: number;
  payload: Buffer;
}

export function encodeDataFrame(channelId: number, payload: Buffer): Buffer {
  if (!Number.isInteger(channelId) || channelId < 1 || channelId > 0xffffffff) {
    throw new Error(`无效的通道号：${channelId}`);
  }
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(channelId, 0);
  payload.copy(frame, 4);
  return frame;
}

export function decodeDataFrame(data: Buffer): DataFrame | undefined {
  if (data.length < 5) return undefined;
  return { channelId: data.readUInt32BE(0), payload: data.subarray(4) };
}

// ---- 控制消息（JSON 文本帧） ----

export const helloSchema = z.object({
  type: z.literal('hello'),
  v: z.number().int(),
  role: z.enum(['agent', 'cli', 'enroll']),
  guest: z.boolean().optional(),
  token: tokenSchema.optional(),
  client: memberClientSchema.optional(),
  access: accessRequestSchema.optional(),
  deviceId: deviceIdSchema.optional(),
});
export type HelloMessage = z.infer<typeof helloSchema>;

export const helloAckSchema = z.object({
  type: z.literal('helloAck'),
  ok: z.boolean(),
  error: z.string().optional(),
  code: z.string().optional(),
  cloudName: z.string().max(64).optional(),
  cloudVersion: z.string().max(32).optional(),
  protocol: z.number().int().optional(),
  access: accessGrantSchema.optional(),
});
export type HelloAckMessage = z.infer<typeof helloAckSchema>;

export const registerSchema = z.object({
  type: z.literal('register'),
  guest: z.boolean().optional(),
  pairingCode: z.string().regex(/^[0-9A-F]{8}$/).optional(),
  deviceId: deviceIdSchema,
  name: z.string().min(1).max(128),
  version: z.string().min(1).max(32),
  capabilities: z.array(z.string().min(1).max(128)).max(512),
  p2p: z.boolean(),
});
export type RegisterMessage = z.infer<typeof registerSchema>;

export const relayUsageSchema = z.object({ period: z.string().regex(/^\d{4}-\d{2}$/), usedBytes: z.number().int().nonnegative().safe(), limitBytes: z.number().int().nonnegative().safe().nullable() });
export type RelayUsage = z.infer<typeof relayUsageSchema>;

export const registerAckSchema = z.object({
  type: z.literal('registerAck'),
  access: z.enum(['guest', 'account']).optional(),
  relayUsage: relayUsageSchema.optional(),
  ok: z.boolean(),
  error: z.string().optional(),
  code: z.string().optional(),
});
export type RegisterAckMessage = z.infer<typeof registerAckSchema>;

export const enrollRequestSchema = z.object({
  type: z.literal('enroll.request'),
  guest: z.boolean().optional(),
  deviceId: deviceIdSchema,
  name: z.string().min(1).max(128),
  credentialHash: z.string().regex(/^[0-9a-f]{64}$/),
  pairingCode: z.string().regex(/^[0-9A-F]{8}$/),
});
export const enrollResultSchema = z.object({
  type: z.literal('enroll.result'),
  access: z.enum(['guest', 'account']).optional(),
  status: z.enum(['pending', 'approved', 'rejected']),
  requestId: z.string().optional(),
  error: z.string().optional(),
});

export const guestChallengeSchema = z.object({ type: z.literal('guest.challenge'), requestId: requestIdSchema, deviceId: deviceIdSchema, nonce: z.string().regex(/^[0-9a-f]{64}$/) });
export const guestProofSchema = z.object({ type: z.literal('guest.proof'), requestId: requestIdSchema, proof: z.string().regex(/^[0-9a-f]{64}$/) });
export const guestVerifySchema = guestChallengeSchema.extend({ type: z.literal('guest.verify'), proof: z.string().regex(/^[0-9a-f]{64}$/) });
export const guestVerifiedSchema = z.object({ type: z.literal('guest.verified'), requestId: requestIdSchema, ok: z.boolean() });
export const accessChallengeSchema = guestChallengeSchema.extend({ type: z.literal('access.challenge') });
export const accessProofMessageSchema = z.object({ type: z.literal('access.proof'), requestId: requestIdSchema, proof: accessProofSchema });
export const accessVerifySchema = accessChallengeSchema.extend({ type: z.literal('access.verify'), access: accessRequestSchema, proof: accessProofSchema });
export const accessVerifiedSchema = z.object({ type: z.literal('access.verified'), requestId: requestIdSchema,
  ok: z.boolean(), code: z.string().regex(/^[A-Z_]{1,64}$/).optional(), grant: accessGrantSchema.optional() });
export const accessRevokedSchema = z.object({ type: z.literal('access.revoked'), id: accessIdSchema,
  code: z.enum(['ACCESS_REVOKED', 'ACCESS_EXPIRED']) });
export const deviceClaimedSchema = z.object({ type: z.literal('device.claimed') });
export const relayUsageMessageSchema = z.object({ type: z.literal('relay.usage'), usage: relayUsageSchema });

export const heartbeatSchema = z.object({
  type: z.literal('heartbeat'),
  ts: z.number().int(),
});
export type HeartbeatMessage = z.infer<typeof heartbeatSchema>;

/** CLI → cloud：请求建立到某设备的通道。 */
export const channelOpenFromClientSchema = z.object({
  type: z.literal('channel.open'),
  requestId: requestIdSchema,
  deviceId: deviceIdSchema,
  transport: z.enum(['auto', 'p2p', 'turn', 'relay']),
});
export type ChannelOpenFromClientMessage = z.infer<typeof channelOpenFromClientSchema>;

/** cloud → agent：指派通道；WebRTC 通道携带 ICE 配置，TURN 仅在授权后签发。 */
export const channelOpenForAgentSchema = z.object({
  type: z.literal('channel.open'),
  channelId: channelIdSchema,
  transport: z.enum(['relay', 'p2p', 'turn']),
  iceServers: z.array(iceServerSchema).max(8).optional(),
  memberGrant: memberGrantSchema.optional(),
  accessGrant: accessGrantSchema.optional(),
});
export type ChannelOpenForAgentMessage = z.infer<typeof channelOpenForAgentSchema>;

/** agent → cloud：通道准备结果，不携带设备侧访问凭据。 */
export const channelOpenAckSchema = z.object({
  type: z.literal('channel.openAck'),
  channelId: channelIdSchema,
  ok: z.boolean(),
  error: z.string().optional(),
});
export type ChannelOpenAckMessage = z.infer<typeof channelOpenAckSchema>;

/** cloud → CLI：通道建立结果。 */
export const channelOpenedSchema = z.object({
  type: z.literal('channel.opened'),
  requestId: requestIdSchema,
  ok: z.boolean(),
  error: z.string().optional(),
  errorMessage: z.string().max(512).optional(),
  errorDetails: z.union([
    z.object({ scope: z.enum(['guest', 'account', 'cloud', 'device', 'client']), current: z.number().int().nonnegative(), limit: z.number().int().nonnegative(), retryAfterMs: z.number().int().nonnegative() }),
    z.object({ scope: z.enum(['account', 'cloud']), ...relayUsageSchema.shape, resetsAt: z.string().datetime() }),
  ]).optional(),
  transport: z.enum(['relay', 'p2p', 'turn']).optional(),
  channelId: channelIdSchema.optional(),
  iceServers: z.array(iceServerSchema).max(8).optional(),
});
export type ChannelOpenedMessage = z.infer<typeof channelOpenedSchema>;

/** CLI → Cloud：relay TCP 桥已接通，或 P2P 数据面已通过设备 RPC 探测。 */
export const channelReadySchema = z.object({ type: z.literal('channel.ready'), channelId: channelIdSchema });
/** Terminal 上报 TURN 数据面累计字节；不包含信令、信用帧和加密开销。 */
export const channelUsageSchema = z.object({ type: z.literal('channel.usage'), channelId: channelIdSchema,
  uploadBytes: z.number().int().nonnegative().safe(), downloadBytes: z.number().int().nonnegative().safe() }).strict();

export const channelCloseSchema = z.object({
  type: z.literal('channel.close'),
  channelId: channelIdSchema,
  reason: z.string().max(256).optional(),
});
export type ChannelCloseMessage = z.infer<typeof channelCloseSchema>;

export const channelClosedSchema = z.object({
  type: z.literal('channel.closed'),
  channelId: channelIdSchema,
  reason: z.string().max(256).optional(),
});
export type ChannelClosedMessage = z.infer<typeof channelClosedSchema>;

/** CLI 与 Terminal 的 ICE/SDP 信令；Cloud 只校验通道归属并逐条转发。 */
export const p2pOfferSchema = z.object({ type: z.literal('p2p.offer'), channelId: channelIdSchema, sdp: z.string().min(1).max(65536) });
export const p2pAnswerSchema = z.object({ type: z.literal('p2p.answer'), channelId: channelIdSchema, sdp: z.string().min(1).max(65536) });
export const p2pCandidateSchema = z.object({ type: z.literal('p2p.candidate'), channelId: channelIdSchema, candidate: z.string().min(1).max(4096), mid: z.string().max(64) });
export const p2pCloseSchema = z.object({ type: z.literal('p2p.close'), channelId: channelIdSchema, reason: z.string().max(256).optional() });
export const p2pErrorSchema = z.object({ type: z.literal('p2p.error'), channelId: channelIdSchema, error: z.string().min(1).max(512) });
export type P2PSignalMessage = z.infer<typeof p2pOfferSchema> | z.infer<typeof p2pAnswerSchema> | z.infer<typeof p2pCandidateSchema> | z.infer<typeof p2pCloseSchema> | z.infer<typeof p2pErrorSchema>;

export const errorSchema = z.object({
  type: z.literal('error'),
  code: z.string().min(1).max(64),
  message: z.string().max(512),
});
export type ErrorMessage = z.infer<typeof errorSchema>;

export type CloudControlMessage =
  | z.infer<typeof accessChallengeSchema>
  | z.infer<typeof accessProofMessageSchema>
  | z.infer<typeof accessVerifySchema>
  | z.infer<typeof accessVerifiedSchema>
  | z.infer<typeof accessRevokedSchema>
  | z.infer<typeof guestChallengeSchema>
  | z.infer<typeof guestProofSchema>
  | z.infer<typeof guestVerifySchema>
  | z.infer<typeof guestVerifiedSchema>
  | z.infer<typeof deviceClaimedSchema>
  | z.infer<typeof relayUsageMessageSchema>
  | HelloMessage
  | HelloAckMessage
  | RegisterMessage
  | RegisterAckMessage
  | z.infer<typeof enrollRequestSchema>
  | z.infer<typeof enrollResultSchema>
  | HeartbeatMessage
  | ChannelOpenFromClientMessage
  | ChannelOpenForAgentMessage
  | ChannelOpenAckMessage
  | ChannelOpenedMessage
  | z.infer<typeof channelReadySchema>
  | z.infer<typeof channelUsageSchema>
  | ChannelCloseMessage
  | ChannelClosedMessage
  | P2PSignalMessage
  | ErrorMessage;

export const cloudMessageSchema: z.ZodType<CloudControlMessage> = z.union([
  accessChallengeSchema, accessProofMessageSchema, accessVerifySchema, accessVerifiedSchema, accessRevokedSchema,
  guestChallengeSchema, guestProofSchema, guestVerifySchema, guestVerifiedSchema, deviceClaimedSchema, relayUsageMessageSchema,
  helloSchema,
  helloAckSchema,
  registerSchema,
  registerAckSchema,
  enrollRequestSchema,
  enrollResultSchema,
  heartbeatSchema,
  channelOpenFromClientSchema,
  channelOpenForAgentSchema,
  channelOpenAckSchema,
  channelOpenedSchema,
  channelReadySchema,
  channelUsageSchema,
  channelCloseSchema,
  channelClosedSchema,
  p2pOfferSchema,
  p2pAnswerSchema,
  p2pCandidateSchema,
  p2pCloseSchema,
  p2pErrorSchema,
  errorSchema,
]);

/** 解析 JSON 文本帧；非法消息返回 undefined（丢弃，不中断连接）。 */
export function parseCloudMessage(text: string): CloudControlMessage | undefined {
  try {
    const value: unknown = JSON.parse(text);
    const parsed = cloudMessageSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
