import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateCheckResult } from 'electron-updater';
import { TerminalUpdater } from '../../src/terminal/services/terminal-updater.js';
import { ATOMGIT_RELEASE_BASE, GITHUB_RELEASE_BASE, VERIFIED_RELEASE_MARKER } from '../../src/common/release-channel.js';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';

const signal = () => new AbortController().signal;
function fixture() {
  const cancel = vi.fn();
  const metadata = { version: '0.2.4', files: [{ url: 'Endless.Terminal-Setup-0.2.4-x64.exe', size: 42, sha512: Buffer.alloc(64).toString('base64') }], releaseDate: '2026-10-26' };
  const result = { isUpdateAvailable: true, updateInfo: metadata, versionInfo: metadata, cancellationToken: { cancel } } as unknown as UpdateCheckResult;
  const engine = { setFeedURL: vi.fn(), checkForUpdates: vi.fn(async () => result), downloadUpdate: vi.fn(async () => ['verified-installer.exe']) };
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify([{ tag_name: 'v0.2.4', prerelease: true,
    body: VERIFIED_RELEASE_MARKER, draft: false, assets: [{ name: 'latest.yml' }] }])));
  const confirm = vi.fn(async () => true), install = vi.fn();
  const updater = new TerminalUpdater({ version: '0.2.3', arch: 'x64', updater: engine, fetchImpl, confirmInstall: confirm, scheduleInstall: install });
  return { updater, engine, fetchImpl, confirm, install, result, metadata, cancel };
}

describe('官方安装版更新编排', () => {
  it('只检查时不下载；使用 AtomGit 上按产品选择的官方清单', async () => {
    const f = fixture();
    expect(await f.updater.check(signal())).toEqual({ currentVersion: '0.2.3', latestVersion: '0.2.4', updateAvailable: true, downloaded: false });
    expect(f.engine.setFeedURL).toHaveBeenCalledWith(expect.objectContaining({ provider: 'generic', url: ATOMGIT_RELEASE_BASE + '/download/v0.2.4/' }));
    expect(f.engine.downloadUpdate).not.toHaveBeenCalled();
  });
  it('官方更新器报告当前版本时不下载', async () => {
    const f = fixture(); f.result.isUpdateAvailable = false;
    expect(await f.updater.download(signal())).toMatchObject({ status: 'current' });
    expect(f.engine.downloadUpdate).not.toHaveBeenCalled();
  });
  it('下载后保留待安装状态，推迟安装后可重试，重复安装被拒绝', async () => {
    const f = fixture();
    await expect(f.updater.install(signal())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await f.updater.download(signal());
    expect(await f.updater.check(signal())).toMatchObject({ downloaded: true });
    expect(f.engine.checkForUpdates).toHaveBeenCalledTimes(1);
    f.confirm.mockResolvedValueOnce(false);
    expect(await f.updater.install(signal())).toMatchObject({ status: 'cancelled' });
    expect(f.install).not.toHaveBeenCalled();
    expect(await f.updater.install(signal())).toMatchObject({ status: 'installing' });
    await expect(f.updater.install(signal())).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    expect(f.install).toHaveBeenCalledTimes(1);
  });
  it('查询网络失败回退 GitHub，下载失败锁定同版且复核摘要', async () => {
    const f = fixture();
    f.fetchImpl.mockRejectedValueOnce(new TypeError('offline'));
    await f.updater.check(signal());
    expect(f.engine.setFeedURL).toHaveBeenLastCalledWith(expect.objectContaining({ url: GITHUB_RELEASE_BASE + '/download/v0.2.4/' }));
    f.engine.downloadUpdate.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'ECONNRESET' }));
    await f.updater.download(signal());
    expect(f.engine.setFeedURL).toHaveBeenLastCalledWith(expect.objectContaining({ url: GITHUB_RELEASE_BASE + '/download/v0.2.4/' }));
    expect(f.engine.downloadUpdate).toHaveBeenCalledTimes(2);
  });
  it('镜像不能改变已选版本或摘要', async () => {
    const f = fixture();
    f.engine.downloadUpdate.mockImplementationOnce(async () => {
      f.metadata.files[0].sha512 = Buffer.alloc(64, 1).toString('base64');
      throw Object.assign(new Error('offline'), { code: 'ECONNRESET' });
    });
    await expect(f.updater.download(signal())).rejects.toThrow('摘要不一致');
    expect(f.engine.downloadUpdate).toHaveBeenCalledTimes(1);
  });
  it.each(['ERR_CHECKSUM_MISMATCH', 'ERR_UPDATER_INVALID_SIGNATURE', 'ENOSPC', 'EACCES'])('完整性或本机错误不换源、不允许安装：%s', async code => {
    const f = fixture();
    f.engine.downloadUpdate.mockRejectedValue(Object.assign(new Error(code), { code }));
    await expect(f.updater.download(signal())).rejects.toThrow(code);
    expect(f.engine.downloadUpdate).toHaveBeenCalledTimes(1);
    await expect(f.updater.install(signal())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
  it.each(['https://other.invalid/setup.exe', 'Endless.Terminal-Setup-0.2.4-arm64.exe', '../setup.exe'])('拒绝不匹配地址：%s', async url => {
    const f = fixture(); f.metadata.files[0].url = url;
    await expect(f.updater.download(signal())).rejects.toMatchObject({ code: 'DEVICE_ERROR' });
    expect(f.engine.downloadUpdate).not.toHaveBeenCalled();
  });
  it('调用取消会传递给官方下载，不触发镜像或安装', async () => {
    const f = fixture(), controller = new AbortController();
    f.engine.downloadUpdate.mockImplementation(async () => { controller.abort(); throw new Error('cancelled'); });
    await expect(f.updater.download(controller.signal)).rejects.toThrow();
    expect(f.cancel).toHaveBeenCalledTimes(1);
    expect(f.engine.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(f.install).not.toHaveBeenCalled();
  });
});

describe('桌面更新 RPC 的能力和权限', () => {
  let harness: GatewayHarness;
  const updates = {
    check: vi.fn(async () => ({ currentVersion: '3.1.1', latestVersion: '3.2.0', updateAvailable: true, downloaded: false })),
    download: vi.fn(async () => ({ status: 'downloaded' as const, version: '3.2.0' })),
    install: vi.fn(async () => ({ status: 'installing' as const, version: '3.2.0' })),
  };
  beforeEach(async () => { vi.clearAllMocks(); harness = await createGatewayHarness(); });
  afterEach(async () => { await harness.close(); });

  it('只向注入更新服务的运行时公布桌面方法', async () => {
    expect(harness.gateway.methods()).not.toContain('system.update.check');
    await expect(harness.gateway.invoke('system.update.check')).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
    harness.gateway.updates = updates;
    expect(harness.gateway.methods()).toContain('system.update.download');
    await expect(harness.gateway.invoke('system.update.check', {}, { actor: 'local:test' })).resolves.toMatchObject({ updateAvailable: true, downloaded: false });
  });

  it('远程客户端不能检查或下载桌面更新', async () => {
    harness.gateway.updates = updates;
    for (const method of ['system.update.check', 'system.update.download', 'system.update.install']) {
      await expect(harness.gateway.invoke(method, {}, { actor: 'token:test', isLocal: false })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(updates.check).not.toHaveBeenCalled();
    expect(updates.download).not.toHaveBeenCalled();
    expect(updates.install).not.toHaveBeenCalled();
  });

  it('关闭网络阻止检查和下载；关闭宿主机权限阻止保存', async () => {
    harness.gateway.updates = updates;
    const permissions = (await harness.config.readPermissions());
    await harness.gateway.invoke('config.permissions.set', { permissions: { ...permissions, network: false } }, { actor: 'local:test' });
    for (const method of ['system.update.check', 'system.update.download']) {
      await expect(harness.gateway.invoke(method, {}, { actor: 'local:test' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await harness.gateway.invoke('config.permissions.set', { permissions: { ...permissions, host: false } }, { actor: 'local:test' });
    await expect(harness.gateway.invoke('system.update.download', {}, { actor: 'local:test' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(harness.gateway.invoke('system.update.install', {}, { actor: 'local:test' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(updates.download).not.toHaveBeenCalled();
    expect(updates.install).not.toHaveBeenCalled();
  });
});
