import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';

/** 每次明确登录签发独立客户端凭据；设备只收到按设备派生凭据的摘要。 */
export const memberClientSchema = z.object({ id: z.string().regex(/^[0-9a-f]{32}$/), key: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export type MemberClient = z.infer<typeof memberClientSchema>;
export const memberGrantSchema = z.object({ clientId: z.string().regex(/^[0-9a-f]{32}$/), tokenHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export type MemberGrant = z.infer<typeof memberGrantSchema>;
export const credentialHash = (value: string): string => createHash('sha256').update(value).digest('hex');
export function memberDeviceToken(client: MemberClient, deviceId: string): string {
  return createHmac('sha256', client.key).update(`endlesst.member.device.v1\0${client.id}\0${deviceId}`).digest('hex');
}

/** 授权只在已通过 Cloud 账号归属检查的数据通道存续期间有效。 */
export class MemberGrants {
  private readonly channels = new Map<number, MemberGrant>();
  constructor(private readonly onRevoke?: (grant: MemberGrant) => void) {}
  add(channelId: number, grant: MemberGrant): void { this.channels.set(channelId, memberGrantSchema.parse(grant)); }
  remove(channelId: number, revoked = false): void {
    const grant = this.channels.get(channelId); this.channels.delete(channelId);
    if (grant && revoked) this.onRevoke?.(grant);
  }
  clear(): void { this.channels.clear(); }
  accepts(token: string, clientId: string | undefined): boolean {
    if (!clientId || !token) return false;
    const hash = credentialHash(token);
    return [...this.channels.values()].some(grant => grant.clientId === clientId && grant.tokenHash === hash);
  }
}
