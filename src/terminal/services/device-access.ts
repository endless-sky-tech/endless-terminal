import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AccessError, accessCredentialSchema, accessIdSchema, accessKeySchema, accessModeSchema,
  INVITATION_TTL_MS, encodeInvitation, openInvitationProof, verifyAccessProof,
  type AccessChallenge, type AccessGrant, type AccessProof, type AccessRequest } from '../../common/device-access.js';
import { credentialHash } from '../../common/cloud/member-access.js';

const invitationSchema = z.object({ id: accessIdSchema, secret: accessKeySchema.optional(), mode: accessModeSchema,
  expiresAt: z.number().int(), state: z.enum(['pending', 'used', 'revoked']) }).strict();
const grantSchema = accessCredentialSchema.extend({ name: z.string().min(1).max(128), createdAt: z.number().int(),
  ended: z.enum(['ACCESS_REVOKED', 'ACCESS_EXPIRED']).optional() }).strict();
const savedSchema = z.object({ version: z.literal(1), invitations: z.array(invitationSchema), grants: z.array(grantSchema) }).strict();
type Saved = z.infer<typeof savedSchema>;
type Grant = z.infer<typeof grantSchema>;

/** 设备授权独立于账号和连接；先原子落盘再生效，临时授权到期也主动断开已有连接。 */
export class DeviceAccessService {
  private value: Saved = { version: 1, invitations: [], grants: [] };
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private readonly notified = new Set<string>();
  constructor(private readonly configDir: string, private readonly deviceId: string,
    private readonly onEnd: (grant: AccessGrant & { tokenHash: string }, code: string) => void) {}
  async load(): Promise<void> {
    try { this.value = savedSchema.parse(JSON.parse(await readFile(join(this.configDir, 'device-access.json'), 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  start(): void { this.timer = setInterval(() => { void this.expire().catch(() => {}); }, 1000); this.timer.unref(); }
  close(): void { if (this.timer) clearInterval(this.timer); }
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task); this.queue = result.catch(() => {}); return result;
  }
  private async save(value: Saved): Promise<void> {
    savedSchema.parse(value);
    await mkdir(this.configDir, { recursive: true, mode: 0o700 });
    const path = join(this.configDir, 'device-access.json'), temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    try { await writeFile(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' }); await rename(temporary, path); this.value = value; }
    finally { await rm(temporary, { force: true }); }
  }
  private grant(id: string, clientId: string): Grant {
    const grant = this.value.grants.find(value => value.id === id && value.clientId === clientId);
    if (!grant) throw new AccessError('ACCESS_NOT_FOUND');
    if (grant.ended) throw new AccessError(grant.ended);
    if (grant.expiresAt !== null && grant.expiresAt <= Date.now()) throw new AccessError('ACCESS_EXPIRED');
    return grant;
  }
  requireGrant(id: string, clientId: string): AccessGrant {
    const { key: _key, name: _name, createdAt: _at, ended: _ended, ...grant } = this.grant(id, clientId); return grant;
  }
  accepts(token: string, clientId: string | undefined): boolean {
    if (!clientId || !token) return false;
    const hash = Buffer.from(credentialHash(token), 'hex');
    return this.value.grants.some(value => {
      try { const grant = this.grant(value.id, clientId); return timingSafeEqual(hash, Buffer.from(credentialHash(grant.key), 'hex')); }
      catch { return false; }
    });
  }
  list() {
    return { clients: this.value.grants.map(({ key: _key, ended, ...value }) => ({ ...value,
      state: ended === 'ACCESS_REVOKED' ? 'revoked' as const : ended || value.expiresAt !== null && value.expiresAt <= Date.now() ? 'expired' as const : 'active' as const })),
    invitations: this.value.invitations.map(({ secret: _secret, ...value }) => ({ ...value,
      state: value.state === 'pending' && value.expiresAt <= Date.now() ? 'expired' as const : value.state })) };
  }
  create(mode: 'session' | 'persistent', cloudUrl: string) {
    return this.serial(async () => {
      const now = Date.now(), invitations = this.value.invitations.filter(value => value.expiresAt > now);
      const invitation = { id: randomBytes(16).toString('hex'), secret: randomBytes(32).toString('hex'), mode, expiresAt: now + INVITATION_TTL_MS };
      await this.save({ ...this.value, invitations: [...invitations, { ...invitation, state: 'pending' }] });
      return { invitation: encodeInvitation({ format: 'endlesst.invite/1', deviceId: this.deviceId, cloudUrl, ...invitation }), mode, expiresAt: invitation.expiresAt };
    });
  }
  verify(access: AccessRequest, challenge: AccessChallenge, proof: AccessProof): Promise<AccessGrant> {
    return this.serial(async () => {
      if (challenge.deviceId !== this.deviceId) throw new AccessError('ACCESS_DENIED');
      if (access.kind === 'grant') {
        const grant = this.grant(access.id, access.clientId);
        if (!verifyAccessProof(grant.key, access, challenge, proof)) throw new AccessError('ACCESS_DENIED');
        return this.requireGrant(access.id, access.clientId);
      }
      const invitation = this.value.invitations.find(value => value.id === access.id);
      if (!invitation) throw new AccessError('INVITE_INVALID');
      if (invitation.state === 'used') throw new AccessError('INVITE_USED');
      if (invitation.state === 'revoked') throw new AccessError('ACCESS_REVOKED');
      if (invitation.expiresAt <= Date.now()) throw new AccessError('INVITE_EXPIRED');
      if (!invitation.secret) throw new AccessError('INVITE_INVALID');
      const { key, name } = openInvitationProof(invitation.secret, access, challenge, proof), now = Date.now();
      const grant: Grant = { id: access.id, clientId: access.clientId, key, name, mode: invitation.mode, createdAt: now,
        expiresAt: null };
      const grants = this.value.grants.filter(value => !value.ended || value.createdAt > now - 24 * 60 * 60_000);
      await this.save({ version: 1, invitations: this.value.invitations.map(value => value.id === invitation.id
        ? { id: value.id, mode: value.mode, expiresAt: value.expiresAt, state: 'used' } : value), grants: [...grants, grant] });
      return this.requireGrant(access.id, access.clientId);
    });
  }
  revoke(id: string, code: 'ACCESS_REVOKED' | 'ACCESS_EXPIRED' = 'ACCESS_REVOKED') {
    return this.serial(async () => {
      const grant = this.value.grants.find(value => value.id === id);
      const invitation = this.value.invitations.find(value => value.id === id);
      if (!grant && !invitation) throw new AccessError('ACCESS_NOT_FOUND');
      await this.save({ ...this.value, grants: this.value.grants.map(value => value.id === id ? { ...value, ended: value.ended ?? code } : value),
        invitations: this.value.invitations.map(value => value.id === id ? { id: value.id, mode: value.mode, expiresAt: value.expiresAt, state: 'revoked' } : value) });
      if (grant && !grant.ended) this.notifyEnd(grant, code);
      return { revoked: true as const };
    });
  }
  private notifyEnd(grant: Grant, code: string): void {
    if (this.notified.has(grant.id)) return;
    this.notified.add(grant.id);
    this.onEnd({ id: grant.id, clientId: grant.clientId, mode: grant.mode, expiresAt: grant.expiresAt, tokenHash: credentialHash(grant.key) }, code);
  }
  private async expire(): Promise<void> {
    for (const grant of this.value.grants) if (!grant.ended && grant.expiresAt !== null && grant.expiresAt <= Date.now()) {
      // 到期拒绝由时间直接决定；即使磁盘不可写，也先切断连接，再尝试保存结束状态。
      this.notifyEnd(grant, 'ACCESS_EXPIRED');
      await this.revoke(grant.id, 'ACCESS_EXPIRED');
    }
  }
}
