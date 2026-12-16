/** 官方更新优先 AtomGit，网络不可用时回退 GitHub；自有渠道保持独立。 */
export const ATOMGIT_RELEASE_BASE = 'https://atomgit.com/endless-sky-tech/endlesst-releases/releases';
export const GITHUB_RELEASE_BASE = 'https://github.com/endless-sky-tech/endlesst-releases/releases';
export const RELEASE_BASE = ATOMGIT_RELEASE_BASE;
export const ATOMGIT_RELEASES = 'https://api.atomgit.com/api/v5/repos/endless-sky-tech/endlesst-releases/releases?per_page=100&direction=desc';
export const GITHUB_RELEASES = 'https://api.github.com/repos/endless-sky-tech/endlesst-releases/releases?per_page=100';
export const VERIFIED_RELEASE_MARKER = '<!-- endlesst:verified -->';
const MAX_RELEASE_PAGES = 20;
const MAX_RELEASE_PAGE_BYTES = 8 * 1024 * 1024;

/** 仅可用性故障允许换源；摘要、版本、地址验证错误保持失败。 */
export class ReleaseUnavailableError extends Error {}

export function isOfficialReleaseBase(base: string): boolean {
  return base === ATOMGIT_RELEASE_BASE || base === GITHUB_RELEASE_BASE;
}

export function releaseBases(base = RELEASE_BASE): string[] {
  base = base.replace(/\/+$/, '');
  return isOfficialReleaseBase(base)
    ? [base, base === ATOMGIT_RELEASE_BASE ? GITHUB_RELEASE_BASE : ATOMGIT_RELEASE_BASE] : [base];
}

export async function tryReleaseSources<T>(sources: string[], operation: (source: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const failures: string[] = [];
  for (const source of sources) {
    signal?.throwIfAborted();
    try {
      const result = await operation(source);
      signal?.throwIfAborted();
      return result;
    }
    catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof ReleaseUnavailableError)) throw error;
      failures.push(error.message);
    }
  }
  throw new ReleaseUnavailableError(failures.join(' '));
}

/** 无令牌请求；每个渠道有独立超时，调用方取消不应触发换源。 */
export async function fetchReleaseResponse(url: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try { response = await fetchImpl(url, { signal, redirect: 'follow' }); }
  catch { throw new ReleaseUnavailableError(`Cannot connect to ${new URL(url).host}.`); }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new ReleaseUnavailableError(`Release request failed: HTTP ${response.status} (${new URL(url).host}).`);
  }
  return response;
}

async function releasePage(url: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<unknown[]> {
  const response = await fetchReleaseResponse(url, fetchImpl, signal);
  if (response.url && new URL(response.url).protocol !== 'https:') {
    await response.body?.cancel();
    throw new Error('Release lookup requires HTTPS.');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body!) {
      size += chunk.length;
      if (size > MAX_RELEASE_PAGE_BYTES) throw new Error('Release list exceeds the size limit.');
      chunks.push(chunk);
    }
  } catch (error) {
    if (size > MAX_RELEASE_PAGE_BYTES) throw error;
    throw new ReleaseUnavailableError('Release list download interrupted.');
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ReleaseUnavailableError('Invalid release list response.'); }
  if (!Array.isArray(value)) throw new ReleaseUnavailableError('Invalid release list response.');
  return value;
}

/** 两站分页查找目标产品；0.x 只选已验收开发版，正式版忽略 SDK 和预发布。 */
export async function releaseManifestUrl(base: string, current: string, file: string, fetchImpl: typeof fetch = fetch,
  signal: AbortSignal = AbortSignal.timeout(30_000)): Promise<string> {
  if (!isOfficialReleaseBase(base)) return `${base}/latest/download/${file}`;
  const atomgit = base === ATOMGIT_RELEASE_BASE;
  const endpoint = atomgit ? ATOMGIT_RELEASES : GITHUB_RELEASES;
  const development = current.startsWith('0.');
  const versions = new Set<string>();
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const releases = await releasePage(`${endpoint}&page=${page}`, fetchImpl, signal);
    for (const value of releases) {
      if (!value || typeof value !== 'object') continue;
      const item = value as Record<string, unknown>;
      if (!(item.draft === false || (atomgit && item.draft === undefined)) || item.prerelease !== development ||
        typeof item.tag_name !== 'string' || !/^v\d+\.\d+\.\d+$/.test(item.tag_name) ||
        (development ? !item.tag_name.startsWith('v0.') : item.tag_name.startsWith('v0.')) ||
        (development && (typeof item.body !== 'string' || !item.body.includes(VERIFIED_RELEASE_MARKER))) ||
        !Array.isArray(item.assets) || !item.assets.some(asset => asset?.name === file && asset?.type !== 'source')) continue;
      const version = item.tag_name.slice(1);
      if (version.split('.').every(part => Number.isSafeInteger(Number(part)))) versions.add(version);
    }
    if (releases.length < 100) {
      const sorted = [...versions].sort((a, b) => {
        const left = a.split('.').map(Number), right = b.split('.').map(Number);
        return right[0] - left[0] || right[1] - left[1] || right[2] - left[2];
      });
      if (!sorted.length) throw new ReleaseUnavailableError(`No verified ${development ? 'development' : 'stable'} release is available on ${new URL(base).host}.`);
      return `${base}/download/v${sorted[0]}/${file}`;
    }
  }
  throw new ReleaseUnavailableError('Release pagination limit reached; latest version is undetermined.');
}

export function manifestVersionMatches(url: string, version: string, allowCarriedStable = false): boolean {
  const match = /\/download\/v([^/]+)\//.exec(new URL(url).pathname);
  if (!match || decodeURIComponent(match[1]) === version) return true;
  // 正式版发布会保留另一产品的旧清单；显式指定版本及 0.x 均要求严格对应。
  const tag = decodeURIComponent(match[1]);
  if (!allowCarriedStable || !/^[1-9]\d*\.\d+\.\d+$/.test(tag) || !/^[1-9]\d*\.\d+\.\d+$/.test(version)) return false;
  const left = tag.split('.').map(Number), right = version.split('.').map(Number);
  if (![...left, ...right].every(Number.isSafeInteger)) return false;
  for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return left[index] > right[index];
  return false;
}

/** 历史清单可能保留另一个官方站点的 URL，按选定渠道映射同版本、同文件的镜像。 */
export function releaseArtifactUrls(base: string, version: string, file: string, declaredUrl: string): string[] {
  const suffix = `/download/v${version}/${encodeURIComponent(file)}`;
  const bases = releaseBases(base);
  const urls = bases.map(source => source + suffix);
  if (!urls.includes(declaredUrl)) throw new Error('Artifact URL does not match the release version and channel.');
  return urls;
}
