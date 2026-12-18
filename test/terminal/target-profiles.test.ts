import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppConfigStore } from '../../src/terminal/config/store.js';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';

describe('调试档案统一 RPC', () => {
  let h: GatewayHarness;
  beforeEach(async () => { h = await createGatewayHarness(); });
  afterEach(async () => { await h.close(); });
  const profile = (name = '开发板') => ({ id: randomUUID(), name, serial: { port: 'COM3', baudRate: 115200, serialNumber: 'fixture-board' },
    ssh: { host: '192.0.2.1', port: 22, username: 'root', hostKeySha256: '', authMode: 'password' as const }, telnet: { host: '192.0.2.2', port: 2323 }, commandIds: ['status'] });
  const call = (method: string, params = {}) => h.gateway.invoke(method, params, { actor: 'local:test' });
  it('重复读取时仍校验最新档案和数量上限', async () => {
    const file = join(h.dir, 'profiles.json');
    const store = new AppConfigStore(file);
    const targets = Array.from({ length: 100 }, (_, i) => profile(`设备 ${i}`));
    await writeFile(file, JSON.stringify({ targets }));
    expect((await store.read()).targets).toEqual(targets);
    await writeFile(file, JSON.stringify({ targets: [...targets, profile()] }));
    await expect(store.read()).rejects.toMatchObject({ issues: [{ code: 'too_big' }] });
    await writeFile(file, JSON.stringify({ targets: [{ ...targets[0], name: '' }] }));
    await expect(store.read()).rejects.toMatchObject({ issues: expect.arrayContaining([
      expect.objectContaining({ path: [0, 'name'] }),
    ]) });
    await writeFile(file, JSON.stringify({ targets: [] }));
    expect((await store.read()).targets).toEqual([]);
  });
  it('保存、更新、重启读取、删除，并保留权限与全局操作', async () => {
    const target = profile(); await h.config.writeCommands([{ id: 'status', name: '检查' }]);
    await expect(call('config.targets.save', { target })).resolves.toEqual({ target });
    const updated = { ...target, name: '客厅开发板', serial: { ...target.serial, baudRate: 57600 } };
    await call('config.targets.save', { target: updated });
    const restarted = new AppConfigStore(join(h.dir, 'svr-config.json'));
    expect((await restarted.read()).targets).toEqual([updated]);
    await expect(call('config.targets.delete', { id: target.id })).resolves.toEqual({ removed: true });
    await expect(call('config.targets.delete', { id: target.id })).resolves.toEqual({ removed: false });
    await expect(call('config.targets.list')).resolves.toEqual({ targets: [] });
    expect(await restarted.readCommands()).toEqual([{ id: 'status', name: '检查' }]);
    expect(Object.values(await restarted.readPermissions()).every(Boolean)).toBe(true);
  });
  it('拒绝密码、私钥内容、非法参数和额外字段，不写入配置', async () => {
    await call('config.targets.save', { target: profile('基准') });
    const before = await readFile(join(h.dir, 'svr-config.json'), 'utf8');
    const target = profile();
    for (const invalid of [
      { ...target, ssh: { ...target.ssh, password: 'do-not-store' } },
      { ...target, ssh: { ...target.ssh, privateKey: 'do-not-store' } },
      { ...target, telnet: { host: '192.0.2.2', port: 23, password: 'do-not-store' } },
      { ...target, telnet: { host: 'bad host', port: 23 } },
      { ...target, auth: { accessToken: 'do-not-store' } },
      { ...target, serial: { port: 'COM3', baudRate: 0 } },
      { ...target, name: '  ' }, { ...target, id: 'invalid' },
    ]) await expect(call('config.targets.save', { target: invalid })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await readFile(join(h.dir, 'svr-config.json'), 'utf8')).toBe(before);
  });
  it('并发保存不丢数据，同名拒绝且额度满后仍可更新和删除', async () => {
    const targets = Array.from({ length: 100 }, (_, i) => profile(`设备 ${i}`));
    await Promise.all(targets.map(target => h.config.saveTarget(target)));
    await expect(call('config.targets.save', { target: profile('新增') })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await call('config.targets.save', { target: { ...targets[0], name: '更新' } });
    await call('config.targets.delete', { id: targets[1].id });
    await expect(call('config.targets.save', { target: profile('更新') })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await call('config.targets.save', { target: profile('新增') });
    expect((await h.config.read()).targets).toHaveLength(100);
  });
});
