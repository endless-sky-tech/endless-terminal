import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { standalone } from './runtime.js';
import { z } from 'zod';
import { CliError } from './client.js';
import { RELEASE_BASE, ReleaseUnavailableError, fetchReleaseResponse, isOfficialReleaseBase, manifestVersionMatches,
  releaseArtifactUrls, releaseBases, releaseManifestUrl, tryReleaseSources } from '../common/release-channel.js';

/**
 * 默认优先 AtomGit，网络不可用时使用 GitHub；官方清单和程序始终绑定同一版本。
 * 环境变量 ENDLESST_RELEASE_BASE 可调整官方渠道优先级，或指定独立的自有渠道。
 */
export const DEFAULT_RELEASE_BASE = RELEASE_BASE;
export function cliReleaseBase(): string {
  return (process.env.ENDLESST_RELEASE_BASE ?? DEFAULT_RELEASE_BASE).replace(/\/+$/, '');
}
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** 更新独立发行版；源码入口只允许检查，测试注入隔离安装目录。 */
export interface UpdateDeps {
  version: string;
  executable?: string;
  releaseBase: string;
  platform: NodeJS.Platform;
  arch: string;
  install(file: string, expectedVersion: string): Promise<void>;
  daemonRunning(): Promise<boolean>;
}

const artifactSchema = z.object({
  platform: z.enum(['linux', 'win32']), arch: z.literal('x64'), kind: z.literal('executable'),
  file: z.string().regex(/^[A-Za-z0-9._-]+$/), url: z.string().url(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().positive().max(MAX_EXECUTABLE_BYTES),
});
const manifestSchema = z.object({
  name: z.literal('endlesst-cli'), version: z.string().regex(VERSION_PATTERN),
  artifacts: z.array(artifactSchema).min(1).max(8),
});
type Manifest = z.infer<typeof manifestSchema>;

function parseVersion(value: string): { core: number[]; pre: string[] } | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
  return match ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4]?.split('.') ?? [] } : undefined;
}

/** 按 semver 优先级比较：a 新于 b 返回正数；无法解析的版本视为相等。 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i];
  if (!left.pre.length || !right.pre.length) return right.pre.length - left.pre.length;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y);
    if (numeric) return Number(x) - Number(y);
    if (/^\d+$/.test(x)) return -1;
    if (/^\d+$/.test(y)) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** 只允许 https；明文 http 仅限回环地址（本机测试渠道）。 */
function assertSecureUrl(value: string, what: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new CliError('INVALID_ARGUMENT', `${what} 不是有效的 URL：${value}`, 2); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new CliError('INVALID_ARGUMENT', `${what} 必须使用 https（仅回环地址允许 http）：${value}`, 2);
  }
  return url;
}

/** 在原安装目录旁验证候选，再原子替换；任何验证失败都保留旧程序。 */
export async function installExecutable(file: string, executable: string, expectedVersion: string): Promise<void> {
  const directory = await mkdtemp(join(dirname(executable), '.endlesst-cli-update-'));
  const staged = join(directory, process.platform === 'win32' ? 'endlesst-cli.exe' : 'endlesst-cli');
  try {
    await copyFile(file, staged);
    await chmod(staged, 0o755);
    const actual = await new Promise<string>((resolveVersion, reject) => {
      const child = spawn(staged, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('Candidate version check timed out.')); }, 30_000);
      child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); code === 0 ? resolveVersion(stdout.trim()) : reject(new Error(stderr || 'Cannot run candidate CLI.')); });
    });
    if (actual !== expectedVersion) throw new CliError('UPDATE_INSTALL_VERIFY_FAILED', 'Candidate CLI version does not match the release.', 1);
    if (process.platform !== 'win32') await rename(staged, executable);
    else {
      const backup = join(dirname(executable), `.endlesst-cli-previous-${randomUUID()}.exe`);
      await rename(executable, backup);
      try { await rename(staged, executable); }
      catch (error) { await rename(backup, executable); throw error; }
      try { await rm(backup); } catch {
        // Windows 当前映射的 EXE 需等调用进程退出后删除；新程序只清理本次备份。
        const child = spawn(executable, ['__update-cleanup', backup, String(process.pid)], { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', () => {}); child.unref();
      }
    }
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

export async function cleanupUpdateBackup(path: string, pid: string): Promise<void> {
  if (process.platform !== 'win32' || dirname(resolve(path)) !== dirname(process.execPath) ||
      !/^\.endlesst-cli-previous-[0-9a-f-]{36}\.exe$/.test(basename(path)) || !/^[1-9][0-9]*$/.test(pid)) {
    throw new CliError('INVALID_ARGUMENT', 'Invalid update cleanup request.', 2);
  }
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try { process.kill(Number(pid), 0); } catch { await rm(path, { force: true, maxRetries: 5, retryDelay: 200 }); return; }
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
}

function defaultDeps(version: string): UpdateDeps {
  return {
    version, executable: standalone ? process.execPath : undefined,
    releaseBase: cliReleaseBase(),
    platform: process.platform, arch: process.arch,
    install: (file, expected) => installExecutable(file, process.execPath, expected),
    async daemonRunning() {
      const { readDaemonState, daemonPidAlive } = await import('./daemon.js');
      const state = await readDaemonState();
      return Boolean(state && daemonPidAlive(state.pid));
    },
  };
}

const channelHint = '请检查网络，或用环境变量 ENDLESST_RELEASE_BASE 指向可访问的下载渠道。';

/** 读取响应正文，超过上限即中止，避免异常渠道耗尽内存。 */
async function readLimited(response: Response, limit: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of response.body ?? []) {
      total += chunk.length;
      if (total > limit) throw new CliError('UPDATE_CHECK_FAILED', `发布清单超过 ${limit} 字节，已放弃。`, 3);
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new ReleaseUnavailableError('Release manifest download interrupted.');
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchManifest(url: string, signal = AbortSignal.timeout(MANIFEST_TIMEOUT_MS)): Promise<Manifest> {
  assertSecureUrl(url, '发布渠道地址');
  const response = await fetchReleaseResponse(url, fetch, signal);
  if (response.url) assertSecureUrl(response.url, '发布清单重定向地址');
  const text = await readLimited(response, MAX_MANIFEST_BYTES);
  try {
    const parsed = manifestSchema.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data;
  } catch { /* 落入下方统一错误 */ }
  throw new CliError('UPDATE_CHECK_FAILED', `发布清单格式无效：${url}`, 3);
}

/** 流式下载并边写边算 sha256，摘要与清单不符即失败，安装前不会执行任何下载内容。 */
async function downloadVerified(url: string, expectedSha256: string, expectedSize: number, destination: string): Promise<void> {
  assertSecureUrl(url, '安装包地址');
  const response = await fetchReleaseResponse(url, fetch, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS));
  if (response.url) assertSecureUrl(response.url, '安装包重定向地址');
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    await pipeline(
      Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > MAX_EXECUTABLE_BYTES) throw new CliError('UPDATE_DOWNLOAD_FAILED', `安装包超过 ${MAX_EXECUTABLE_BYTES} 字节，已放弃。`, 3);
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(destination, { mode: 0o600 }),
    );
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    throw new ReleaseUnavailableError(`Executable download interrupted: ${new URL(url).host}.`);
  }
  if (bytes !== expectedSize || hash.digest('hex') !== expectedSha256) {
    throw new CliError('UPDATE_VERIFY_FAILED', '安装包的 SHA-256 与发布清单不符，已放弃安装（下载被截断或篡改）。', 1);
  }
}

async function selectRelease(baseUrl: string, current: string, to?: string, timeoutMs?: number) {
  return tryReleaseSources(releaseBases(baseUrl), async base => {
    // 主动检查的每个渠道共享一个短期限，命令行手动检查仍使用完整超时。
    const signal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
    const url = to ? `${base}/download/v${to}/latest.json` : await releaseManifestUrl(base, current, 'latest.json', fetch, signal);
    const manifest = await fetchManifest(url, signal);
    if (!manifestVersionMatches(url, manifest.version, !to && isOfficialReleaseBase(base) && !current.startsWith('0.'))) {
      throw new CliError('UPDATE_CHECK_FAILED', '发布清单版本与所选发行版不一致。', 3);
    }
    return { manifest, base };
  });
}

export async function latestCliForPlatform(current: string, base: string): Promise<string | undefined> {
  const { manifest } = await selectRelease(base, current, undefined, 2500);
  const compatible = manifest.artifacts.filter(item => item.platform === process.platform && item.arch === process.arch);
  return compatible.length === 1 ? manifest.version : undefined;
}

/** --check 只检查，--to 安装具体的独立发行版（含回退）。 */
export async function updateCommand(values: Record<string, unknown>, version: string, deps: UpdateDeps = defaultDeps(version)): Promise<unknown> {
  const to = values.to === undefined ? undefined : String(values.to);
  if (to !== undefined && !VERSION_PATTERN.test(to)) throw new CliError('INVALID_ARGUMENT', '--to 必须是具体版本号，例如 3.1.0。', 2);
  let selected: { manifest: Manifest; base: string };
  try { selected = await selectRelease(deps.releaseBase, deps.version, to); }
  catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('UPDATE_CHECK_FAILED', `检查更新失败：${error instanceof Error ? error.message : error} ${channelHint}`, 3);
  }
  const { manifest, base } = selected;
  // 默认通道只升不降；显式指定 --to 时按用户意图安装（含回退）。
  const wanted = to ? manifest.version !== deps.version : compareVersions(manifest.version, deps.version) > 0;
  if (values.check === true) return { current: deps.version, latest: manifest.version, updateAvailable: wanted };
  if (!wanted) return { current: deps.version, latest: manifest.version, updated: false, message: to ? `已是 ${manifest.version}。` : '已是最新版本。' };
  const artifacts = manifest.artifacts.filter(item => item.platform === deps.platform && item.arch === deps.arch);
  if (artifacts.length !== 1) throw new CliError('UPDATE_UNSUPPORTED', `Release has no unique executable for ${deps.platform}/${deps.arch}.`, 1);
  if (!deps.executable) throw new CliError('UPDATE_UNSUPPORTED', 'Source checkout: rebuild with npm run build:cli; install a standalone release for self-update.', 1);
  const artifact = artifacts[0];
  let urls: string[];
  try { urls = isOfficialReleaseBase(base) ? releaseArtifactUrls(base, manifest.version, artifact.file, artifact.url) : [artifact.url]; }
  catch { throw new CliError('UPDATE_CHECK_FAILED', '安装包地址与所选版本和官方渠道不一致。', 3); }
  const dir = await mkdtemp(join(tmpdir(), 'endlesst-update-'));
  try {
    const file = join(dir, artifact.file);
    try { await tryReleaseSources(urls, url => downloadVerified(url, artifact.sha256, artifact.size, file)); }
    catch (error) {
      if (!(error instanceof ReleaseUnavailableError)) throw error;
      throw new CliError('UPDATE_DOWNLOAD_FAILED', `下载安装包失败：${error.message} ${channelHint}`, 3);
    }
    await deps.install(file, manifest.version);
  } finally { await rm(dir, { recursive: true, force: true }); }
  const daemon = await deps.daemonRunning().catch(() => false);
  return {
    updated: true, from: deps.version, to: manifest.version,
    ...(daemon ? { note: '检测到 connection 仍在运行旧版本：请 connection stop 后重新 connection start。' } : {}),
  };
}
