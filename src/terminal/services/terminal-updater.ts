import type { NsisUpdater, UpdateCheckResult } from 'electron-updater';
import { DeviceError } from '../../common/device/protocol.js';
import { RELEASE_BASE, ReleaseUnavailableError, isOfficialReleaseBase, manifestVersionMatches,
  releaseBases, releaseManifestUrl, tryReleaseSources } from '../../common/release-channel.js';

export const TERMINAL_RELEASE_BASE = RELEASE_BASE;
export type InstallerUpdater = Pick<NsisUpdater, 'setFeedURL' | 'checkForUpdates' | 'downloadUpdate'>;
export interface TerminalUpdateService {
  check(signal: AbortSignal): Promise<{ currentVersion: string; latestVersion: string; updateAvailable: boolean; downloaded: boolean }>;
  download(signal: AbortSignal): Promise<{ status: 'downloaded' | 'current'; version: string }>;
  install(signal: AbortSignal): Promise<{ status: 'installing' | 'cancelled'; version: string }>;
}
interface UpdateOptions {
  version: string;
  arch: string;
  updater: InstallerUpdater;
  releaseBase?: string;
  fetchImpl?: typeof fetch;
  confirmInstall(): Promise<boolean>;
  scheduleInstall(): void;
}
interface SelectedUpdate { base: string; feed: string; result: UpdateCheckResult; identity: string }

/** 仅负责渠道、用户操作和权限边界；缓存、摘要校验与安装由官方 electron-updater 实现。 */
export class TerminalUpdater implements TerminalUpdateService {
  private readonly base: string;
  private busy = false;
  private downloaded?: SelectedUpdate;
  private installing = false;

  constructor(private readonly options: UpdateOptions) {
    const base = new URL(options.releaseBase ?? TERMINAL_RELEASE_BASE);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
      throw new Error('Terminal release channel must use HTTPS without credentials, query or fragment.');
    }
    this.base = base.href.replace(/\/+$/, '');
  }

  private async exclusive<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.busy || this.installing) throw new DeviceError('RESOURCE_BUSY', 'Terminal 更新正在进行，请稍候。');
    this.busy = true;
    try { return await action(); } finally { this.busy = false; }
  }

  private async fromFeed(base: string, feed: string, signal: AbortSignal): Promise<SelectedUpdate> {
    this.options.updater.setFeedURL({ provider: 'generic', url: feed, channel: 'latest', useMultipleRangeRequest: false });
    let result;
    try { result = await this.options.updater.checkForUpdates(); }
    catch (error) { throw availabilityError(error); }
    signal.throwIfAborted();
    if (!result) throw new DeviceError('UNAVAILABLE', '当前运行方式不支持安装更新。');
    const info = result.updateInfo;
    const file = `Endless.Terminal-Setup-${info.version}-${this.options.arch}.exe`;
    const artifact = info.files?.[0];
    // 两站使用官方生成的相对地址清单，禁止下载其它版本、架构或外部地址。
    if (!/^\d+\.\d+\.\d+$/.test(info.version) || info.files?.length !== 1 || artifact.url !== file ||
      !/^[A-Za-z0-9+/]{86}==$/.test(artifact.sha512) || !Number.isSafeInteger(artifact.size) ||
      artifact.size! <= 0 || artifact.size! > 512 * 1024 * 1024 ||
      !manifestVersionMatches(feed, info.version, isOfficialReleaseBase(base) && !this.options.version.startsWith('0.'))) {
      throw new DeviceError('DEVICE_ERROR', 'Terminal 安装更新清单的版本、架构、地址或摘要无效。');
    }
    return { base, feed, result, identity: JSON.stringify([info.version, artifact.url, artifact.size, artifact.sha512]) };
  }

  private async select(signal: AbortSignal): Promise<SelectedUpdate> {
    return tryReleaseSources(releaseBases(this.base), async base => {
      const url = await releaseManifestUrl(base, this.options.version, 'latest.yml', this.options.fetchImpl,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      return this.fromFeed(base, new URL('.', url).href, signal);
    }, signal);
  }

  async check(signal: AbortSignal) {
    return this.exclusive(signal, async () => {
      const update = this.downloaded ?? await this.select(signal);
      return { currentVersion: this.options.version, latestVersion: update.result.updateInfo.version,
        updateAvailable: update.result.isUpdateAvailable, downloaded: !!this.downloaded };
    });
  }

  async download(signal: AbortSignal) {
    return this.exclusive(signal, async () => {
      if (this.downloaded) return { status: 'downloaded' as const, version: this.downloaded.result.updateInfo.version };
      const selected = await this.select(signal);
      const version = selected.result.updateInfo.version;
      if (!selected.result.isUpdateAvailable) return { status: 'current' as const, version };
      const sources = releaseBases(selected.base);
      await tryReleaseSources(sources, async base => {
        // 下载失败只换同版镜像，重新校验元数据身份，不能改选另一个版本。
        const update = base === selected.base ? selected : await this.fromFeed(base,
          `${base}/download/v${version}/`, signal);
        if (update.identity !== selected.identity) throw new DeviceError('DEVICE_ERROR', '镜像安装包与已选版本的大小或摘要不一致。');
        const cancel = () => update.result.cancellationToken?.cancel();
        signal.addEventListener('abort', cancel, { once: true });
        try {
          signal.throwIfAborted();
          const files = await this.options.updater.downloadUpdate(update.result.cancellationToken);
          signal.throwIfAborted();
          if (!files.length) throw new DeviceError('DEVICE_ERROR', '安装包尚未完成下载。');
          this.downloaded = update;
        } catch (error) { throw availabilityError(error); }
        finally { signal.removeEventListener('abort', cancel); }
      }, signal);
      return { status: 'downloaded' as const, version };
    });
  }

  async install(signal: AbortSignal) {
    return this.exclusive(signal, async () => {
      if (!this.downloaded) throw new DeviceError('UNAVAILABLE', '请先下载并校验新版安装包。');
      const version = this.downloaded.result.updateInfo.version;
      const confirmed = await this.options.confirmInstall();
      signal.throwIfAborted();
      if (!confirmed) return { status: 'cancelled' as const, version };
      this.options.scheduleInstall();
      this.installing = true;
      return { status: 'installing' as const, version };
    });
  }
}

function availabilityError(error: unknown): unknown {
  if (error instanceof ReleaseUnavailableError || error instanceof DeviceError) return error;
  const value = error as { code?: string; statusCode?: number; message?: string };
  if (value.statusCode || /^(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ERR_UPDATER_CHANNEL_FILE_NOT_FOUND)$/.test(value.code ?? '') ||
    /net::ERR_|Request timed out|socket hang up/i.test(value.message ?? '')) {
    return new ReleaseUnavailableError(value.message ?? 'Release network request failed.');
  }
  return error;
}
