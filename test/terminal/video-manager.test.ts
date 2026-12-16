import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { VideoManager, type VideoManagerOptions } from '../../src/terminal/video/manager.js';
import type {
  VideoBackend,
  VideoBackendCaptureOptions,
  VideoDevice,
  VideoStreamHandle,
  VideoStreamOptions,
} from '../../src/terminal/video/types.js';
import type { ChildProcess } from 'node:child_process';

class MockVideoBackend implements VideoBackend {
  public devices: VideoDevice[] = [{
    id: 'camera-one',
    name: 'USB Capture',
    backend: 'ffmpeg-dshow',
  }];
  public readonly captures: Array<{
    device: VideoDevice;
    outputPath: string;
    options: VideoBackendCaptureOptions;
  }> = [];
  public readonly streams: Array<{
    device: VideoDevice;
    options: VideoStreamOptions;
    stream: PassThrough;
    process: EventEmitter;
    stop: ReturnType<typeof vi.fn>;
  }> = [];

  async listDevices(): Promise<VideoDevice[]> {
    return this.devices.map((device) => ({ ...device }));
  }

  async captureFrame(
    device: VideoDevice,
    outputPath: string,
    options: VideoBackendCaptureOptions,
  ): Promise<void> {
    this.captures.push({ device, outputPath, options });
    await writeFile(outputPath, Buffer.from('fake-image'));
  }

  createStream(device: VideoDevice, options: VideoStreamOptions): VideoStreamHandle {
    const stream = new PassThrough();
    const process = new EventEmitter() as ChildProcess;
    const stop = vi.fn(() => {
      stream.end();
      process.emit('close', 0, null);
    });
    this.streams.push({ device, options, stream, process, stop });
    return { stream, process, stop };
  }
}

describe('VideoManager', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createManager(options: VideoManagerOptions = {}) {
    const root = mkdtempSync(join(tmpdir(), 'endless-video-test-'));
    tempDirs.push(root);
    const backend = new MockVideoBackend();
    const manager = new VideoManager(join(root, 'captures'), backend, options);
    return { root, backend, manager };
  }

  it('限权抓帧拒绝同名替换和重复标识，未读取其他采集卡', async () => {
    const { manager, backend } = createManager();
    await manager.listDevices();
    const original = backend.devices[0];
    backend.devices = [{ ...original, id: 'replacement' }];
    await expect(manager.captureFrame({ deviceId: original.id }, true)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    backend.devices = [original, original];
    await expect(manager.captureFrame({ deviceId: original.id }, true)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(backend.captures).toHaveLength(0);
  });

  it('lists video devices through the backend', async () => {
    const { manager } = createManager();

    await expect(manager.listDevices()).resolves.toEqual([{
      id: 'camera-one',
      name: 'USB Capture',
      backend: 'ffmpeg-dshow',
    }]);
  });

  it('并发视频订阅共享采集，分辨率冲突不重启其他会话', async () => {
    const { backend, manager } = createManager();
    try {
      await Promise.all([
        manager.ensureStream('camera-one', { width: 1280, height: 720 }),
        manager.ensureStream('camera-one', { width: 1280, height: 720 }),
      ]);
      expect(backend.streams).toHaveLength(1);
      expect(backend.streams[0].options).toMatchObject({ width: 1280, height: 720 });
      await manager.ensureStream('camera-one');
      await expect(manager.ensureStream('camera-one', { width: 640, height: 480 })).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
      expect(backend.streams).toHaveLength(1);
      expect(backend.streams[0].stop).not.toHaveBeenCalled();
    } finally { manager.stopStream('camera-one'); }
  });

  it('关闭最后一个自动采集订阅才释放设备，显式采集仍保留', async () => {
    const { backend, manager } = createManager();
    try {
      await manager.ensureStream('camera-one');
      const first = manager.addStreamFrameListener('camera-one', () => {});
      const second = manager.addStreamFrameListener('camera-one', () => {});
      first(); first();
      expect(backend.streams[0].stop).not.toHaveBeenCalled();
      second();
      expect(backend.streams[0].stop).toHaveBeenCalledTimes(1);
      await manager.createStream('camera-one');
      manager.addStreamFrameListener('camera-one', () => {})();
      expect(manager.isStreamActive('camera-one')).toBe(true);
    } finally { manager.stopStream('camera-one'); }
  });

  it('采集截图并返回元数据，不创建审计日志', async () => {
    const { root, backend, manager } = createManager();

    const capture = await manager.captureFrame({
      deviceId: 'camera-one',
      width: 1280,
      height: 720,
      region: { x: 10, y: 20, w: 320, h: 180 },
      resizeWidth: 160,
      resizeHeight: 90,
      quality: 80,
    });

    expect(capture).toMatchObject({
      deviceId: 'camera-one',
      deviceName: 'USB Capture',
      mimeType: 'image/jpeg',
      bytes: 10,
      width: 1280,
      height: 720,
      region: { x: 10, y: 20, w: 320, h: 180 },
      resizeWidth: 160,
      resizeHeight: 90,
      actualWidth: 160,
      actualHeight: 90,
      source: 'device',
    });
    expect(capture.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(capture.frameTimestamp).toEqual(expect.any(String));
    expect(readFileSync(capture.filePath, 'utf-8')).toBe('fake-image');
    // 采集记录不再暴露服务端 REST 地址；字节由 RPC 结果交付。
    expect(capture).not.toHaveProperty('url');
    expect(backend.captures[0].options).toMatchObject({
      format: 'jpg',
      quality: 80,
      region: { x: 10, y: 20, w: 320, h: 180 },
      resizeWidth: 160,
      resizeHeight: 90,
    });

    expect(existsSync(join(root, 'logs'))).toBe(false);
  });

  it('requires width and height together', async () => {
    const { manager } = createManager();

    await expect(manager.captureFrame({ width: 1280 })).rejects.toThrow('width and height');
  });

  it('creates streams without a prior device listing and replaces an active stream per device', async () => {
    const { backend, manager } = createManager();

    const first = await manager.createStream('camera-one', { fps: 60, quality: 99 });
    expect(manager.isStreamActive('camera-one')).toBe(true);
    expect(backend.streams[0].options).toMatchObject({ fps: 30, quality: 31 });

    const second = await manager.createStream('camera-one');
    expect(backend.streams[1].options).toMatchObject({ fps: 30, quality: 8 });
    expect(backend.streams[0].stop).toHaveBeenCalledTimes(1);
    expect(manager.isStreamActive('camera-one')).toBe(true);

    first.stop();
    expect(manager.isStreamActive('camera-one')).toBe(true);

    second.stop();
    expect(manager.isStreamActive('camera-one')).toBe(false);
  });

  it('将拆分的 JPEG 数据重组为完整帧并保留输出帧边界', async () => {
    const { backend, manager } = createManager();
    const handle = await manager.createStream('camera-one');
    try {
      const first = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
      const second = Buffer.from([0xff, 0xd8, 0x02, 0xff, 0xd9]);
      backend.streams[0].stream.write(first.subarray(0, 1));
      backend.streams[0].stream.write(Buffer.concat([first.subarray(1), second]));
      expect(handle.stream.read()).toEqual(first);
      expect(manager.getStreamFrame('camera-one')).toEqual(second);
    } finally {
      handle.stop();
    }
  });

  it('re-enumerates and reconnects a stream after frames become stale', async () => {
    vi.useFakeTimers();
    const { backend, manager } = createManager({
      streamStartTimeoutMs: 500,
      streamStaleTimeoutMs: 30,
      streamWatchdogIntervalMs: 5,
      streamReconnectDelaysMs: [1],
    });
    const delivered: Buffer[] = [];
    const handle = await manager.createStream('camera-one');
    handle.stream.on('data', (frame: Buffer) => delivered.push(Buffer.from(frame)));

    const beforeRestart = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
    backend.streams[0].stream.write(beforeRestart);
    expect(manager.getStreamStatus('camera-one')).toMatchObject({ state: 'live', reconnectAttempt: 0 });
    expect(manager.getStreamFrame('camera-one')).toEqual(beforeRestart);

    backend.devices = [];
    await vi.advanceTimersByTimeAsync(40);
    expect(backend.streams[0].stop).toHaveBeenCalledTimes(1);
    expect(manager.getStreamStatus('camera-one')).toMatchObject({ active: true, state: 'reconnecting' });
    expect(manager.getStreamFrame('camera-one')).toBeNull();

    backend.devices = [{
      id: 'camera-after-restart',
      name: 'USB Capture',
      backend: 'ffmpeg-dshow',
    }];
    await vi.advanceTimersByTimeAsync(5);
    expect(backend.streams).toHaveLength(2);

    expect(manager.getStreamStatus('camera-one')).toMatchObject({
      active: true,
      state: 'reconnecting',
      currentDeviceId: 'camera-after-restart',
    });
    await expect(manager.captureFrame({ deviceId: 'camera-one' })).rejects.toThrow('no fresh frame');

    const afterRestart = Buffer.from([0xff, 0xd8, 0x02, 0xff, 0xd9]);
    backend.streams[1].stream.write(afterRestart);
    expect(manager.getStreamStatus('camera-one').state).toBe('live');

    expect(manager.getStreamFrame('camera-one')).toEqual(afterRestart);
    expect(delivered.at(-1)).toEqual(afterRestart);
    handle.stop();
    expect(manager.getStreamStatus('camera-one')).toMatchObject({ active: false, state: 'inactive' });
  });
});
