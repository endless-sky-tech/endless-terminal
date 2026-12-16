import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DeviceAccessService } from '../../src/terminal/services/device-access.js';
import { INVITATION_TTL_MS, accessProof, decodeInvitation, invitationProof } from '../../src/common/device-access.js';

const deviceId = 'dev-0000000000000020', cloudUrl = 'ws://127.0.0.1:1234';
let dir: string, service: DeviceAccessService;
const ended = vi.fn();
const challenge = () => ({ deviceId, requestId: randomBytes(16).toString('hex'), nonce: randomBytes(32).toString('hex') });
beforeEach(async () => { dir = await mkdtemp(join(process.cwd(), 'test/.tmp-access-store-')); ended.mockClear(); service = new DeviceAccessService(dir, deviceId, ended); await service.load(); });
afterEach(async () => { service?.close(); vi.useRealTimers(); await rm(dir, { recursive: true, force: true }); });
async function invite(mode: 'session' | 'persistent' = 'session') {
  const invitation = decodeInvitation((await service.create(mode, cloudUrl)).invitation);
  const request = { kind: 'invite' as const, id: invitation.id, clientId: randomBytes(16).toString('hex') }, key = randomBytes(32).toString('hex'), c = challenge();
  return { invitation, request, key, c, proof: invitationProof(invitation.secret, request, c, key, 'Fixture Agent') };
}

it('邀请单次兑换且模式由设备决定，列表与落盘权限不泄漏邀请密钥', async () => {
  const item = await invite();
  const grant = await service.verify(item.request, item.c, item.proof);
  expect(grant).toMatchObject({ id: item.invitation.id, mode: 'session', clientId: item.request.clientId });
  expect(grant.expiresAt).toBeNull();
  expect(JSON.stringify(service.list())).not.toContain(item.key);
  expect(JSON.stringify(service.list())).not.toContain(item.invitation.secret);
  expect(await readFile(join(dir, 'device-access.json'), 'utf8')).not.toContain(item.invitation.secret);
  if (process.platform !== 'win32') expect((await stat(join(dir, 'device-access.json'))).mode & 0o777).toBe(0o600);
  await expect(service.verify(item.request, item.c, item.proof)).rejects.toMatchObject({ code: 'INVITE_USED' });
});

it('并发兑换只有一个成功，错误证明不会消费邀请', async () => {
  const item = await invite();
  await expect(service.verify(item.request, { ...item.c, nonce: '0'.repeat(64) }, item.proof)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  const result = await Promise.allSettled([service.verify(item.request, item.c, item.proof), service.verify(item.request, item.c, item.proof)]);
  expect(result.filter(value => value.status === 'fulfilled')).toHaveLength(1);
  expect(service.list().clients).toHaveLength(1);
});

it('重启后客户端凭据仍有效，证明绑定设备、客户端和挑战，撤销持久生效', async () => {
  const item = await invite('persistent'); await service.verify(item.request, item.c, item.proof);
  service.close(); service = new DeviceAccessService(dir, deviceId, ended); await service.load();
  const request = { ...item.request, kind: 'grant' as const }, c = challenge(), proof = accessProof(item.key, request, c);
  expect(await service.verify(request, c, proof)).toMatchObject({ mode: 'persistent', expiresAt: null });
  await expect(service.verify(request, challenge(), proof)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(service.accepts(item.key, request.clientId)).toBe(true);
  expect(service.accepts(item.key, 'f'.repeat(32))).toBe(false);
  await expect(service.verify(request, { ...c, deviceId: 'dev-0000000000000021' }, proof)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await service.revoke(request.id); await service.revoke(request.id);
  expect(ended).toHaveBeenCalledTimes(1); expect(service.accepts(item.key, request.clientId)).toBe(false);
  service.close(); service = new DeviceAccessService(dir, deviceId, ended); await service.load();
  await expect(service.verify(request, c, proof)).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
});

it('协助超过八小时和重启仍有效，手动结束才失效；过期邀请不能兑换', async () => {
  const item = await invite(); await service.verify(item.request, item.c, item.proof);
  const expired = await invite(), cancelled = await invite(); await service.revoke(cancelled.request.id);
  vi.useFakeTimers(); vi.setSystemTime(Date.now() + 9 * 60 * 60_000); service.start(); await vi.advanceTimersByTimeAsync(1000);
  expect(ended).not.toHaveBeenCalled();
  expect(service.accepts(item.key, item.request.clientId)).toBe(true);
  await expect(service.verify(expired.request, expired.c, expired.proof)).rejects.toMatchObject({ code: 'INVITE_EXPIRED' });
  await expect(service.verify(cancelled.request, cancelled.c, cancelled.proof)).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  service.close(); service = new DeviceAccessService(dir, deviceId, ended); await service.load();
  expect(service.list().clients[0].state).toBe('active');
  await service.revoke(item.request.id);
  expect(service.accepts(item.key, item.request.clientId)).toBe(false);
});

it('拒绝损坏的授权文件且不覆盖原文件', async () => {
  const path = join(dir, 'device-access.json'); await writeFile(path, '{broken');
  const other = new DeviceAccessService(dir, deviceId, ended);
  await expect(other.load()).rejects.toThrow(); expect(await readFile(path, 'utf8')).toBe('{broken');
});

it('邀请本身短期有效，不包含主设备密钥', async () => {
  const before = Date.now(), item = await invite('persistent');
  expect(item.invitation.expiresAt - before).toBeGreaterThanOrEqual(INVITATION_TTL_MS);
  expect(item.invitation.mode).toBe('persistent');
  expect(() => decodeInvitation('endlesst-invite:invalid')).toThrow('INVITE_INVALID');
});

it('保存失败不误报撤销成功，原有授权仍然有效', async () => {
  const item = await invite(); await service.verify(item.request, item.c, item.proof);
  const path = join(dir, 'device-access.json'); await rm(path); await mkdir(path);
  await expect(service.revoke(item.request.id)).rejects.toThrow();
  expect(ended).not.toHaveBeenCalled(); expect(service.accepts(item.key, item.request.clientId)).toBe(true);
});


// Windows 需要完成 101 次真实原子保存，预算覆盖其文件系统开销。
it('授权客户端不受旧的 100 个数量上限限制，重启后可继续使用', async () => {
  let last;
  for (let i = 0; i < 101; i++) { last = await invite(); await service.verify(last.request, last.c, last.proof); }
  service.close(); service = new DeviceAccessService(dir, deviceId, ended); await service.load();
  expect(service.list().clients).toHaveLength(101);
  expect(service.accepts(last!.key, last!.request.clientId)).toBe(true);
}, process.platform === 'win32' ? 30_000 : 5_000);
