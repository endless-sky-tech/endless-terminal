import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { deviceIdSchema } from './identity.js';

export const accessIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
export const accessKeySchema = z.string().regex(/^[0-9a-f]{64}$/);
export const accessModeSchema = z.enum(['session', 'persistent']);
export const INVITATION_TTL_MS = 10 * 60_000;
export const accessRequestSchema = z.object({ kind: z.enum(['invite', 'grant']), id: accessIdSchema, clientId: accessIdSchema }).strict();
export const accessCredentialSchema = z.object({ id: accessIdSchema, clientId: accessIdSchema, key: accessKeySchema,
  mode: accessModeSchema, expiresAt: z.number().int().positive().nullable() }).strict();
export const accessGrantSchema = accessCredentialSchema.omit({ key: true });
// 直连只接受明确指定的 IPv4 回环、局域网或 VPN 地址，不做 DNS 解析或公网回落。
export const directUrlSchema = z.string().refine(value => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== value || !z.ipv4().safeParse(url.hostname).success || url.port === '0') return false;
    const [a, b] = url.hostname.split('.').map(Number);
    return a === 127 || a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127;
  } catch { return false; }
});
export const directEndpointSchema = z.object({
  url: directUrlSchema, certificate: z.string().max(4096).base64(),
}).strict();
export type DirectEndpoint = z.infer<typeof directEndpointSchema>;

export const accessPolicySchema = z.object({
  targetId: z.uuid().optional(),
  actions: z.array(z.enum(['serial.read', 'serial.write', 'video.capture', 'power', 'host.exec', 'desktop', 'desktop.read', 'hid.control', 'video.stream'])).min(1).max(9),
  durationMs: z.number().int().min(1000).max(30 * 86400000),
}).strict().refine(({ targetId, actions }) => actions.every(action =>
  Boolean(targetId) === !['host.exec', 'desktop','desktop.read'].includes(action)), '设备操作需指定档案，主机权限须单独授予。');
export type AccessPolicy = z.infer<typeof accessPolicySchema>;
export const inviteParams = z.object({
  mode: accessModeSchema, direct: z.boolean().optional(), policy: accessPolicySchema.optional(),
}).strict().refine(value => !value.direct || value.policy, '直连邀请必须指定授权范围。');
export const accessInvitationSchema = z.object({ format: z.literal('endlesst.invite/1'), deviceId: deviceIdSchema,
  cloudUrl: z.string().url().max(4096), direct: directEndpointSchema.optional(), id: accessIdSchema, secret: accessKeySchema, mode: accessModeSchema,
  expiresAt: z.number().int().positive() }).strict();
export const accessEnvelopeSchema = z.object({ iv: z.string().regex(/^[0-9a-f]{24}$/),
  ciphertext: z.string().min(1).max(2048), tag: z.string().regex(/^[0-9a-f]{32}$/) }).strict();
export const accessProofSchema = z.union([accessKeySchema, accessEnvelopeSchema]);
export const directPairSchema = z.object({
  request: accessRequestSchema, proof: accessProofSchema,
  challenge: z.object({ deviceId: deviceIdSchema, requestId: accessIdSchema, nonce: accessKeySchema }).strict(),
}).strict();
export const accessClientInfoSchema = accessGrantSchema.extend({ policy: accessPolicySchema.optional(), name: z.string().max(128), createdAt: z.number().int(),
  state: z.enum(['active', 'expired', 'revoked']) }).strict();
export const accessListSchema = z.object({ clients: z.array(accessClientInfoSchema), invitations: z.array(z.object({
  id: accessIdSchema, mode: accessModeSchema, expiresAt: z.number().int(), state: z.enum(['pending', 'used', 'expired', 'revoked']),
}).strict()) }).strict();
export type AccessRequest = z.infer<typeof accessRequestSchema>;
export type AccessCredential = z.infer<typeof accessCredentialSchema>;
export type AccessGrant = z.infer<typeof accessGrantSchema>;
export type AccessInvitation = z.infer<typeof accessInvitationSchema>;
export type AccessProof = z.infer<typeof accessProofSchema>;
export interface AccessChallenge { deviceId: string; requestId: string; nonce: string }

export class AccessError extends Error {
  constructor(readonly code: string) { super(code); }
}

function challengeData(domain: string, access: AccessRequest, challenge: AccessChallenge): Buffer {
  return Buffer.from([domain, challenge.deviceId, access.id, access.clientId, challenge.requestId, challenge.nonce].join('\n'));
}

/** 邀请只用于一次密钥交付；新客户端密钥经 AES-GCM 加密，Cloud 只能转发密文。 */
export function invitationProof(secret: string, access: AccessRequest, challenge: AccessChallenge, key: string, name: string): AccessProof {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(secret, 'hex'), iv);
  cipher.setAAD(challengeData('endlesst.invite/1', access, challenge));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ key, name }), 'utf8'), cipher.final()]);
  return { iv: iv.toString('hex'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('hex') };
}

export function openInvitationProof(secret: string, access: AccessRequest, challenge: AccessChallenge, proof: AccessProof): { key: string; name: string } {
  try {
    const envelope = accessEnvelopeSchema.parse(proof);
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(secret, 'hex'), Buffer.from(envelope.iv, 'hex'));
    decipher.setAAD(challengeData('endlesst.invite/1', access, challenge));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'hex'));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
    return z.object({ key: accessKeySchema, name: z.string().min(1).max(128) }).strict().parse(JSON.parse(plaintext.toString('utf8')));
  } catch { throw new AccessError('ACCESS_DENIED'); }
}

export function accessProof(key: string, access: AccessRequest, challenge: AccessChallenge): string {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(challengeData('endlesst.access/1', access, challenge)).digest('hex');
}
export function verifyAccessProof(key: string, access: AccessRequest, challenge: AccessChallenge, proof: AccessProof): boolean {
  return typeof proof === 'string' && /^[0-9a-f]{64}$/.test(proof)
    && timingSafeEqual(Buffer.from(accessProof(key, access, challenge), 'hex'), Buffer.from(proof, 'hex'));
}

export function encodeInvitation(value: AccessInvitation): string {
  return 'endlesst-invite:' + Buffer.from(JSON.stringify(accessInvitationSchema.parse(value))).toString('base64url');
}
export function decodeInvitation(value: string): AccessInvitation {
  try {
    if (!value.startsWith('endlesst-invite:') || value.length > 8192) throw new Error();
    return accessInvitationSchema.parse(JSON.parse(Buffer.from(value.slice(16), 'base64url').toString('utf8')));
  } catch { throw new AccessError('INVITE_INVALID'); }
}
