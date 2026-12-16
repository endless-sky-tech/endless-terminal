import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CloudStore } from '../../src/cloud/store.js';
import { credentialHash, memberDeviceToken, MemberGrants } from '../../src/common/cloud/member-access.js';

describe('账号客户端授权', () => {
  let dir: string, store: CloudStore;
  beforeEach(async () => { dir = await mkdtemp(join(process.cwd(), 'test/.tmp-member-access-')); store = new CloudStore(join(dir, 'cloud.db'), dir); store.open(); });
  afterEach(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  it('摘要持久化，账号隔离，重启后撤销仍有效且不影响其他客户端', async () => {
    const a = store.issueAccountClient('alice', 'Laptop'), b = store.issueAccountClient('alice', 'Office');
    expect(store.verifyAccountClient('bob', a)).toBe(false); expect(store.verifyAccountClient('alice', { ...a, key: b.key })).toBe(false);
    expect(store.revokeAccountClient('bob', a.id)).toBe(false); expect(store.verifyAccountClient('alice', a)).toBe(true);
    expect(store.revokeAccountClient('alice', a.id)).toBe(true);
    store.close(); store = new CloudStore(join(dir, 'cloud.db'), dir); store.open();
    expect(store.verifyAccountClient('alice', a)).toBe(false); expect(store.verifyAccountClient('alice', b)).toBe(true);
    expect(JSON.stringify(store.accountClients('alice'))).not.toContain(a.key);
    expect((await readFile(join(dir, 'cloud.db'))).includes(Buffer.from(a.key))).toBe(false);
    expect((await readFile(join(dir, 'cloud.db'))).includes(Buffer.from(b.key))).toBe(false);
  });
  it('授权绑定设备与客户端身份，仅通道有效期内接受，单通道关闭不破坏其他通道', () => {
    const client = store.issueAccountClient('alice', 'Laptop'), onRevoke = vi.fn(), grants = new MemberGrants(onRevoke);
    const token = memberDeviceToken(client, 'dev-0000000000000001');
    const grant = { clientId: client.id, tokenHash: credentialHash(token) };
    expect(grants.accepts(token, client.id)).toBe(false); grants.add(1, grant); grants.add(2, grant);
    expect(grants.accepts(token, client.id)).toBe(true);
    expect(grants.accepts(token, '0'.repeat(32))).toBe(false); expect(grants.accepts(client.key, client.id)).toBe(false);
    expect(grants.accepts(memberDeviceToken(client, 'dev-0000000000000002'), client.id)).toBe(false);
    grants.remove(1); expect(grants.accepts(token, client.id)).toBe(true); expect(onRevoke).not.toHaveBeenCalled();
    grants.remove(2, true); expect(grants.accepts(token, client.id)).toBe(false); expect(onRevoke).toHaveBeenCalledWith(grant);
    grants.add(3, grant); grants.clear(); expect(grants.accepts(token, client.id)).toBe(false);
  });
});
