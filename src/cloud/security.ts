import { randomBytes, createHash, scryptSync, timingSafeEqual } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import type { AdminSecret, CloudStore } from './store.js';

export type EnrollmentMode = 'manual' | 'approval' | 'auto';

export interface DeviceBan {
  deviceId: string;
  reason: string;
  expiresAt: string | null;
  createdAt: string;
}

interface SecurityState {
  enrollmentMode: EnrollmentMode;
  credentials: Record<string, string>;
  bans: Record<string, DeviceBan>;
  admin: AdminSecret;
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function passwordHash(password: string, salt: string): string {
  return scryptSync(password, Buffer.from(salt, 'hex'), 64).toString('hex');
}

function equalHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * 封禁、凭据和管理密码：内存为准（热路径同步读），
 * 每次修改同步写 cloud.db 单行；审计事件写 audit_events 表。
 */
export class CloudSecurityStore {
  private state!: SecurityState;

  constructor(private readonly store: CloudStore, readonly initialPasswordPath: string) {}

  async load(): Promise<void> {
    const credentials = this.store.listCredentialHashes();
    const bans: Record<string, DeviceBan> = {};
    for (const ban of this.store.listBans()) bans[ban.deviceId] = ban;
    const mode = this.store.getValue('enrollmentMode');
    const adminRaw = this.store.getValue('admin');
    if (!adminRaw) {
      const salt = randomBytes(16).toString('hex');
      const password = randomBytes(24).toString('base64url');
      await writeFile(this.initialPasswordPath, password + '\n', { mode: 0o600, flag: 'wx' });
      this.state = { enrollmentMode: 'approval', credentials, bans, admin: { salt, hash: passwordHash(password, salt), mustChangePassword: true } };
      this.store.setValue('enrollmentMode', this.state.enrollmentMode);
      this.store.setValue('admin', JSON.stringify(this.state.admin));
      return;
    }
    const admin = JSON.parse(adminRaw) as AdminSecret;
    if (!admin.salt || !admin.hash || (mode !== undefined && !['manual', 'approval', 'auto'].includes(mode))) throw new Error('Cloud 安全状态无效。');
    this.state = { enrollmentMode: (mode ?? 'approval') as EnrollmentMode, credentials, bans, admin };
  }

  get enrollmentMode(): EnrollmentMode { return this.state.enrollmentMode; }
  get mustChangePassword(): boolean { return this.state.admin.mustChangePassword; }
  hasCredential(deviceId: string): boolean { return Boolean(this.state.credentials[deviceId]); }
  credentialMatches(deviceId: string, credentialHash: string): boolean {
    const expected = this.state.credentials[deviceId];
    return Boolean(expected && equalHex(expected, credentialHash));
  }
  verifyDevice(deviceId: string, token: string): boolean {
    return this.credentialMatches(deviceId, tokenHash(token));
  }
  verifyAdmin(username: string, password: string): boolean {
    return username === 'admin' && equalHex(passwordHash(password, this.state.admin.salt), this.state.admin.hash);
  }
  activeBan(deviceId: string): DeviceBan | undefined {
    const ban = this.state.bans[deviceId];
    return ban && (!ban.expiresAt || Date.parse(ban.expiresAt) > Date.now()) ? ban : undefined;
  }
  bans(): DeviceBan[] { return Object.values(this.state.bans); }

  async issueCredential(deviceId: string): Promise<string> {
    const token = randomBytes(32).toString('hex');
    await this.bindCredentialHash(deviceId, tokenHash(token), true);
    return token;
  }

  async bindCredentialHash(deviceId: string, hash: string, rotate = false): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('凭据摘要无效。');
    if (this.state.credentials[deviceId] && !rotate) throw new Error('设备已有注册凭据。');
    this.store.setCredentialHash(deviceId, hash);
    this.state.credentials[deviceId] = hash;
  }

  claimDevice(deviceId: string, userId: string, hash: string): void {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('INVALID_CREDENTIAL');
    this.store.claimDevice(deviceId, userId, hash);
    this.state.credentials[deviceId] = hash;
  }
  enrollGuest(deviceId: string, hash: string): void {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('INVALID_CREDENTIAL');
    this.store.enrollGuest(deviceId, hash);
    this.state.credentials[deviceId] = hash;
  }
  releaseDevice(deviceId: string, userId: string): boolean {
    if (!this.store.releaseDevice(deviceId, userId)) return false;
    delete this.state.credentials[deviceId];
    return true;
  }

  async setEnrollmentMode(mode: EnrollmentMode): Promise<void> {
    this.store.setValue('enrollmentMode', mode);
    this.state.enrollmentMode = mode;
  }

  async ban(deviceId: string, reason: string, expiresAt: string | null): Promise<DeviceBan> {
    const ban: DeviceBan = { deviceId, reason, expiresAt, createdAt: new Date().toISOString() };
    this.store.setBan(ban);
    this.state.bans[deviceId] = ban;
    return ban;
  }

  async unban(deviceId: string): Promise<void> {
    this.store.deleteBan(deviceId);
    delete this.state.bans[deviceId];
  }

  async changeAdminPassword(password: string): Promise<void> {
    const salt = randomBytes(16).toString('hex');
    const admin: AdminSecret = { salt, hash: passwordHash(password, salt), mustChangePassword: false };
    this.store.setValue('admin', JSON.stringify(admin));
    const initial = this.state.admin.mustChangePassword;
    this.state.admin = admin;
    if (initial) {
      await rm(this.initialPasswordPath, { force: true }).catch(() => {
        console.warn('密码已修改，请手动清理配置目录中的 initial-admin-password。');
      });
    }
  }

  audit(action: string, fields: Record<string, unknown>): void {
    this.store.insertAudit(new Date().toISOString(), action, fields);
  }
}
