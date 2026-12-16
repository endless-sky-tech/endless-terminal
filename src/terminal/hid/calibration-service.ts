import type { SerialManager } from '../serial/manager.js';
import type { VideoManager } from '../video/manager.js';
import type { AppConfigStore } from '../config/store.js';
import { createMouseAbsolutePacket, packetToHex } from './ch9329.js';
import { DEFAULT_HID_CALIBRATION_POINTS, fitMouseAbsoluteDimensions, type CalibrationPoint } from './calibration.js';
import { detectMousePointerInImage } from '../video/pointer-detector.js';
import { DeviceError } from '../../common/device/protocol.js';

const DEFAULT_CALIBRATION_WIDTH = 1920;
const DEFAULT_CALIBRATION_HEIGHT = 1080;
const DEFAULT_SETTLE_MS = 600;

export async function getHidCalibrationStatus(configStore: AppConfigStore): Promise<Record<string, unknown>> {
  const [hid, calibration] = await Promise.all([configStore.readHidConfig(), configStore.readCalibrationConfig()]);
  return {
    status: calibration.hidMouse?.status ?? (hid.mouse.absoluteWidth && hid.mouse.absoluteHeight ? 'configured' : 'unknown'),
    hidMouse: { port: hid.mouse.port, baudRate: hid.mouse.baudRate, absoluteWidth: hid.mouse.absoluteWidth, absoluteHeight: hid.mouse.absoluteHeight },
    profile: calibration.hidMouse,
  };
}

export async function runHidCalibration(
  manager: SerialManager,
  videoManager: VideoManager,
  configStore: AppConfigStore,
  input: { videoDeviceId?: string; width?: number; height?: number; settleMs?: number },
  actor = 'unknown',
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  throwIfAborted(signal);
  const width = positiveNumberOrDefault(input.width, DEFAULT_CALIBRATION_WIDTH);
  const height = positiveNumberOrDefault(input.height, DEFAULT_CALIBRATION_HEIGHT);
  const settleMs = Math.max(100, Math.min(3000, positiveNumberOrDefault(input.settleMs, DEFAULT_SETTLE_MS)));
  const videoDeviceId = input.videoDeviceId;
  const hid = await configStore.readHidConfig();
  if (!hid.mouse.port) throw new Error('HID mouse port is not configured');
  const session = await manager.connect({ port: hid.mouse.port, baudRate: hid.mouse.baudRate });
  const samples: CalibrationPoint[] = [];
  const captures: Array<Record<string, unknown>> = [];
  for (const absolute of DEFAULT_HID_CALIBRATION_POINTS) {
    throwIfAborted(signal);
    await session.writeBytes(createMouseAbsolutePacket(absolute));
    await sleep(settleMs, signal);
    const expected = { x: Math.round((absolute.x * width) / (hid.mouse.absoluteWidth ?? 4096)), y: Math.round((absolute.y * height) / (hid.mouse.absoluteHeight ?? 4096)) };
    const capture = await videoManager.captureFrame({ deviceId: videoDeviceId, width, height, format: 'png', timeoutMs: 10000 });
    throwIfAborted(signal);
    const observed = await detectMousePointerInImage({ filePath: capture.filePath, width, height, expected });
    throwIfAborted(signal);
    samples.push({ absolute, observed: { x: observed.x, y: observed.y } });
    captures.push({ captureId: capture.captureId, filePath: capture.filePath, absolute, packet: packetToHex(createMouseAbsolutePacket(absolute)), observed });
  }
  const fit = fitMouseAbsoluteDimensions(samples, { width, height });
  throwIfAborted(signal);
  await configStore.writeHidConfig({ ...hid, mouse: { ...hid.mouse, absoluteWidth: fit.absoluteWidth, absoluteHeight: fit.absoluteHeight } });
  const profile = { status: 'calibrated' as const, updatedAt: new Date().toISOString(), videoDeviceId, screenWidth: width, screenHeight: height, absoluteWidth: fit.absoluteWidth, absoluteHeight: fit.absoluteHeight, meanErrorPx: fit.meanErrorPx, maxErrorPx: fit.maxErrorPx };
  await configStore.writeHidMouseCalibration(profile);
  return { status: 'calibrated', profile, fit, captures };
}

function positiveNumberOrDefault(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DeviceError('OPERATION_CANCELLED', 'HID calibration cancelled.', 499);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new DeviceError('OPERATION_CANCELLED', 'HID calibration cancelled.', 499));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
