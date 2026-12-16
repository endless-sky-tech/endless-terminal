import { readFile } from 'node:fs/promises';
import { DeviceError } from '../../common/device/protocol.js';
import type { VideoManager } from '../video/manager.js';
import type { VideoCaptureRequest, VideoStreamOptions } from '../video/types.js';

/** 视频枚举、抓帧和持续流的 RPC 实现；帧字节通过 stream 二进制帧或 capture 结果交付。 */
export class VideoService {
  constructor(private readonly manager: VideoManager | undefined) {}

  require(): VideoManager {
    if (!this.manager) throw new DeviceError('UNAVAILABLE', '视频采集未配置。', 503);
    return this.manager;
  }

  async list(): Promise<{ devices: Awaited<ReturnType<VideoManager['listDevices']>> }> {
    return { devices: await this.require().listDevices() };
  }

  async capture(params: VideoCaptureRequest, exact = false): Promise<{ capture: Record<string, unknown> }> {
    const capture = await this.require().captureFrame(params, exact);
    const dataBase64 = (await readFile(capture.filePath)).toString('base64');
    const { filePath: _filePath, ...metadata } = capture;
    return { capture: { ...metadata, dataBase64 } };
  }

  async startStream(params: VideoStreamOptions & { deviceId?: string }): Promise<Record<string, unknown>> {
    const { deviceId, ...options } = params;
    const stream = await this.require().createStream(deviceId, options);
    return {
      device: stream.device,
      fps: options.fps ?? 30,
      quality: options.quality ?? 8,
      width: options.width,
      height: options.height,
      status: 'started',
    };
  }

  status(params: { deviceId?: string }): { stream: ReturnType<VideoManager['getStreamStatus']> } {
    return { stream: this.require().getStreamStatus(params.deviceId) };
  }

  stop(params: { deviceId: string }): { deviceId: string; stopped: boolean; status: string } {
    const stopped = this.require().stopStream(params.deviceId);
    return { deviceId: params.deviceId, stopped, status: stopped ? 'stopped' : 'not_found' };
  }
}
