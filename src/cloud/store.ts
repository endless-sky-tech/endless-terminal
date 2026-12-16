import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { credentialHash, type MemberClient } from '../common/cloud/member-access.js';
import type { DeviceBan } from './security.js';

/** kv 表中管理员口令的结构（与旧 security.json 一致）。 */
export interface AdminSecret { salt: string; hash: string; mustChangePassword: boolean }

/** 旧版 registry.json 的设备条目（迁移输入）。 */
interface LegacyDevice {
  deviceId?: unknown;
  name?: unknown;
  version?: unknown;
  firstSeen?: unknown;
  lastSeen?: unknown;
  lastHeartbeat?: unknown;
}

/**
 * Cloud 唯一持久化层：node:sqlite 单库（WAL）。
 * 在线状态不入库（进程内存为准）；心跳按 dirty 集合合批落库；
 * 注册、凭据、封禁等管理操作同步写库（写失败向上抛错，保留 PERSIST_FAILED 语义）。
 */
export class CloudStore {
  private db!: DatabaseSync;
  private readonly dirty = new Map<string, string>();
  private flushTimer?: NodeJS.Timeout;
  private stmt!: {
    deviceUpsert: StatementSync;
    deviceHeartbeat: StatementSync;
    deviceCount: StatementSync;
    deviceList: StatementSync;
    credGet: StatementSync;
    credSet: StatementSync;
    credList: StatementSync;
    banUpsert: StatementSync;
    banDelete: StatementSync;
    banList: StatementSync;
    kvGet: StatementSync;
    kvSet: StatementSync;
    auditInsert: StatementSync;
  };

  constructor(private readonly dbPath: string, private readonly legacyDir: string) {}

  open(): void {
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devices(
        device_id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL DEFAULT '',
        capabilities TEXT NOT NULL DEFAULT '[]', p2p INTEGER NOT NULL DEFAULT 0,
        first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, last_heartbeat TEXT);
      CREATE TABLE IF NOT EXISTS credentials(device_id TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bans(device_id TEXT PRIMARY KEY, reason TEXT NOT NULL,
        expires_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_events(id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL, action TEXT NOT NULL, fields TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS device_owners(device_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, claimed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS account_clients(client_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
        key_hash TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT);
      CREATE INDEX IF NOT EXISTS account_clients_user ON account_clients(user_id);
      CREATE INDEX IF NOT EXISTS device_owners_user ON device_owners(user_id);
      CREATE TABLE IF NOT EXISTS guest_devices(device_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS relay_usage(scope TEXT NOT NULL, subject TEXT NOT NULL,
        period TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope, subject, period));
      CREATE TABLE IF NOT EXISTS cloud_metrics(period TEXT NOT NULL, metric TEXT NOT NULL,
        value INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(period, metric));
    `);
    this.migrateLegacyJson();
    this.stmt = {
      deviceUpsert: this.db.prepare(`INSERT INTO devices(device_id, name, version, capabilities, p2p, first_seen, last_seen, last_heartbeat)
        VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET name=excluded.name, version=excluded.version,
          capabilities=excluded.capabilities, p2p=excluded.p2p, last_seen=excluded.last_seen`),
      deviceHeartbeat: this.db.prepare('UPDATE devices SET last_seen = ?, last_heartbeat = ? WHERE device_id = ?'),
      deviceCount: this.db.prepare('SELECT COUNT(*) AS n FROM devices'),
      deviceList: this.db.prepare('SELECT * FROM devices'),
      credGet: this.db.prepare('SELECT hash FROM credentials WHERE device_id = ?'),
      credSet: this.db.prepare(`INSERT INTO credentials(device_id, hash) VALUES(?,?)
        ON CONFLICT(device_id) DO UPDATE SET hash = excluded.hash`),
      credList: this.db.prepare('SELECT device_id, hash FROM credentials'),
      banUpsert: this.db.prepare(`INSERT INTO bans(device_id, reason, expires_at, created_at) VALUES(?,?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET reason = excluded.reason,
          expires_at = excluded.expires_at, created_at = excluded.created_at`),
      banDelete: this.db.prepare('DELETE FROM bans WHERE device_id = ?'),
      banList: this.db.prepare('SELECT device_id, reason, expires_at, created_at FROM bans'),
      kvGet: this.db.prepare('SELECT value FROM kv WHERE key = ?'),
      kvSet: this.db.prepare(`INSERT INTO kv(key, value) VALUES(?,?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
      auditInsert: this.db.prepare('INSERT INTO audit_events(at, action, fields) VALUES(?,?,?)'),
    };
  }

  /** 只在用户完成 CLI 登录授权后签发，原始凭据仅返回一次。 */
  issueAccountClient(userId: string, name: string): MemberClient {
    const client = { id: randomBytes(16).toString('hex'), key: randomBytes(32).toString('hex') };
    this.db.prepare('INSERT INTO account_clients(client_id,user_id,name,key_hash,created_at) VALUES(?,?,?,?,?)')
      .run(client.id, userId, name, credentialHash(client.key), new Date().toISOString());
    return client;
  }
  verifyAccountClient(userId: string, client: MemberClient): boolean {
    const row = this.db.prepare('SELECT key_hash FROM account_clients WHERE client_id = ? AND user_id = ? AND revoked_at IS NULL').get(client.id, userId);
    return row?.key_hash === credentialHash(client.key);
  }
  accountClients(userId: string): { id: string; name: string; createdAt: string; revokedAt: string | null }[] {
    return this.db.prepare('SELECT client_id AS id,name,created_at AS createdAt,revoked_at AS revokedAt FROM account_clients WHERE user_id = ? ORDER BY created_at DESC').all(userId) as { id: string; name: string; createdAt: string; revokedAt: string | null }[];
  }
  revokeAccountClient(userId: string, clientId: string): boolean {
    return this.db.prepare('UPDATE account_clients SET revoked_at = COALESCE(revoked_at,?) WHERE client_id = ? AND user_id = ?')
      .run(new Date().toISOString(), clientId, userId).changes > 0;
  }

  /** 旧 registry.json / security.json 一次性导入；成功后改名 *.imported，库非空时跳过。 */
  private migrateLegacyJson(): void {
    const registryPath = join(this.legacyDir, 'registry.json');
    const securityPath = join(this.legacyDir, 'security.json');
    if (!existsSync(registryPath) && !existsSync(securityPath)) return;
    const hasData = Number(this.db.prepare('SELECT COUNT(*) AS n FROM devices').get()!.n) > 0
      || Number(this.db.prepare('SELECT COUNT(*) AS n FROM credentials').get()!.n) > 0
      || Number(this.db.prepare('SELECT COUNT(*) AS n FROM bans').get()!.n) > 0
      || Number(this.db.prepare('SELECT COUNT(*) AS n FROM kv').get()!.n) > 0;
    if (hasData) return;
    let devices: LegacyDevice[] = [];
    let security: { enrollmentMode?: unknown; credentials?: Record<string, unknown>; bans?: Record<string, unknown>; admin?: unknown } = {};
    try {
      if (existsSync(registryPath)) {
        const parsed = JSON.parse(readFileSync(registryPath, 'utf8')) as { devices?: LegacyDevice[] };
        devices = Array.isArray(parsed.devices) ? parsed.devices : [];
      }
      if (existsSync(securityPath)) {
        security = JSON.parse(readFileSync(securityPath, 'utf8')) as typeof security;
      }
    } catch (error) {
      throw new Error(`旧版 JSON 迁移失败，无法解析：${error instanceof Error ? error.message : error}`);
    }
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const upsert = this.db.prepare(`INSERT INTO devices(device_id, name, version, capabilities, p2p, first_seen, last_seen, last_heartbeat)
        VALUES(?,?,?,'[]',0,?,?,?) ON CONFLICT(device_id) DO NOTHING`);
      for (const item of devices) {
        if (!item || typeof item.deviceId !== 'string') continue;
        upsert.run(
          item.deviceId,
          typeof item.name === 'string' ? item.name : item.deviceId,
          typeof item.version === 'string' ? item.version : '',
          typeof item.firstSeen === 'string' ? item.firstSeen : now,
          typeof item.lastSeen === 'string' ? item.lastSeen : now,
          typeof item.lastHeartbeat === 'string' ? item.lastHeartbeat : null,
        );
      }
      const credSet = this.db.prepare('INSERT INTO credentials(device_id, hash) VALUES(?,?) ON CONFLICT(device_id) DO NOTHING');
      for (const [deviceId, hash] of Object.entries(security.credentials ?? {})) {
        if (typeof hash === 'string') credSet.run(deviceId, hash);
      }
      const banUpsert = this.db.prepare('INSERT INTO bans(device_id, reason, expires_at, created_at) VALUES(?,?,?,?) ON CONFLICT(device_id) DO NOTHING');
      for (const [deviceId, ban] of Object.entries(security.bans ?? {})) {
        const record = ban as Partial<DeviceBan>;
        if (typeof record.reason !== 'string' || !record.reason) continue;
        banUpsert.run(deviceId, record.reason, record.expiresAt ?? null, record.createdAt ?? now);
      }
      const kvSet = this.db.prepare('INSERT INTO kv(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      if (security.enrollmentMode === 'manual' || security.enrollmentMode === 'approval' || security.enrollmentMode === 'auto') {
        kvSet.run('enrollmentMode', security.enrollmentMode);
      }
      const admin = security.admin as Partial<AdminSecret> | undefined;
      if (typeof admin?.salt === 'string' && typeof admin.hash === 'string') {
        kvSet.run('admin', JSON.stringify({ salt: admin.salt, hash: admin.hash, mustChangePassword: admin.mustChangePassword === false ? false : true }));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw new Error(`旧版 JSON 迁移失败，已回滚：${error instanceof Error ? error.message : error}`);
    }
    for (const path of [registryPath, securityPath]) {
      if (existsSync(path)) renameSync(path, `${path}.imported`);
    }
  }

  upsertDevice(device: { deviceId: string; name: string; version: string; capabilities: string[]; p2p: boolean; firstSeen: string; lastSeen: string; lastHeartbeat?: string }): void {
    this.stmt.deviceUpsert.run(device.deviceId, device.name, device.version, JSON.stringify(device.capabilities), device.p2p ? 1 : 0, device.firstSeen, device.lastSeen, device.lastHeartbeat ?? null);
    this.dirty.delete(device.deviceId);
  }

  markHeartbeat(deviceId: string, at: string): void {
    this.dirty.set(deviceId, at);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = undefined; this.flushDirty(); }, 1000);
  }

  /** 心跳合批落库；失败时保留 dirty 供下次重试并向上抛错。 */
  flushDirty(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    if (!this.dirty.size) return;
    const entries = [...this.dirty.entries()];
    this.dirty.clear();
    try {
      this.db.exec('BEGIN IMMEDIATE');
      for (const [deviceId, at] of entries) this.stmt.deviceHeartbeat.run(at, at, deviceId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      for (const [deviceId, at] of entries) if (!this.dirty.has(deviceId)) this.dirty.set(deviceId, at);
      throw error;
    }
  }

  countDevices(): number { return Number(this.stmt.deviceCount.get()!.n); }

  listDevices(): { deviceId: string; name: string; version: string; capabilities: string[]; p2p: boolean; firstSeen: string; lastSeen: string; lastHeartbeat?: string }[] {
    return this.stmt.deviceList.all().map(row => ({
      deviceId: String(row.device_id),
      name: String(row.name),
      version: String(row.version),
      capabilities: safeCapabilities(row.capabilities),
      p2p: Number(row.p2p) === 1,
      firstSeen: String(row.first_seen),
      lastSeen: String(row.last_seen),
      ...(row.last_heartbeat ? { lastHeartbeat: String(row.last_heartbeat) } : {}),
    }));
  }

  getCredentialHash(deviceId: string): string | undefined {
    const row = this.stmt.credGet.get(deviceId);
    return row ? String(row.hash) : undefined;
  }

  listCredentialHashes(): Record<string, string> {
    return Object.fromEntries(this.stmt.credList.all().map(row => [String(row.device_id), String(row.hash)]));
  }

  setCredentialHash(deviceId: string, hash: string): void { this.stmt.credSet.run(deviceId, hash); }

  isGuestDevice(deviceId: string): boolean { return Boolean(this.db.prepare('SELECT 1 FROM guest_devices WHERE device_id = ?').get(deviceId)); }

  enrollGuest(deviceId: string, hash: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.deviceOwner(deviceId) || this.getCredentialHash(deviceId)) throw new Error('DEVICE_ALREADY_CLAIMED');
      this.setCredentialHash(deviceId, hash);
      this.db.prepare('INSERT INTO guest_devices(device_id) VALUES(?)').run(deviceId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  relayBytes(scope: 'device' | 'user' | 'pending', subject: string, period: string): number {
    return Number(this.db.prepare('SELECT bytes FROM relay_usage WHERE scope=? AND subject=? AND period=?').get(scope, subject, period)?.bytes ?? 0);
  }

  recordCloudMetric(metric: string, amount: number, period: string): void {
    if (!Number.isSafeInteger(amount) || amount <= 0) return;
    this.db.prepare(`INSERT INTO cloud_metrics(period,metric,value) VALUES(?,?,?)
      ON CONFLICT(period,metric) DO UPDATE SET value=MIN(9007199254740991,value+excluded.value)`).run(period, metric, amount);
  }
  cloudMetrics(period: string): Record<string, number> {
    return Object.fromEntries(this.db.prepare('SELECT metric,value FROM cloud_metrics WHERE period=?').all(period).map(row => [String(row.metric), Number(row.value)]));
  }

  private addRelayBytes(scope: string, subject: string, period: string, bytes: number): void {
    this.db.prepare(`INSERT INTO relay_usage(scope,subject,period,bytes) VALUES(?,?,?,?)
      ON CONFLICT(scope,subject,period) DO UPDATE SET bytes=MIN(9007199254740991,bytes+excluded.bytes)`).run(scope, subject, period, bytes);
  }

  /** 只计中继双向 payload；设备账本保留，解绑或重新签发凭据不能重置额度。 */
  recordRelayBytes(deviceId: string, bytes: number, period: string): void {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.addRelayBytes('device', deviceId, period, bytes);
      const owner = this.deviceOwner(deviceId);
      this.addRelayBytes(owner ? 'user' : 'pending', owner ?? deviceId, period, bytes);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  listBans(): DeviceBan[] {
    return this.stmt.banList.all().map(row => ({
      deviceId: String(row.device_id),
      reason: String(row.reason),
      expiresAt: row.expires_at === null ? null : String(row.expires_at),
      createdAt: String(row.created_at),
    }));
  }

  setBan(ban: DeviceBan): void { this.stmt.banUpsert.run(ban.deviceId, ban.reason, ban.expiresAt, ban.createdAt); }
  deleteBan(deviceId: string): void { this.stmt.banDelete.run(deviceId); }

  getValue(key: string): string | undefined {
    const row = this.stmt.kvGet.get(key);
    return row ? String(row.value) : undefined;
  }

  setValue(key: string, value: string): void { this.stmt.kvSet.run(key, value); }

  insertAudit(at: string, action: string, fields: Record<string, unknown>): void {
    this.stmt.auditInsert.run(at, action, JSON.stringify(fields));
  }

  deviceOwner(deviceId: string): string | undefined {
    const row = this.db.prepare('SELECT user_id FROM device_owners WHERE device_id = ?').get(deviceId);
    return row ? String(row.user_id) : undefined;
  }
  ownedDevices(userId: string): string[] {
    return this.db.prepare('SELECT device_id FROM device_owners WHERE user_id = ? ORDER BY claimed_at').all(userId).map(row => String(row.device_id));
  }
  /** 归属、流量迁移与注册凭据在同一事务提交，避免并发配对覆盖已有归属。 */
  claimDevice(deviceId: string, userId: string, hash: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.deviceOwner(deviceId) || (this.getCredentialHash(deviceId)
        && (!this.isGuestDevice(deviceId) || this.getCredentialHash(deviceId) !== hash))) throw new Error('DEVICE_ALREADY_CLAIMED');
      this.db.prepare('INSERT INTO device_owners(device_id, user_id, claimed_at) VALUES(?,?,?)').run(deviceId, userId, new Date().toISOString());
      this.setCredentialHash(deviceId, hash);
      this.db.prepare('DELETE FROM guest_devices WHERE device_id=?').run(deviceId);
      const period = new Date().toISOString().slice(0, 7);
      const pending = this.relayBytes('pending', deviceId, period);
      if (pending) this.addRelayBytes('user', userId, period, pending);
      this.db.prepare('DELETE FROM relay_usage WHERE scope=? AND subject=? AND period=?').run('pending', deviceId, period);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  releaseDevice(deviceId: string, userId: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.deviceOwner(deviceId) !== userId) { this.db.exec('ROLLBACK'); return false; }
      this.db.prepare('DELETE FROM device_owners WHERE device_id = ?').run(deviceId);
      this.db.prepare('DELETE FROM credentials WHERE device_id = ?').run(deviceId);
      this.db.prepare('DELETE FROM guest_devices WHERE device_id = ?').run(deviceId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  close(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    try { this.flushDirty(); } catch { /* 关闭时尽力落盘 */ }
    this.db.close();
  }
}

function safeCapabilities(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? '[]')) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch { return []; }
}
