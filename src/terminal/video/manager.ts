import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type {
  ManagedVideoStreamHandle,
  VideoBackend,
  VideoCaptureFormat,
  VideoCaptureRecord,
  VideoCaptureRequest,
  VideoDevice,
  VideoRegion,
  VideoStreamHandle,
  VideoStreamOptions,
  VideoStreamState,
  VideoStreamStatus,
} from './types.js';
import { DeviceError } from '../../common/device/protocol.js';
import { FfmpegDshowVideoBackend, FfmpegV4l2VideoBackend } from './ffmpeg-backend.js';

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_QUALITY = 90;
const DEFAULT_STREAM_FPS = 30;
const DEFAULT_STREAM_QUALITY = 8;
const DEFAULT_STREAM_START_TIMEOUT_MS = 5000;
const DEFAULT_STREAM_STALE_TIMEOUT_MS = 3000;
const DEFAULT_STREAM_WATCHDOG_INTERVAL_MS = 500;
const DEFAULT_STREAM_RECONNECT_DELAYS_MS = [250, 500, 1000, 2000, 5000];
const MAX_STREAM_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_STREAM_ERROR_LENGTH = 2000;
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

export interface VideoManagerOptions {
  streamStartTimeoutMs?: number;
  streamStaleTimeoutMs?: number;
  streamWatchdogIntervalMs?: number;
  streamReconnectDelaysMs?: number[];
}

interface NormalizedVideoManagerOptions {
  streamStartTimeoutMs: number;
  streamStaleTimeoutMs: number;
  streamWatchdogIntervalMs: number;
  streamReconnectDelaysMs: number[];
}

interface StreamFrame {
  data: Buffer;
  timestamp: string;
  receivedAt: number;
}

interface ActiveStreamEntry {
  sessionId: string;
  owner?: string;
  createdAt: string;
  key: string;
  device: VideoDevice;
  currentDevice: VideoDevice;
  options: VideoStreamOptions;
  output: PassThrough;
  outputBackpressured: boolean;
  automatic: boolean;
  handle: VideoStreamHandle | null;
  buffer: Buffer;
  lastFrame: StreamFrame | null;
  producerStartedAt: number;
  producerLastFrameAt: number | null;
  state: Exclude<VideoStreamState, 'inactive'>;
  reconnectAttempt: number;
  reconnectTimer?: NodeJS.Timeout;
  watchdogTimer?: NodeJS.Timeout;
  nextRetryAt?: number;
  lastError?: string;
  backendError?: string;
  stopped: boolean;
}

export class VideoManager {
  private readonly sessionListeners = new Set<() => void>();
  onSessionsChanged(listener: () => void): () => void { this.sessionListeners.add(listener); return () => this.sessionListeners.delete(listener); }
  private sessionsChanged(): void { for (const listener of this.sessionListeners) listener(); }
  setSessionOwner(deviceId: string, owner: string): void {
    const entry = this.findActiveStream(deviceId);
    if (entry && !entry.owner) { entry.owner = owner; this.sessionsChanged(); }
  }
  sharedSessions(actor: string) {
    return [...this.activeStreams.values()].map(entry => ({ sessionId: entry.sessionId, kind: 'video' as const,
      label: entry.currentDevice.name, deviceId: entry.currentDevice.id, mine: entry.owner === actor, status: 'connected' as const,
      createdAt: entry.createdAt, ...(entry.options.width ? { width: entry.options.width, height: entry.options.height } : {}),
    }));
  }
  private captureQueue = Promise.resolve();
  private cachedDevices: VideoDevice[] = [];
  private readonly knownDevices = new Map<string, VideoDevice>();
  private activeStreams = new Map<string, ActiveStreamEntry>();
  private readonly options: NormalizedVideoManagerOptions;

  constructor(
    private readonly capturesDir: string,
    private readonly backend: VideoBackend = process.platform === 'linux' ? new FfmpegV4l2VideoBackend() : new FfmpegDshowVideoBackend(),
    options: VideoManagerOptions = {},
  ) {
    this.options = normalizeManagerOptions(options);
  }

  async listDevices(): Promise<VideoDevice[]> {
    this.cachedDevices = await this.backend.listDevices();
    for (const device of this.cachedDevices) {
      this.knownDevices.set(device.id, device);
    }
    return this.cachedDevices;
  }

  private readonly pendingSubscriptions = new Map<string, Promise<void>>();

  /** 订阅沿用现有采集；不同分辨率明确拒绝，不能重启其他会话的设备。 */
  async ensureStream(deviceId: string, options: VideoStreamOptions = {}, exact = false): Promise<void> {
    const pending = this.pendingSubscriptions.get(deviceId);
    if (pending) {
      await pending;
      return this.ensureStream(deviceId, options, exact);
    }
    const existing = this.findActiveStream(deviceId);
    if (existing) {
      if (exact && existing.currentDevice.id !== deviceId) throw new DeviceError('UNAVAILABLE', '授权采集源已改变。', 503);
      if ((options.width !== undefined && options.width !== existing.options.width) ||
          (options.height !== undefined && options.height !== existing.options.height)) {
        throw new DeviceError('RESOURCE_BUSY', 'Video device is already streaming at another resolution. Choose Device default or stop the existing capture first.', 409);
      }
      return;
    }
    const opening = this.createStream(deviceId, options, true, exact).then(() => {});
    this.pendingSubscriptions.set(deviceId, opening);
    try { await opening; } finally { this.pendingSubscriptions.delete(deviceId); }
  }

  async createStream(
    deviceId?: string,
    options: VideoStreamOptions = {},
    automatic = false, exact = false,
  ): Promise<ManagedVideoStreamHandle> {
    const knownDevice = deviceId ? this.knownDevices.get(deviceId) : undefined;
    const existing = deviceId ? this.findActiveStream(deviceId) : undefined;
    if (existing) this.stopStreamEntry(existing);

    const devices = await this.listDevices();
    if (exact && devices.filter(d => d.id === deviceId).length !== 1)
      throw new DeviceError('UNAVAILABLE', '授权采集源缺失或不唯一。', 503);
    const device = selectDevice(devices, deviceId, exact ? undefined : knownDevice);
    const normalizedOptions = normalizeStreamOptions(options);

    const existingForResolvedDevice = this.findActiveStream(device.id);
    if (existingForResolvedDevice) this.stopStreamEntry(existingForResolvedDevice);

    const entry: ActiveStreamEntry = {
      sessionId: randomUUID(), createdAt: new Date().toISOString(),
      key: deviceId || device.id,
      device,
      currentDevice: device,
      options: normalizedOptions,
      // 保留帧边界，并按帧限制尚未被消费的输出。
      output: new PassThrough({ objectMode: true, highWaterMark: 1 }),
      outputBackpressured: false,
      automatic,
      handle: null,
      buffer: Buffer.alloc(0),
      lastFrame: null,
      producerStartedAt: Date.now(),
      producerLastFrameAt: null,
      state: 'starting',
      reconnectAttempt: 0,
      stopped: false,
    };
    entry.output.on('drain', () => {
      entry.outputBackpressured = false;
    });
    this.activeStreams.set(entry.key, entry);
    this.sessionsChanged();
    this.startStreamProducer(entry, device);
    entry.watchdogTimer = setInterval(
      () => this.checkStreamHealth(entry),
      this.options.streamWatchdogIntervalMs,
    );

    return {
      stream: entry.output,
      device,
      stop: () => this.stopStreamEntry(entry),
    };
  }

  getStreamFrame(deviceId: string): Buffer | null {
    const entry = this.findActiveStream(deviceId);
    if (!entry || !this.hasFreshStreamFrame(entry)) return null;
    return entry.lastFrame?.data ?? null;
  }

  addStreamFrameListener(deviceId: string, listener: (frame: Buffer) => void): () => void {
    const entry = this.findActiveStream(deviceId);
    if (!entry) return () => {};
    entry.output.on('data', listener);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.output.off('data', listener);
      if (entry.automatic && entry.output.listenerCount('data') === 0) this.stopStreamEntry(entry);
    };
  }

  isStreamActive(deviceId: string): boolean {
    return Boolean(this.findActiveStream(deviceId));
  }

  getStreamStatus(deviceId?: string): VideoStreamStatus {
    const entry = deviceId
      ? this.findActiveStream(deviceId)
      : this.activeStreams.values().next().value as ActiveStreamEntry | undefined;
    if (!entry) {
      return {
        active: false,
        state: 'inactive',
        deviceId,
      };
    }

    const now = Date.now();
    return {
      active: true, sessionId: entry.sessionId,
      ...(entry.options.width !== undefined ? { width: entry.options.width, height: entry.options.height } : {}),
      state: entry.state,
      deviceId: entry.key,
      deviceName: entry.currentDevice.name,
      currentDeviceId: entry.currentDevice.id,
      lastFrameAt: entry.lastFrame?.timestamp,
      lastFrameAgeMs: entry.lastFrame ? Math.max(0, now - entry.lastFrame.receivedAt) : undefined,
      reconnectAttempt: entry.reconnectAttempt,
      nextRetryAt: entry.nextRetryAt ? new Date(entry.nextRetryAt).toISOString() : undefined,
      message: entry.lastError,
    };
  }

  stopStream(deviceId: string): boolean {
    const stream = this.findActiveStream(deviceId);
    if (!stream) return false;
    this.stopStreamEntry(stream);
    return true;
  }

  stopAllStreams(): void {
    for (const entry of Array.from(this.activeStreams.values())) {
      this.stopStreamEntry(entry);
    }
  }

  private findActiveStream(deviceId: string): ActiveStreamEntry | undefined {
    return this.activeStreams.get(deviceId) ?? Array.from(this.activeStreams.values()).find((entry) => (
      entry.device.id === deviceId || entry.currentDevice.id === deviceId
    ));
  }

  private startStreamProducer(entry: ActiveStreamEntry, device: VideoDevice): void {
    if (entry.stopped) return;

    let handle: VideoStreamHandle;
    try {
      handle = this.backend.createStream(device, entry.options);
    } catch (err) {
      this.scheduleStreamReconnect(entry, errorMessage(err));
      return;
    }

    entry.handle = handle;
    entry.currentDevice = device;
    entry.buffer = Buffer.alloc(0);
    entry.producerStartedAt = Date.now();
    entry.producerLastFrameAt = null;
    entry.state = entry.lastFrame ? 'reconnecting' : 'starting';
    entry.nextRetryAt = undefined;
    entry.backendError = undefined;

    handle.process.stderr?.on('data', (chunk: Buffer | string) => {
      const next = `${entry.backendError ?? ''}${chunk.toString()}`;
      entry.backendError = next.slice(-MAX_STREAM_ERROR_LENGTH).trim();
    });

    handle.stream.on('data', (chunk: Buffer) => {
      if (entry.stopped || entry.handle !== handle) return;
      this.consumeStreamChunk(entry, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    const fail = (message: string) => {
      if (entry.stopped || entry.handle !== handle) return;
      entry.handle = null;
      safeStop(handle);
      this.scheduleStreamReconnect(entry, withBackendError(message, entry.backendError));
    };

    handle.stream.once('error', (err) => fail(`Video stream error: ${errorMessage(err)}`));
    handle.stream.once('end', () => fail('Video stream ended'));
    handle.process.once('error', (err) => fail(`FFmpeg process error: ${errorMessage(err)}`));
    handle.process.once('close', (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
      fail(`FFmpeg process exited with ${detail}`);
    });
  }

  private consumeStreamChunk(entry: ActiveStreamEntry, chunk: Buffer): void {
    entry.buffer = Buffer.concat([entry.buffer, chunk]);
    let soiIndex = entry.buffer.indexOf(JPEG_SOI);

    while (soiIndex >= 0) {
      const eoiIndex = entry.buffer.indexOf(JPEG_EOI, soiIndex + JPEG_SOI.length);
      if (eoiIndex < 0) break;

      const receivedAt = Date.now();
      const data = Buffer.from(entry.buffer.subarray(soiIndex, eoiIndex + JPEG_EOI.length));
      entry.lastFrame = {
        data,
        timestamp: new Date(receivedAt).toISOString(),
        receivedAt,
      };
      entry.producerLastFrameAt = receivedAt;
      entry.state = 'live';
      entry.reconnectAttempt = 0;
      entry.lastError = undefined;
      entry.nextRetryAt = undefined;

      if (!entry.outputBackpressured && !entry.output.destroyed) {
        entry.outputBackpressured = !entry.output.write(data);
      }

      entry.buffer = entry.buffer.subarray(eoiIndex + JPEG_EOI.length);
      soiIndex = entry.buffer.indexOf(JPEG_SOI);
    }

    if (entry.buffer.length > MAX_STREAM_BUFFER_BYTES) {
      const lastSoiIndex = entry.buffer.lastIndexOf(JPEG_SOI);
      entry.buffer = lastSoiIndex >= 0
        ? entry.buffer.subarray(lastSoiIndex)
        : entry.buffer.subarray(-1);
    }
  }

  private checkStreamHealth(entry: ActiveStreamEntry): void {
    if (entry.stopped || !entry.handle) return;
    const now = Date.now();
    const referenceTime = entry.producerLastFrameAt ?? entry.producerStartedAt;
    const timeoutMs = entry.producerLastFrameAt
      ? this.options.streamStaleTimeoutMs
      : this.options.streamStartTimeoutMs;
    if (now - referenceTime <= timeoutMs) return;

    const handle = entry.handle;
    entry.handle = null;
    safeStop(handle);
    const reason = entry.producerLastFrameAt
      ? `Video stream stalled for more than ${timeoutMs}ms`
      : `Video stream produced no frame within ${timeoutMs}ms`;
    this.scheduleStreamReconnect(entry, withBackendError(reason, entry.backendError));
  }

  private scheduleStreamReconnect(entry: ActiveStreamEntry, message: string): void {
    if (entry.stopped || entry.reconnectTimer) return;

    entry.state = 'reconnecting';
    entry.lastError = message;
    entry.reconnectAttempt += 1;
    const delays = this.options.streamReconnectDelaysMs;
    const delayMs = delays[Math.min(entry.reconnectAttempt - 1, delays.length - 1)];
    entry.nextRetryAt = Date.now() + delayMs;
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = undefined;
      entry.nextRetryAt = undefined;
      void this.reconnectStream(entry);
    }, delayMs);
  }

  private async reconnectStream(entry: ActiveStreamEntry): Promise<void> {
    if (entry.stopped) return;

    try {
      const devices = await this.listDevices();
      if (entry.stopped) return;
      const device = selectReconnectDevice(devices, entry.currentDevice, entry.device);
      this.startStreamProducer(entry, device);
    } catch (err) {
      this.scheduleStreamReconnect(entry, `Unable to reconnect video device: ${errorMessage(err)}`);
    }
  }

  private hasFreshStreamFrame(entry: ActiveStreamEntry): boolean {
    return Boolean(
      entry.state === 'live' &&
      entry.lastFrame &&
      Date.now() - entry.lastFrame.receivedAt <= this.options.streamStaleTimeoutMs,
    );
  }

  private stopStreamEntry(entry: ActiveStreamEntry): void {
    if (entry.stopped) return;
    entry.stopped = true;
    if (entry.watchdogTimer) clearInterval(entry.watchdogTimer);
    if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
    entry.watchdogTimer = undefined;
    entry.reconnectTimer = undefined;
    entry.nextRetryAt = undefined;

    const handle = entry.handle;
    entry.handle = null;
    if (handle) safeStop(handle);
    if (this.activeStreams.get(entry.key) === entry) {
      this.activeStreams.delete(entry.key);
      this.sessionsChanged();
    }
    if (!entry.output.destroyed) entry.output.end();
  }

  async regionDigest(bytes: Buffer, region: VideoRegion) {
    if (!this.backend.processFrame) throw new DeviceError('UNAVAILABLE', '采集后端不支持区域比较。');
    const dir = await mkdtemp(join(this.capturesDir, 'compare-'));
    try {
      const path = join(dir, 'area.png');
      await this.backend.processFrame(bytes, path, { region, format: 'png', quality: 90, timeoutMs: 5000 });
      return createHash('sha256').update(await readFile(path)).digest('hex');
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  /** 供 Agent 回读，避免轮询在现场留下大量截图。 */
  async sample(deviceId: string) {
    await mkdir(this.capturesDir, { recursive: true });
    const dir = await mkdtemp(join(this.capturesDir, 'sample-'));
    try {
      const capture = await this.captureFrame({ deviceId, format: 'png' }, true, dir);
      if (capture.bytes > 16 * 1024 * 1024) throw new DeviceError('PAYLOAD_TOO_LARGE', '采集画面超过 16 MiB。', 413);
      return { capture, bytes: await readFile(capture.filePath) };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  async captureFrame(
    request: VideoCaptureRequest = {}, exact = false, directory = this.capturesDir,
  ): Promise<VideoCaptureRecord> {
    const run = async () => this.captureFrameUnlocked(request, exact, directory);
    const next = this.captureQueue.then(run, run);
    this.captureQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async captureFrameUnlocked(
    request: VideoCaptureRequest, exact: boolean, directory: string,
  ): Promise<VideoCaptureRecord> {
    const startedAt = Date.now();
    const knownDevice = request.deviceId ? this.knownDevices.get(request.deviceId) : undefined;
    const devices = await this.listDevices();
    // 限权抓帧不继承普通预览的按名称回退逻辑，避免同型号设备串台。
    if (exact && (!request.deviceId || devices.filter(d => d.id === request.deviceId).length !== 1))
      throw new DeviceError('UNAVAILABLE', '授权采集源缺失或不唯一。', 503);
    const device = selectDevice(devices, request.deviceId, exact ? undefined : knownDevice);
    const format = normalizeFormat(request.format);
    const quality = normalizeQuality(request.quality);
    const timeoutMs = normalizeTimeout(request.timeoutMs);
    const width = normalizeDimension(request.width, 'width');
    const height = normalizeDimension(request.height, 'height');
    const region = normalizeRegion(request.region);
    const resizeWidth = normalizeDimension(request.resizeWidth, 'resizeWidth');
    const resizeHeight = normalizeDimension(request.resizeHeight, 'resizeHeight');
    const extension = format === 'png' ? 'png' : 'jpg';
    const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
    const captureId = createCaptureId();
    const fileName = `${captureId}.${extension}`;
    const filePath = join(directory, fileName);

    if ((width && !height) || (!width && height)) {
      throw new Error('width and height must be provided together');
    }

    await mkdir(this.capturesDir, { recursive: true });

    let source: VideoCaptureRecord['source'] = 'device';
    let frameTimestamp = new Date().toISOString();
    const activeStream = request.deviceId
      ? this.findActiveStream(request.deviceId)
      : this.findActiveStream(device.id);
    if (activeStream) {
      if (exact && activeStream.currentDevice.id !== device.id) throw new DeviceError('UNAVAILABLE', '采集源已改变。', 503);
      const frame = activeStream.lastFrame;
      if (!frame || frame.data.length === 0 || !this.hasFreshStreamFrame(activeStream)) {
        throw new Error(`Live stream is ${activeStream.state}; no fresh frame is available`);
      }
      source = 'stream';
      frameTimestamp = frame.timestamp;
      if (needsStreamFrameTransform({ format, quality, region, resizeWidth, resizeHeight })) {
        if (!this.backend.processFrame) {
          throw new Error('Current video backend does not support transforming live stream frames');
        }
        await this.backend.processFrame(frame.data, filePath, {
          region,
          resizeWidth,
          resizeHeight,
          format,
          quality,
          timeoutMs,
        });
      } else {
        await writeFile(filePath, frame.data);
      }
    } else {
      await this.backend.captureFrame(device, filePath, {
        width,
        height,
        region,
        resizeWidth,
        resizeHeight,
        format,
        quality,
        timeoutMs,
      });
    }

    const fileStat = await stat(filePath);
    if (fileStat.size <= 0) {
      throw new Error(`Capture ${captureId} produced an empty image`);
    }

    const record: VideoCaptureRecord = {
      captureId,
      deviceId: device.id,
      deviceName: device.name,
      backend: device.backend,
      fileName,
      filePath,
      mimeType,
      bytes: fileStat.size,
      width,
      height,
      region,
      resizeWidth,
      resizeHeight,
      actualWidth: inferActualWidth({ width, region, resizeWidth }),
      actualHeight: inferActualHeight({ height, region, resizeHeight }),
      elapsedMs: Date.now() - startedAt,
      frameTimestamp,
      source,
      createdAt: new Date().toISOString(),
    };
    return record;
  }
}

function selectDevice(
  devices: VideoDevice[],
  deviceId?: string,
  knownDevice?: VideoDevice,
): VideoDevice {
  if (devices.length === 0) {
    throw new Error('No video capture devices found');
  }
  if (!deviceId) return devices[0];
  const device = devices.find((candidate) => candidate.id === deviceId) ?? (
    knownDevice ? findMatchingDevice(devices, knownDevice) : undefined
  );
  if (!device) {
    throw new Error(`Video device ${deviceId} was not found`);
  }
  return device;
}

function selectReconnectDevice(
  devices: VideoDevice[],
  currentDevice: VideoDevice,
  originalDevice: VideoDevice,
): VideoDevice {
  if (devices.length === 0) {
    throw new Error('No video capture devices found');
  }
  const device = findMatchingDevice(devices, currentDevice) ?? findMatchingDevice(devices, originalDevice);
  if (!device) {
    throw new Error(`Video device ${originalDevice.name} was not found`);
  }
  return device;
}

function findMatchingDevice(devices: VideoDevice[], target: VideoDevice): VideoDevice | undefined {
  return devices.find((candidate) => candidate.id === target.id) ??
    (target.alternativeName
      ? devices.find((candidate) => candidate.alternativeName === target.alternativeName)
      : undefined) ??
    devices.find((candidate) => candidate.name === target.name);
}

function normalizeFormat(format: VideoCaptureFormat | undefined): VideoCaptureFormat {
  if (!format) return 'jpg';
  if (format !== 'jpg' && format !== 'png') {
    throw new Error('format must be jpg or png');
  }
  return format;
}

function normalizeQuality(quality: number | undefined): number {
  if (quality === undefined) return DEFAULT_QUALITY;
  if (!Number.isFinite(quality) || quality < 1 || quality > 100) {
    throw new Error('quality must be a number from 1 to 100');
  }
  return Math.round(quality);
}

function normalizeTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) {
    throw new Error('timeoutMs must be between 100 and 60000');
  }
  return Math.round(timeoutMs);
}

function normalizeDimension(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value <= 0 || value > 8192) {
    throw new Error(`${name} must be a positive number up to 8192`);
  }
  return Math.round(value);
}

function normalizeRegion(region: VideoRegion | undefined): VideoRegion | undefined {
  if (!region) return undefined;
  return {
    x: normalizeRegionCoordinate(region.x, 'region.x'),
    y: normalizeRegionCoordinate(region.y, 'region.y'),
    w: normalizeRegionSize(region.w, 'region.w'),
    h: normalizeRegionSize(region.h, 'region.h'),
  };
}

function normalizeRegionCoordinate(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 8192) {
    throw new Error(`${name} must be a number from 0 to 8192`);
  }
  return Math.round(value);
}

function normalizeRegionSize(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0 || value > 8192) {
    throw new Error(`${name} must be a positive number up to 8192`);
  }
  return Math.round(value);
}

function needsStreamFrameTransform(input: {
  format: VideoCaptureFormat;
  quality: number;
  region?: VideoRegion;
  resizeWidth?: number;
  resizeHeight?: number;
}): boolean {
  return (
    input.format !== 'jpg' ||
    input.quality !== DEFAULT_QUALITY ||
    Boolean(input.region) ||
    input.resizeWidth !== undefined ||
    input.resizeHeight !== undefined
  );
}

function inferActualWidth(input: {
  width?: number;
  region?: VideoRegion;
  resizeWidth?: number;
}): number | undefined {
  return input.resizeWidth ?? input.region?.w ?? input.width;
}

function inferActualHeight(input: {
  height?: number;
  region?: VideoRegion;
  resizeHeight?: number;
}): number | undefined {
  return input.resizeHeight ?? input.region?.h ?? input.height;
}

function normalizeStreamOptions(options: VideoStreamOptions): VideoStreamOptions {
  return {
    ...options,
    fps: normalizeStreamNumber(options.fps, DEFAULT_STREAM_FPS, 1, 30, 'fps'),
    quality: normalizeStreamNumber(options.quality, DEFAULT_STREAM_QUALITY, 2, 31, 'quality'),
  };
}

function normalizeManagerOptions(options: VideoManagerOptions): NormalizedVideoManagerOptions {
  const reconnectDelays = options.streamReconnectDelaysMs?.filter((value) => (
    Number.isFinite(value) && value >= 0
  ));
  return {
    streamStartTimeoutMs: normalizePositiveInteger(
      options.streamStartTimeoutMs,
      DEFAULT_STREAM_START_TIMEOUT_MS,
    ),
    streamStaleTimeoutMs: normalizePositiveInteger(
      options.streamStaleTimeoutMs,
      DEFAULT_STREAM_STALE_TIMEOUT_MS,
    ),
    streamWatchdogIntervalMs: normalizePositiveInteger(
      options.streamWatchdogIntervalMs,
      DEFAULT_STREAM_WATCHDOG_INTERVAL_MS,
    ),
    streamReconnectDelaysMs: reconnectDelays && reconnectDelays.length > 0
      ? reconnectDelays.map((value) => Math.round(value))
      : DEFAULT_STREAM_RECONNECT_DELAYS_MS,
  };
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.round(value);
}

function normalizeStreamNumber(
  value: number | undefined,
  defaultValue: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === undefined) return defaultValue;
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

function createCaptureId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `cap_${stamp}_${randomUUID().slice(0, 8)}`;
}

function safeStop(handle: VideoStreamHandle): void {
  try { handle.stop(); } catch {}
}

function withBackendError(message: string, backendError: string | undefined): string {
  return backendError ? `${message}: ${backendError}` : message;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
