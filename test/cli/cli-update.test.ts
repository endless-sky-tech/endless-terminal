import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { cliUpdateNotice } from '../../src/cli/update-notice.js';
import { DEFAULT_RELEASE_BASE, compareVersions, updateCommand, type UpdateDeps } from '../../src/cli/update.js';
import { ATOMGIT_RELEASE_BASE, GITHUB_RELEASE_BASE, VERIFIED_RELEASE_MARKER } from '../../src/common/release-channel.js';

const ATOM = ATOMGIT_RELEASE_BASE;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { vi.unstubAllGlobals(); for (const close of closers.splice(0)) await close(); });
async function channel(options: { version?: string; digest?: string; url?: string; size?: number; status?: number; manifest?: unknown; platform?: string } = {}) {
  const body = Buffer.from('executable fixture'), requests: string[] = [];
  const version = options.version ?? '3.1.21';
  const artifact = { platform: options.platform ?? process.platform, arch: 'x64', kind: 'executable',
    file: 'endlesst-cli-fixture', url: '', sha256: options.digest ?? sha(body), size: options.size ?? body.length };
  const server = createServer((request, response) => {
    requests.push(request.url!);
    if (request.url!.endsWith('latest.json')) response.end(JSON.stringify(options.manifest ?? { name: 'endlesst-cli', version, artifacts: [artifact] }));
    else { response.statusCode = options.status ?? 200; response.end(body); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  artifact.url = options.url ?? base + '/executable';
  closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const installs: Array<{ bytes: Buffer; version: string }> = [];
  const deps: UpdateDeps = { version: '3.1.20', executable: '/isolated/endlesst-cli', releaseBase: base, platform: process.platform, arch: 'x64',
    async install(file, version) { installs.push({ bytes: await readFile(file), version }); }, async daemonRunning() { return false; } };
  return { deps, requests, installs, body, artifact };
}
describe('独立 CLI 更新', () => {
  it('比较正式版、预发布与数值优先级', () => {
    expect(compareVersions('3.1.21', '3.1.20')).toBeGreaterThan(0);
    expect(compareVersions('3.1.21', '3.1.21-rc.1')).toBeGreaterThan(0);
    expect(compareVersions('3.1.21-rc.2', '3.1.21-rc.10')).toBeLessThan(0);
    expect(compareVersions('3.1.20', '3.1.20')).toBe(0);
  });
  it('只检查时不下载，不安装', async () => {
    const f = await channel();
    expect(await updateCommand({ check: true }, f.deps.version, f.deps)).toEqual({ current: '3.1.20', latest: '3.1.21', updateAvailable: true });
    expect(f.requests).toEqual(['/latest/download/latest.json']); expect(f.installs).toEqual([]);
  });
  it('完整校验大小和摘要后安装正确平台，提示 daemon 重启', async () => {
    const f = await channel(); f.deps.daemonRunning = async () => true;
    expect(await updateCommand({}, f.deps.version, f.deps)).toMatchObject({ updated: true, from: '3.1.20', to: '3.1.21', note: expect.stringContaining('connection stop') });
    expect(f.installs).toEqual([{ bytes: f.body, version: '3.1.21' }]);
  });
  it('默认只升不降，显式 --to 可以回退', async () => {
    const f = await channel({ version: '3.1.19' });
    expect(await updateCommand({}, f.deps.version, f.deps)).toMatchObject({ updated: false });
    await updateCommand({ to: '3.1.19' }, f.deps.version, f.deps);
    expect(f.requests).toContain('/download/v3.1.19/latest.json'); expect(f.installs).toHaveLength(1);
  });
  it('拒绝非法版本、指定版本不符、旧 npm 清单与无可用平台', async () => {
    const f = await channel();
    await expect(updateCommand({ to: 'latest' }, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(updateCommand({ to: '3.1.19' }, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED' });
    const old = await channel({ manifest: { name: 'endlesst-cli', version: '3.1.21', tarball: 'https://example.test/old.tgz', sha256: 'a'.repeat(64) } });
    await expect(updateCommand({}, old.deps.version, old.deps)).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED' });
    const wrong = await channel({ platform: process.platform === 'linux' ? 'win32' : 'linux' });
    await expect(updateCommand({}, wrong.deps.version, wrong.deps)).rejects.toMatchObject({ code: 'UPDATE_UNSUPPORTED' });
  });
  it('源码入口不下载、不替换；仍可检查', async () => {
    const f = await channel(); delete f.deps.executable;
    await expect(updateCommand({}, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'UPDATE_UNSUPPORTED' });
    expect(f.requests).toHaveLength(1); expect(f.installs).toEqual([]);
    expect(await updateCommand({ check: true }, f.deps.version, f.deps)).toMatchObject({ updateAvailable: true });
  });
  it.each([{ digest: 'a'.repeat(64) }, { size: 1 }])('摘要或大小不符不安装: %j', async options => {
    const f = await channel(options);
    await expect(updateCommand({}, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'UPDATE_VERIFY_FAILED' });
    expect(f.installs).toEqual([]);
  });
  it('下载失败不安装，安装异常向调用方报告', async () => {
    const f = await channel({ status: 500 });
    await expect(updateCommand({}, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'UPDATE_DOWNLOAD_FAILED' });
    expect(f.installs).toEqual([]);
    const next = await channel(); next.deps.install = async () => { throw new Error('permission denied'); };
    await expect(updateCommand({}, next.deps.version, next.deps)).rejects.toThrow('permission denied');
  });
  it('拒绝公网明文渠道与下载链接', async () => {
    const f = await channel({ url: 'http://example.test/cli' });
    await expect(updateCommand({}, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    f.deps.releaseBase = 'http://example.test/releases';
    await expect(updateCommand({ check: true }, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(f.installs).toEqual([]);
  });
});

function officialChannel() {
  const body = Buffer.from('verified standalone executable');
  const file = 'endlesst-cli-0.2.2-linux-x64';
  const artifact = { platform: 'linux', arch: 'x64', kind: 'executable', file,
    url: `${GITHUB_RELEASE_BASE}/download/v0.2.2/${file}`, sha256: sha(body), size: body.length };
  const manifest = { name: 'endlesst-cli', version: '0.2.2', artifacts: [artifact] };
  const requests: string[] = [], installs: Array<{ bytes: Buffer; version: string }> = [];
  const response = (url: string) => {
    if (url.includes('api.')) return new Response(JSON.stringify([{ tag_name: 'v0.2.2', prerelease: true,
      ...(url.includes('api.github.com') ? { draft: false } : {}), body: VERIFIED_RELEASE_MARKER, assets: [{ name: 'latest.json' }] }]));
    if (url.endsWith('/latest.json')) return new Response(JSON.stringify(manifest));
    if (url.endsWith('/' + file)) return new Response(body);
    throw new Error('Unexpected fixture request: ' + url);
  };
  const handler = vi.fn(async (url: string) => response(url));
  const fetchImpl = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
    const url = String(input); requests.push(url);
    expect(options?.headers).toBeUndefined();
    return handler(url);
  });
  vi.stubGlobal('fetch', fetchImpl);
  const deps: UpdateDeps = { version: '0.2.1', executable: '/isolated/endlesst-cli', releaseBase: DEFAULT_RELEASE_BASE,
    platform: 'linux', arch: 'x64', async install(path, version) { installs.push({ bytes: await readFile(path), version }); },
    async daemonRunning() { return false; } };
  return { body, file, artifact, manifest, requests, installs, response, handler, fetchImpl, deps };
}

describe('CLI 官方双地址更新', () => {
  it('默认检查和下载均走 AtomGit，兼容历史清单中的 GitHub URL', async () => {
    const f = officialChannel();
    expect(await updateCommand({ check: true }, f.deps.version, f.deps)).toMatchObject({ latest: '0.2.2', updateAvailable: true });
    expect(f.requests).toHaveLength(2);
    expect(f.installs).toEqual([]);
    expect(await updateCommand({}, f.deps.version, f.deps)).toMatchObject({ updated: true, to: '0.2.2' });
    expect(f.installs).toEqual([{ bytes: f.body, version: '0.2.2' }]);
    expect(f.requests.every(url => new URL(url).hostname.endsWith('atomgit.com'))).toBe(true);
  });

  it.each(['timeout', 'rate-limit', 'missing-manifest'])('AtomGit 查询不可用时切到 GitHub：%s', async failure => {
    const f = officialChannel();
    f.handler.mockImplementation(async url => {
      if (url.includes('api.atomgit.com') && failure === 'timeout') throw new DOMException('timeout', 'TimeoutError');
      if (url.includes('api.atomgit.com') && failure === 'rate-limit') return new Response('', { status: 429 });
      if (url.startsWith(ATOM) && url.endsWith('latest.json') && failure === 'missing-manifest') return new Response('', { status: 404 });
      return f.response(url);
    });
    expect(await updateCommand({}, f.deps.version, f.deps)).toMatchObject({ updated: true });
    expect(f.requests[0]).toContain('api.atomgit.com');
    expect(f.requests.some(url => url.includes('api.github.com'))).toBe(true);
    expect(f.installs).toEqual([{ bytes: f.body, version: '0.2.2' }]);
  });

  it.each(['http', 'interrupted'])('下载换源仍锁定同版、同文件、同摘要：%s', async failure => {
    const f = officialChannel();
    f.handler.mockImplementation(async url => {
      if (url === `${ATOM}/download/v0.2.2/${f.file}`) {
        if (failure === 'http') return new Response('', { status: 503 });
        return new Response(new ReadableStream({ start(stream) { stream.enqueue(f.body.subarray(0, 5)); }, pull(stream) { stream.error(new Error('connection reset')); } }));
      }
      return f.response(url);
    });
    await updateCommand({}, f.deps.version, f.deps);
    expect(f.requests.at(-1)).toBe(`${GITHUB_RELEASE_BASE}/download/v0.2.2/${f.file}`);
    expect(f.requests.filter(url => url.includes('github.com'))).toHaveLength(1);
    expect(f.installs).toEqual([{ bytes: f.body, version: '0.2.2' }]);
  });

  it('显式 --to 在两站只查询指定版本，不转到其它版本', async () => {
    const f = officialChannel();
    f.handler.mockImplementation(async url => url.startsWith(ATOM) ? new Response('', { status: 404 }) : f.response(url));
    await updateCommand({ to: '0.2.2' }, f.deps.version, f.deps);
    expect(f.requests.every(url => url.includes('/download/v0.2.2/'))).toBe(true);
    expect(f.installs).toHaveLength(1);
  });

  it('摘要、版本与官方地址不符不换源，安装失败也不触发第二次安装', async () => {
    const f = officialChannel();
    f.artifact.sha256 = 'a'.repeat(64);
    await expect(updateCommand({}, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'UPDATE_VERIFY_FAILED' });
    expect(f.requests.some(url => url.includes('github.com'))).toBe(false);
    expect(f.installs).toEqual([]);
    f.artifact.sha256 = sha(f.body);
    f.manifest.version = '3.1.27';
    await expect(updateCommand({}, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED' });
    f.manifest.version = '0.2.2';
    f.artifact.url = 'https://example.test/foreign-executable';
    await expect(updateCommand({}, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED' });
    f.artifact.url = `${GITHUB_RELEASE_BASE}/download/v0.2.2/${f.file}`;
    const install = vi.fn(async () => { throw new Error('permission denied'); });
    f.deps.install = install;
    await expect(updateCommand({}, f.deps.version, f.deps)).rejects.toThrow('permission denied');
    expect(install).toHaveBeenCalledTimes(1);
    expect(f.requests.some(url => url.includes('github.com'))).toBe(false);
  });

  it('两边不可用时报告失败，不能返回已是最新', async () => {
    const f = officialChannel();
    f.handler.mockImplementation(async () => new Response('', { status: 503 }));
    await expect(updateCommand({ check: true }, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED' });
    expect(f.requests).toHaveLength(2);
    expect(f.installs).toEqual([]);
  });

  it('Terminal 新正式版携带旧 CLI 清单时使用产品版本，--to 仍须精确匹配', async () => {
    const f = officialChannel();
    f.deps.version = '1.0.0';
    f.manifest.version = '1.0.0';
    f.artifact.file = 'endlesst-cli-1.0.0-linux-x64';
    f.artifact.url = `${GITHUB_RELEASE_BASE}/download/v1.0.0/${f.artifact.file}`;
    f.handler.mockImplementation(async url => url.includes('api.')
      ? new Response(JSON.stringify([{ tag_name: 'v1.0.1', prerelease: false, draft: false, assets: [{ name: 'latest.json' }] }]))
      : new Response(JSON.stringify(f.manifest)));
    expect(await updateCommand({ check: true }, f.deps.version, f.deps)).toMatchObject({ latest: '1.0.0', updateAvailable: false });
    await expect(updateCommand({ to: '1.0.1' }, f.deps.version, f.deps)).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED' });
    expect(f.installs).toEqual([]);
  });
});

describe('CLI 主动更新提醒', () => {
  async function cacheDir() {
    const directory = await mkdtemp(resolve('test/.tmp-update-notice-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    return directory;
  }

  it('并发命令共用检查，用户每日提醒一次，Agent 可独立读取缓存事件', async () => {
    const dir = await cacheDir();
    const lookup = vi.fn(async () => '0.2.12');
    const now = Date.now();
    const call = (json: boolean, time = now) => cliUpdateNotice('0.2.10', ATOM, dir, json, lookup, time);
    const first = await Promise.all(Array.from({ length: 10 }, () => call(false)));
    expect(first.filter(Boolean)).toEqual([{ event: 'cli.update.available', current: '0.2.10', latest: '0.2.12', command: 'endlesst-cli update' }]);
    expect(await call(true)).toEqual(first.find(Boolean));
    expect(await call(false)).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await call(false, now + 86_400_000)).toEqual(first.find(Boolean));
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('渠道与本机版本分开缓存，不提示当前版、旧版或缺少本平台的版本', async () => {
    const dir = await cacheDir(), f = await channel();
    const { releaseBase, version } = f.deps;
    expect(await cliUpdateNotice(version, releaseBase, dir, true)).toMatchObject({ latest: '3.1.21' });
    for (const current of ['3.1.21', '3.1.22']) expect(await cliUpdateNotice(current, releaseBase, dir, true)).toBeUndefined();
    const other = await channel({ platform: process.platform === 'linux' ? 'win32' : 'linux' });
    expect(await cliUpdateNotice(version, other.deps.releaseBase, dir, true)).toBeUndefined();
    expect(other.requests).toEqual(['/latest/download/latest.json']);
    expect(f.requests).toEqual(Array(3).fill('/latest/download/latest.json'));
  });

  it('渠道不可用时静默退避，一小时后能再次发现新版', async () => {
    const dir = await cacheDir(), now = Date.now();
    const lookup = vi.fn(async () => '0.2.11').mockRejectedValueOnce(new Error('offline'));
    const call = (time: number) => cliUpdateNotice('0.2.10', ATOM, dir, true, lookup, time);
    expect(await call(now)).toBeUndefined();
    expect(await call(now + 60_000)).toBeUndefined();
    expect(await call(now + 3_600_000)).toMatchObject({ latest: '0.2.11' });
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
