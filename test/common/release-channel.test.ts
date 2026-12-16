import { describe, expect, it, vi } from 'vitest';
import { ATOMGIT_RELEASE_BASE, ATOMGIT_RELEASES, GITHUB_RELEASE_BASE, GITHUB_RELEASES, RELEASE_BASE,
  VERIFIED_RELEASE_MARKER, ReleaseUnavailableError, releaseArtifactUrls, releaseBases, releaseManifestUrl, tryReleaseSources } from '../../src/common/release-channel.js';

const ATOM = ATOMGIT_RELEASE_BASE;
const entry = (tag_name: string, extra = {}) => ({ tag_name, draft: false, prerelease: true,
  body: VERIFIED_RELEASE_MARKER, assets: [{ name: 'latest.json' }, { name: 'terminal.json' }], ...extra });
const json = (value: unknown) => new Response(JSON.stringify(value));

describe('双仓库更新渠道', () => {
  it('默认 AtomGit 优先，显式官方基址调整优先级，自有渠道独立', () => {
    expect(RELEASE_BASE).toBe(ATOM);
    expect(releaseBases()).toEqual([ATOM, GITHUB_RELEASE_BASE]);
    expect(releaseBases(GITHUB_RELEASE_BASE + '/')).toEqual([GITHUB_RELEASE_BASE, ATOM]);
    expect(releaseBases('https://example.test/releases/')).toEqual(['https://example.test/releases']);
  });

  it.each([ATOM, GITHUB_RELEASE_BASE])('选择最高已验收 0.x，处理平台 draft 差异：%s', async base => {
    const fetchImpl = vi.fn(async () => json([
      entry('v0.1.10'), entry('v0.1.9'), entry('v3.1.27'), entry('v0.2.0', { draft: true }),
      entry('v0.3.0', { body: '' }), entry('v0.4.0', { assets: [] }), entry('v0.5.0', { prerelease: false }),
      entry('v0.1.11', { draft: undefined }), entry('yocto-sdk-2026-10-23', { prerelease: false }),
    ]));
    expect(await releaseManifestUrl(base, '0.1.0', 'latest.json', fetchImpl)).toBe(`${base}/download/v${base === ATOM ? '0.1.11' : '0.1.10'}/latest.json`);
    const api = base === ATOM ? ATOMGIT_RELEASES : GITHUB_RELEASES;
    expect(fetchImpl).toHaveBeenCalledWith(api + '&page=1', expect.objectContaining({ redirect: 'follow' }));
  });

  it('检查后续分页，不能按第一页面顺序或 SDK 的 latest 判断版本', async () => {
    const first = [entry('v0.1.10'), ...Array.from({ length: 99 }, (_, n) => entry(`sdk-${n}`))];
    const fetchImpl = vi.fn(async (request: string | URL | Request) => json(String(request).endsWith('page=1') ? first : [entry('v0.2.2')]));
    expect(await releaseManifestUrl(RELEASE_BASE, '0.1.0', 'terminal.json', fetchImpl)).toBe(`${RELEASE_BASE}/download/v0.2.2/terminal.json`);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([ATOM, GITHUB_RELEASE_BASE])('正式版也按目标清单过滤 SDK、开发版与预发布：%s', async base => {
    const fetchImpl = vi.fn(async () => json([entry('yocto-sdk-2026-10-23', { prerelease: false }),
      entry('v1.0.2', { prerelease: false }), entry('v1.0.1', { prerelease: false }), entry('v3.1.27'),
      entry('v0.2.2', { prerelease: false }), entry('v2.0.0', { prerelease: false, assets: [{ name: 'latest.json' }] })]));
    expect(await releaseManifestUrl(base, '1.0.0', 'terminal.json', fetchImpl)).toBe(`${base}/download/v1.0.2/terminal.json`);
  });

  it('API 不可用或目标缺失时回退第二站，自有渠道不查询官方 API', async () => {
    const fetchImpl = vi.fn(async (request: string | URL | Request) => String(request).startsWith('https://api.atomgit.com/')
      ? new Response('', { status: 403 }) : json([entry('v0.2.2')]));
    expect(await tryReleaseSources(releaseBases(), base => releaseManifestUrl(base, '0.1.0', 'terminal.json', fetchImpl)))
      .toBe(`${GITHUB_RELEASE_BASE}/download/v0.2.2/terminal.json`);
    const customFetch = vi.fn();
    expect(await releaseManifestUrl('http://127.0.0.1:1234', '0.1.0', 'latest.json', customFetch)).toBe('http://127.0.0.1:1234/latest/download/latest.json');
    expect(customFetch).not.toHaveBeenCalled();
    await expect(releaseManifestUrl(RELEASE_BASE, '0.1.0', 'terminal.json', async () => json([]))).rejects.toThrow(/No verified/);
  });

  it('分页未完整读取时明确失败，不返回可能过期的版本', async () => {
    const fetchImpl = vi.fn(async () => json(Array.from({ length: 100 }, () => entry('v0.1.0'))));
    await expect(releaseManifestUrl(RELEASE_BASE, '0.1.0', 'latest.json', fetchImpl)).rejects.toThrow(/pagination limit/);
    expect(fetchImpl).toHaveBeenCalledTimes(20);
  });

  it('历史 GitHub URL 映射为同版 AtomGit 优先，并拒绝混入其它版本或站点', () => {
    const suffix = '/download/v0.2.2/cli.exe';
    expect(releaseArtifactUrls(RELEASE_BASE, '0.2.2', 'cli.exe', GITHUB_RELEASE_BASE + suffix))
      .toEqual([ATOM + suffix, GITHUB_RELEASE_BASE + suffix]);
    for (const url of ['https://example.test/cli.exe', GITHUB_RELEASE_BASE + '/download/v0.2.1/cli.exe']) {
      expect(() => releaseArtifactUrls(RELEASE_BASE, '0.2.2', 'cli.exe', url)).toThrow(/does not match/);
    }
  });

  it('校验错误与用户取消不能换源', async () => {
    const operation = vi.fn(async () => { throw new Error('SHA-256 mismatch'); });
    await expect(tryReleaseSources(releaseBases(), operation)).rejects.toThrow('SHA-256 mismatch');
    expect(operation).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const cancelled = vi.fn(async () => { controller.abort(); throw new ReleaseUnavailableError('offline'); });
    await expect(tryReleaseSources(releaseBases(), cancelled, controller.signal)).rejects.toThrow();
    expect(cancelled).toHaveBeenCalledTimes(1);
  });
});
