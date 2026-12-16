import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { ChannelManager } from '../../src/cloud/channels.js';
import type { WebSocket } from 'ws';
import { CloudTurnCredentials } from '../../src/cloud/turn.js';

const dirs: string[] = [], providers: CloudTurnCredentials[] = [], databases: DatabaseSync[] = [];
afterEach(() => {
  for (const provider of providers.splice(0)) provider.close();
  for (const db of databases.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers(); vi.restoreAllMocks();
});
function fixture() {
  const directory = mkdtempSync('test/.tmp-credentials-'); dirs.push(directory);
  const userdb = join(directory, 'turndb'), db = new DatabaseSync(userdb); databases.push(db);
  db.exec('CREATE TABLE turnusers_lt(realm TEXT,name TEXT,hmackey TEXT,PRIMARY KEY(realm,name))');
  db.prepare('INSERT INTO turnusers_lt VALUES(?,?,?)').run('fixture', 'device-existing', 'existing-key');
  const config = { url: 'turn:127.0.0.1:3478?transport=udp', realm: 'fixture', userdb };
  const provider = new CloudTurnCredentials(config, directory); providers.push(provider);
  return { directory, db, config, provider };
}
describe('Cloud 按通道签发 coturn 凭据', () => {
  it('只保存协议派生密钥，通道关闭撤销凭据且保留其他用户', () => {
    const { db, provider } = fixture();
    const first = provider.issue(1), second = provider.issue(2);
    expect(first.username).not.toBe(second.username);
    expect(first.credential).not.toBe(second.credential);
    const row = db.prepare('SELECT hmackey FROM turnusers_lt WHERE name=?').get(first.username!) as { hmackey: string };
    expect(row.hmackey).toBe(createHash('md5').update(`${first.username}:fixture:${first.credential}`).digest('hex'));
    expect(row.hmackey).not.toBe(first.credential);
    provider.release(1); provider.release(1);
    expect(db.prepare('SELECT name FROM turnusers_lt WHERE name=?').get(first.username!)).toBeUndefined();
    expect(db.prepare('SELECT name FROM turnusers_lt WHERE name=?').get(second.username!)).toBeDefined();
    provider.close(); providers.pop();
    expect(db.prepare('SELECT name FROM turnusers_lt').all()).toEqual([{ name: 'device-existing' }]);
  });
  it('重启只回收本 Cloud 遗留的凭据，不影响另一 Cloud 或设备', () => {
    const { directory, db, config, provider } = fixture();
    const stale = provider.issue(1);
    const other = new CloudTurnCredentials(config, directory + '-other'); providers.push(other);
    const activeOther = other.issue(2);
    const restarted = new CloudTurnCredentials(config, directory); providers.push(restarted);
    expect(db.prepare('SELECT name FROM turnusers_lt WHERE name=?').get(stale.username!)).toBeUndefined();
    expect(db.prepare('SELECT name FROM turnusers_lt WHERE name=?').get(activeOther.username!)).toBeDefined();
    expect(db.prepare('SELECT name FROM turnusers_lt WHERE name=?').get('device-existing')).toBeDefined();
  });
  it('鉴权库缺失时不创建文件，失败不影响其他配置', () => {
    const { directory, config } = fixture();
    expect(() => new CloudTurnCredentials({ ...config, userdb: join(directory, 'missing') }, directory)).toThrow();
  });
  it('撤销遇到写锁时保留待回收记录，锁释放后重试成功', () => {
    vi.useFakeTimers(); vi.spyOn(console, 'error').mockImplementation(() => {});
    const { provider, config, db } = fixture(), credential = provider.issue(8);
    const lock = new DatabaseSync(config.userdb); databases.push(lock); lock.exec('BEGIN IMMEDIATE');
    provider.release(8);
    expect(db.prepare('SELECT name FROM turnusers_lt WHERE name=?').get(credential.username!)).toBeDefined();
    lock.exec('COMMIT'); vi.advanceTimersByTime(5000);
    expect(db.prepare('SELECT name FROM turnusers_lt WHERE name=?').get(credential.username!)).toBeUndefined();
    expect(db.prepare('SELECT name FROM turnusers_lt WHERE name=?').get('device-existing')).toBeDefined();
  });
});


it('TURN 流量只接受所属 Terminal 上报，重复累计值不重复计量，直连不入账', async () => {
  const socket = () => ({ OPEN: 1, readyState: 1, send: vi.fn() }) as unknown as WebSocket;
  const agent = socket(), cli = socket(), attacker = socket(), onRelay = vi.fn();
  const channels = new ChannelManager({ relay: { bytesPerSecond: null, monthlyBytes: null }, onRelay,
    onReady() {}, onClosed() {}, onP2PFailure() {} });
  try {
    for (const [index, transport] of (['turn', 'p2p', 'relay'] as const).entries()) {
      const channelId = index + 1, opened = channels.openChannel(agent, { channelId, transport }, cli);
      channels.resolveAck(channelId, agent, { ok: true }); await opened;
    }
    const report = { channelId: 1, uploadBytes: 100, downloadBytes: 200 };
    expect(channels.recordTurnUsage(cli, report)).toBe(false);
    expect(channels.recordTurnUsage(attacker, report)).toBe(false);
    expect(channels.recordTurnUsage(agent, { ...report, channelId: 2 })).toBe(false);
    expect(channels.recordTurnUsage(agent, { ...report, channelId: 3 })).toBe(false);
    expect(onRelay).not.toHaveBeenCalled();
    expect(channels.recordTurnUsage(agent, report)).toBe(true);
    expect(channels.recordTurnUsage(agent, report)).toBe(true);
    expect(onRelay.mock.calls.map(call => call.slice(2))).toEqual([[100, 'upload'], [200, 'download']]);
    expect(channels.recordTurnUsage(agent, { ...report, uploadBytes: 99 })).toBe(false);
    channels.recordTurnUsage(agent, { ...report, downloadBytes: 250 });
    expect(onRelay.mock.calls.at(-1)!.slice(2)).toEqual([50, 'download']);
  } finally { channels.close(); }
});
