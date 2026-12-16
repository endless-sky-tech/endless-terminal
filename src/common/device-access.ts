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
export const accessInvitationSchema = z.object({ format: z.literal('endlesst.invite/1'), deviceId: deviceIdSchema,
  cloudUrl: z.string().url().max(4096), id: accessIdSchema, secret: accessKeySchema, mode: accessModeSchema,
  expiresAt: z.number().int().positive() }).strict();
export const accessEnvelopeSchema = z.object({ iv: z.string().regex(/^[0-9a-f]{24}$/),
  ciphertext: z.string().min(1).max(2048), tag: z.string().regex(/^[0-9a-f]{32}$/) }).strict();
export const accessProofSchema = z.union([accessKeySchema, accessEnvelopeSchema]);
export const accessClientInfoSchema = accessGrantSchema.extend({ name: z.string().max(128), createdAt: z.number().int(),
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
