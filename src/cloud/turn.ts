import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { statSync } from 'node:fs';
import type { IceServerConfig } from '../common/ice.js';
import type { CloudTurnConfig } from './config.js';

/** 使用 coturn 标准长期鉴权库；仅管理本 Cloud 控制通道的临时用户。 */
export class CloudTurnCredentials {
  private readonly db: DatabaseSync;
  private readonly prefix: string;
  private readonly users = new Map<number, string>();
  private readonly revoked = new Set<number>();
  private readonly retry: NodeJS.Timeout;

  constructor(private readonly config: CloudTurnConfig, configDir: string) {
    this.prefix = `cloud-${createHash('sha256').update(resolve(configDir)).digest('hex').slice(0, 16)}-`;
    // 不创建空鉴权库，也不改变 coturn 的 journal、权限或其他用户。
    if (!statSync(config.userdb).isFile()) throw new Error('TURN credential database is not a file');
    this.db = new DatabaseSync(config.userdb, { open: false });
    try {
      this.db.open();
      this.db.exec('PRAGMA busy_timeout=100');
      this.db.prepare('SELECT name FROM turnusers_lt WHERE realm=? LIMIT 1').get(config.realm);
      this.db.prepare('DELETE FROM turnusers_lt WHERE realm=? AND name GLOB ?').run(config.realm, this.prefix + '*');
    } catch (error) { try { this.db.close(); } catch { /* 保留原始错误。 */ } throw error; }
    this.retry = setInterval(() => { for (const channelId of this.revoked) this.release(channelId); }, 5000);
    this.retry.unref();
  }

  issue(channelId: number): IceServerConfig {
    if (this.users.has(channelId)) throw new Error('TURN channel already has a credential');
    const username = this.prefix + randomBytes(16).toString('hex');
    const credential = randomBytes(32).toString('hex');
    const key = createHash('md5').update(`${username}:${this.config.realm}:${credential}`).digest('hex');
    this.db.prepare('INSERT INTO turnusers_lt(realm,name,hmackey) VALUES(?,?,?)').run(this.config.realm, username, key);
    this.users.set(channelId, username);
    return { urls: [this.config.url], username, credential };
  }

  release(channelId: number): void {
    const username = this.users.get(channelId);
    if (!username) return;
    try {
      this.db.prepare('DELETE FROM turnusers_lt WHERE realm=? AND name=?').run(this.config.realm, username);
      this.users.delete(channelId); this.revoked.delete(channelId);
    } catch {
      this.revoked.add(channelId);
      console.error('TURN credential revocation will be retried');
    }
  }

  close(): void {
    try { for (const channelId of this.users.keys()) this.release(channelId); }
    finally { clearInterval(this.retry); this.db.close(); }
  }
}
