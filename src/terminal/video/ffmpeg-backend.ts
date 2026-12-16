import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import type {
  VideoBackend,
  VideoBackendCaptureOptions,
  VideoDevice,
  VideoImageTransformOptions,
  VideoRegion,
  VideoStreamHandle,
  VideoStreamOptions,
} from './types.js';

interface ProcessResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

function inputName(device: VideoDevice): string {
  if (device.backend === 'ffmpeg-v4l2') {
    if (!device.alternativeName) throw new Error('Missing V4L2 device path');
    return device.alternativeName;
  }
  return 'video=' + (device.alternativeName || device.name);
}

abstract class FfmpegVideoBackend implements VideoBackend {
  constructor(protected readonly ffmpegPath: string = resolveFfmpegPath()) {}

  abstract listDevices(): Promise<VideoDevice[]>;

  async captureFrame(
    device: VideoDevice,
    outputPath: string,
    options: VideoBackendCaptureOptions,
  ): Promise<void> {
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      device.backend === 'ffmpeg-v4l2' ? 'v4l2' : 'dshow',
    ];

    if (options.width && options.height) {
      args.push('-video_size', `${options.width}x${options.height}`);
    }

    args.push('-i', inputName(device));

    const filters = formatVideoFilters(options);
    if (filters) {
      args.push('-vf', filters);
    }

    args.push('-frames:v', '1');

    if (options.format === 'jpg') {
      args.push('-q:v', String(toJpegQscale(options.quality)));
    }

    args.push(outputPath);

    const result = await runProcess(this.ffmpegPath, args, options.timeoutMs);
    if (result.timedOut) {
      throw new Error(`FFmpeg timed out after ${options.timeoutMs}ms while capturing ${device.name}`);
    }
    if (result.code !== 0) {
      throw new Error(formatFfmpegError(`Unable to capture frame from ${device.name}`, result));
    }
  }

  async processFrame(
    input: Buffer,
    outputPath: string,
    options: VideoImageTransformOptions,
  ): Promise<void> {
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
    ];

    const filters = formatVideoFilters(options);
    if (filters) {
      args.push('-vf', filters);
    }

    args.push('-frames:v', '1');

    if (options.format === 'jpg') {
      args.push('-q:v', String(toJpegQscale(options.quality)));
    }

    args.push(outputPath);

    const result = await runProcess(this.ffmpegPath, args, options.timeoutMs, input);
    if (result.timedOut) {
      throw new Error(`FFmpeg timed out after ${options.timeoutMs}ms while processing a stream frame`);
    }
    if (result.code !== 0) {
      throw new Error(formatFfmpegError('Unable to process stream frame', result));
    }
  }

  createStream(device: VideoDevice, options: VideoStreamOptions = {}): VideoStreamHandle {
    const fps = options.fps ?? 30;
    const quality = options.quality ?? 8;
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      // 限制实时采集积压，并减少启动时的探测等待。
      '-rtbufsize', '16M',
      '-fflags', 'nobuffer',
      '-probesize', '32',
      '-fpsprobesize', '0',
      '-f', device.backend === 'ffmpeg-v4l2' ? 'v4l2' : 'dshow',
    ];

    if (options.width && options.height) {
      args.push('-video_size', `${options.width}x${options.height}`);
    }

    args.push(
      '-i', inputName(device),
      '-f', 'mjpeg',
      // 使用帧内并行，避免多帧编码队列增加预览延迟。
      '-thread_type:v', 'slice',
      '-q:v', String(quality),
      // 按时间桶限帧，不等待下一帧或复制旧帧补足恒定帧率。
      // 限帧后按帧序号重建 PTS，并统一编码时基，避免设备时间戳抖动造成重复 PTS。
      '-vf', `select='isnan(prev_selected_t)+gt(floor(t*${fps}),floor(prev_selected_t*${fps}))',settb=1/${fps},setpts=N`,
      '-enc_time_base:v', `1:${fps}`,
      '-fps_mode', 'passthrough',
      '-flush_packets', '1',
      'pipe:1',
    );

    const child = spawn(this.ffmpegPath, args, { windowsHide: true });
    child.on('error', () => {
      child.stdout.destroy();
    });
    const stop = () => {
      try { child.kill(); } catch {}
    };

    return { stream: child.stdout, process: child, stop };
  }
}

export class FfmpegDshowVideoBackend extends FfmpegVideoBackend {
  async listDevices(): Promise<VideoDevice[]> {
    const result = await runProcess(this.ffmpegPath, [
      '-hide_banner',
      '-list_devices',
      'true',
      '-f',
      'dshow',
      '-i',
      'dummy',
    ], 5000);

    const output = `${result.stderr}\n${result.stdout}`;
    const devices = parseDshowVideoDevices(output);
    if (devices.length > 0 || output.includes('DirectShow video devices')) {
      return devices;
    }

    throw new Error(formatFfmpegError('Unable to list DirectShow video devices', result));
  }
}

/** 从设备目录枚举，优先采用 udev 的稳定设备链接。只把枚举结果传给 FFmpeg。 */
export class FfmpegV4l2VideoBackend extends FfmpegVideoBackend {
  constructor(ffmpegPath?: string, private readonly dev = '/dev', private readonly sys = '/sys/class/video4linux') {
    super(ffmpegPath);
  }
  async listDevices(): Promise<VideoDevice[]> {
    const paths = new Map<string, string>();
    for (const folder of ['by-id', 'by-path']) {
      const base = join(this.dev, 'v4l', folder);
      for (const entry of (await readdir(base).catch(() => [] as string[])).sort()) {
        const link = join(base, entry);
        const node = await realpath(link).catch(() => undefined);
        if (node && !paths.has(node)) paths.set(node, link);
      }
    }
    const nodes = (await readdir(this.dev)).filter(name => /^video[0-9]+$/.test(name)).sort();
    return Promise.all(nodes.map(async node => {
      const path = join(this.dev, node);
      const source = paths.get(path) ?? path;
      const name = (await readFile(join(this.sys, node, 'name'), 'utf8').catch(() => '')).trim();
      const id = 'v4l2:' + createHash('sha256').update(source).digest('hex').slice(0, 24);
      return { backend: 'ffmpeg-v4l2' as const, name: name ? name + ' (' + node + ')' : node, id, alternativeName: source };
    }));
  }
}

function formatVideoFilters(options: {
  region?: VideoRegion;
  resizeWidth?: number;
  resizeHeight?: number;
}): string | undefined {
  const filters: string[] = [];
  if (options.region) {
    filters.push(`crop=${options.region.w}:${options.region.h}:${options.region.x}:${options.region.y}`);
  }
  if (options.resizeWidth || options.resizeHeight) {
    filters.push(`scale=${options.resizeWidth ?? -1}:${options.resizeHeight ?? -1}`);
  }
  return filters.length > 0 ? filters.join(',') : undefined;
}

function resolveFfmpegPath(): string {
  if (process.env.ENDLESS_TERMINAL_FFMPEG_PATH) {
    return process.env.ENDLESS_TERMINAL_FFMPEG_PATH;
  }

  try {
    const require = createRequire(import.meta.url);
    const bundledPath = require('ffmpeg-static');
    if (typeof bundledPath === 'string' && bundledPath) return resolveAsarUnpackedPath(bundledPath);
  } catch {
    // 使用系统 PATH 中的 ffmpeg 作为最后回退。
  }

  return 'ffmpeg';
}

function resolveAsarUnpackedPath(filePath: string): string {
  if (!filePath.includes('app.asar')) return filePath;

  const unpackedPath = filePath.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpackedPath) ? unpackedPath : filePath;
}

export function parseDshowVideoDevices(output: string): VideoDevice[] {
  const devices: VideoDevice[] = [];
  let section: 'video' | 'audio' | null = null;
  let lastVideoIndex = -1;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.includes('DirectShow video devices')) {
      section = 'video';
      continue;
    }
    if (line.includes('DirectShow audio devices')) {
      section = 'audio';
      lastVideoIndex = -1;
      continue;
    }

    const alternative = line.match(/Alternative name\s+"([^"]+)"/);
    if (alternative && lastVideoIndex >= 0) {
      devices[lastVideoIndex] = {
        ...devices[lastVideoIndex],
        alternativeName: alternative[1],
        id: createDshowDeviceId(devices[lastVideoIndex].name, alternative[1]),
      };
      continue;
    }

    const typedName = line.match(/"([^"]+)"\s+\(([^)]+)\)/);
    if (typedName && typedName[2] !== 'video') {
      lastVideoIndex = -1;
      continue;
    }
    if (!typedName && section !== 'video') continue;

    const name = typedName || line.match(/"([^"]+)"/);
    if (!name) continue;

    devices.push({
      id: createDshowDeviceId(name[1]),
      name: name[1],
      backend: 'ffmpeg-dshow',
    });
    lastVideoIndex = devices.length - 1;
  }

  return devices;
}

function createDshowDeviceId(name: string, alternativeName = ''): string {
  const hash = createHash('sha256').update(`${name}\n${alternativeName}`).digest('hex').slice(0, 12);
  return `dshow:${hash}`;
}

function toJpegQscale(quality: number): number {
  const bounded = Math.max(1, Math.min(100, Math.round(quality)));
  return Math.max(2, Math.min(31, Math.round(31 - (bounded / 100) * 29)));
}

function formatFfmpegError(prefix: string, result: ProcessResult): string {
  const details = (result.stderr || result.stdout).trim();
  if (result.timedOut) return `${prefix}: ffmpeg timed out`;
  if (!details) return `${prefix}: ffmpeg exited with code ${result.code ?? 'unknown'}`;
  return `${prefix}: ${details.split(/\r?\n/).slice(-8).join('\n')}`;
}

function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  input?: Buffer,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: input ? ['pipe', 'pipe', 'pipe'] : 'pipe' });
    const stdoutChunks: Buffer[] = [];
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });
    if (input && child.stdin) {
      child.stdin.end(input);
    }
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Unable to start ffmpeg. Set ENDLESS_TERMINAL_FFMPEG_PATH or add ffmpeg to PATH. ${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdoutBuffer = Buffer.concat(stdoutChunks);
      resolve({ stdout: stdoutBuffer.toString('utf-8'), stderr, code, timedOut });
    });
  });
}
