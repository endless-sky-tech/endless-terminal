import type { Readable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';

export type VideoBackendName = 'ffmpeg-dshow' | 'ffmpeg-v4l2';

export interface VideoDevice {
  id: string;
  name: string;
  backend: VideoBackendName;
  alternativeName?: string;
}

export type VideoCaptureFormat = 'jpg' | 'png';

export interface VideoRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface VideoCaptureRequest {
  deviceId?: string;
  width?: number;
  height?: number;
  region?: VideoRegion;
  resizeWidth?: number;
  resizeHeight?: number;
  format?: VideoCaptureFormat;
  quality?: number;
  timeoutMs?: number;
}

export interface VideoCaptureRecord {
  captureId: string;
  deviceId: string;
  deviceName: string;
  backend: VideoBackendName;
  fileName: string;
  filePath: string;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  region?: VideoRegion;
  resizeWidth?: number;
  resizeHeight?: number;
  actualWidth?: number;
  actualHeight?: number;
  elapsedMs: number;
  frameTimestamp: string;
  source: 'device' | 'stream';
  createdAt: string;
}

export interface VideoBackendCaptureOptions {
  width?: number;
  height?: number;
  region?: VideoRegion;
  resizeWidth?: number;
  resizeHeight?: number;
  format: VideoCaptureFormat;
  quality: number;
  timeoutMs: number;
}

export interface VideoImageTransformOptions {
  region?: VideoRegion;
  resizeWidth?: number;
  resizeHeight?: number;
  format: VideoCaptureFormat;
  quality: number;
  timeoutMs: number;
}

export interface VideoStreamOptions {
  fps?: number;
  quality?: number;
  width?: number;
  height?: number;
}

export interface VideoStreamHandle {
  stream: Readable;
  process: ChildProcess;
  stop: () => void;
}

export type VideoStreamState = 'inactive' | 'starting' | 'live' | 'reconnecting';

export interface VideoStreamStatus {
  sessionId?: string;
  width?: number;
  height?: number;
  active: boolean;
  state: VideoStreamState;
  deviceId?: string;
  deviceName?: string;
  currentDeviceId?: string;
  lastFrameAt?: string;
  lastFrameAgeMs?: number;
  reconnectAttempt?: number;
  nextRetryAt?: string;
  message?: string;
}

export interface ManagedVideoStreamHandle {
  // data 事件输出完整 JPEG 帧；RPC stream 持续消费，避免阻塞采集进程。
  stream: Readable;
  device: VideoDevice;
  stop: () => void;
}

export interface VideoBackend {
  listDevices(): Promise<VideoDevice[]>;
  captureFrame(
    device: VideoDevice,
    outputPath: string,
    options: VideoBackendCaptureOptions,
  ): Promise<void>;
  processFrame?(
    input: Buffer,
    outputPath: string,
    options: VideoImageTransformOptions,
  ): Promise<void>;
  createStream(device: VideoDevice, options: VideoStreamOptions): VideoStreamHandle;
}
