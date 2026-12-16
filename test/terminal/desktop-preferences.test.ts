import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DesktopPreferences } from '../../src/terminal/electron/preferences.js';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';

describe('桌面后台设置', () => {
  let h: GatewayHarness, startup: boolean, background: boolean;
  beforeEach(async () => { h = await createGatewayHarness(); startup = background = false; });
  afterEach(async () => { await h.close(); });
  const adapter = (supported = true) => ({ canStartAtLogin: supported, openAtLogin: () => startup,
    setOpenAtLogin: (value: boolean) => { startup = value; }, keepRunning: (value: boolean) => { background = value; } });
  it('语言通过 gateway 保存，跨重启恢复且修改后台开关不会覆盖语言', async () => {
    const path = join(h.dir, 'desktop-settings.json'), languages: Array<string | undefined> = [];
    const prefs = new DesktopPreferences(path, { ...adapter(), language: value => languages.push(value) });
    h.gateway.desktop = prefs; await prefs.load();
    const context = { actor: 'local:test' };
    await h.gateway.invoke('system.desktop.set', { keepRunning: false, openAtLogin: false, language: 'zh' }, context);
    await h.gateway.invoke('system.desktop.set', { keepRunning: true, openAtLogin: false }, context);
    const restarted = new DesktopPreferences(path, { ...adapter(), language: value => languages.push(value) });
    await restarted.load(); expect(restarted.get().language).toBe('zh'); expect(languages.at(-1)).toBe('zh');
    await expect(h.gateway.invoke('system.desktop.set', { keepRunning: false, openAtLogin: false, language: 'fr' }, context)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
  it('默认不开启，保存后跨重启保持后台运行，启动状态以操作系统为准', async () => {
    const path = join(h.dir, 'desktop-settings.json'), prefs = new DesktopPreferences(path, adapter());
    await prefs.load(); expect(prefs.get()).toEqual({ keepRunning: false, openAtLogin: false, canStartAtLogin: true });
    await prefs.set({ keepRunning: true, openAtLogin: true }); expect(background && startup).toBe(true);
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    background = false; const restarted = new DesktopPreferences(path, adapter()); await restarted.load(); expect(background).toBe(true);
    startup = false; expect(restarted.get().openAtLogin).toBe(false);
  });
  it('系统启动项失败时回滚托盘、磁盘配置，允许重试', async () => {
    const path = join(h.dir, 'desktop-settings.json'), integration = adapter();
    const prefs = new DesktopPreferences(path, integration); await prefs.load();
    await prefs.set({ keepRunning: false, openAtLogin: false }); const before = await readFile(path, 'utf8');
    const original = integration.setOpenAtLogin;
    integration.setOpenAtLogin = value => { if (value) throw new Error('OS startup failure'); original(value); };
    await expect(prefs.set({ keepRunning: true, openAtLogin: true })).rejects.toThrow('OS startup failure');
    expect(background || startup).toBe(false); expect(await readFile(path, 'utf8')).toBe(before);
    expect((await readdir(h.dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);
    integration.setOpenAtLogin = original; await prefs.set({ keepRunning: true, openAtLogin: true }); expect(background && startup).toBe(true);
  });
  it('只在桌面提供 RPC，远程不能修改本机生命周期，非正式应用不能注册启动项', async () => {
    const local = { actor: 'local:test' }, remote = { actor: 'token:test', isLocal: false };
    await expect(h.gateway.invoke('system.desktop.get', {}, local)).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
    const integration = adapter(false); const startupSpy = vi.spyOn(integration, 'setOpenAtLogin');
    h.gateway.desktop = new DesktopPreferences(join(h.dir, 'desktop-settings.json'), integration);
    for (const method of ['system.desktop.get', 'system.desktop.set']) await expect(h.gateway.invoke(method, method.endsWith('set') ? { keepRunning: true, openAtLogin: false } : {}, remote)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(h.gateway.invoke('system.desktop.set', { keepRunning: true, openAtLogin: true }, local)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(h.gateway.invoke('system.desktop.set', { keepRunning: true, openAtLogin: false }, local)).resolves.toMatchObject({ keepRunning: true, canStartAtLogin: false });
    expect(startupSpy).not.toHaveBeenCalled();
  });
});
