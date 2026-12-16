import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { FfmpegV4l2VideoBackend, FfmpegDshowVideoBackend, parseDshowVideoDevices } from '../../src/terminal/video/ffmpeg-backend.js';

describe('FfmpegDshowVideoBackend', () => {
  it('parses typed DirectShow device output from ffmpeg-static builds', () => {
    const devices = parseDshowVideoDevices(`
[dshow @ 000001] "Integrated Camera" (video)
[dshow @ 000001]   Alternative name "@device_pnp_camera"
[dshow @ 000001] "VC-009Pro" (video)
[dshow @ 000001]   Alternative name "@device_pnp_capture"
[dshow @ 000001] "HDMI (VC-009Pro)" (audio)
[dshow @ 000001]   Alternative name "@device_audio"
`);

    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({
      name: 'Integrated Camera',
      alternativeName: '@device_pnp_camera',
      backend: 'ffmpeg-dshow',
    });
    expect(devices[1].name).toBe('VC-009Pro');
    expect(devices[1].alternativeName).toBe('@device_pnp_capture');
  });

  it('parses section-based DirectShow device output', () => {
    const devices = parseDshowVideoDevices(`
[dshow @ 000001] DirectShow video devices
[dshow @ 000001]  "USB Capture"
[dshow @ 000001]   Alternative name "@device_pnp_usb"
[dshow @ 000001] DirectShow audio devices
[dshow @ 000001]  "USB Capture Audio"
`);

    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({
      name: 'USB Capture',
      alternativeName: '@device_pnp_usb',
    });
  });

  it('handles stream spawn errors without an unhandled child process error', async () => {
    const backend = new FfmpegDshowVideoBackend('__endless_missing_ffmpeg_binary__');
    const handle = backend.createStream({
      id: 'camera-one',
      name: 'USB Capture',
      backend: 'ffmpeg-dshow',
    });

    const args = handle.process.spawnargs;
    const inputEnd = args.indexOf('-i');
    expect(args.slice(0, inputEnd)).toEqual(expect.arrayContaining([
      '-rtbufsize', '16M', '-fflags', 'nobuffer', '-probesize', '32', '-fpsprobesize', '0',
    ]));
    expect(args.slice(inputEnd + 2)).toEqual([
      '-f', 'mjpeg', '-thread_type:v', 'slice', '-q:v', '8',
      '-vf', "select='isnan(prev_selected_t)+gt(floor(t*30),floor(prev_selected_t*30))',settb=1/30,setpts=N",
      '-enc_time_base:v', '1:30',
      '-fps_mode', 'passthrough', '-flush_packets', '1', 'pipe:1',
    ]);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Expected stream process error')), 2000);
      handle.process.once('error', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    handle.stop();
  });

  it.each([10, 30, 60])('设备时间戳抖动时以 %i fps 连续编码，PTS 严格递增且不补帧', async (fps) => {
    const handle = new FfmpegDshowVideoBackend('__endless_missing_ffmpeg_binary__').createStream({
      id: 'fixture-camera', name: 'Fixture Camera', backend: 'ffmpeg-dshow',
    }, { fps });
    const outputArgs = handle.process.spawnargs.slice(handle.process.spawnargs.indexOf('-i') + 2);
    await new Promise<void>(resolve => handle.process.once('error', () => resolve()));

    // 保留真实后端的编码参数，仅把硬件换成每帧 32ms 的输入，并输出可检查的帧时间戳。
    // 输入名义帧率为 30；原实现会在 30fps 编码时产生 Invalid pts (12) <= last (12)。
    outputArgs[outputArgs.indexOf('-f') + 1] = 'framecrc';
    const ffmpegPath = createRequire(import.meta.url)('ffmpeg-static') as string;
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
      '-i', 'testsrc2=size=64x48:rate=30:duration=2,settb=1/1000000,setpts=N*32000',
      '-c:v', 'mjpeg', ...outputArgs,
    ], { windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const timer = setTimeout(() => child.kill(), 5000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect(code, stderr).toBe(0);
      expect(stderr).not.toContain('Invalid pts');
      expect(stdout).toContain(`#tb 0: 1/${fps}`);
      expect(stdout).toContain('#codec_id 0: mjpeg');
      const pts = stdout.split(/\r?\n/).filter(line => line && !line.startsWith('#'))
        .map(line => Number(line.split(',')[2]));
      // 只输出限帧选中的源帧，60fps 预览也不能复制 30fps 输入中的帧。
      expect(pts).toHaveLength(fps === 10 ? 19 : fps === 30 ? 57 : 60);
      expect(pts).toEqual(pts.map((_, index) => index));
    } finally {
      clearTimeout(timer);
      child.kill();
    }
  });
});

it.skipIf(process.platform !== 'linux')('V4L2 抓帧和预览都使用稳定链接，设备编号变化不改变档案 ID', async () => {
  const { mkdtemp, mkdir, writeFile, symlink, rename, unlink, rm, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join((await import('node:os')).tmpdir(), 'terminal-v4l2-'));
  try {
    const dev = join(dir, 'dev'), sys = join(dir, 'sys'), tool = join(dir, 'ffmpeg');
    const link = join(dev, 'v4l/by-id/capture-A');
    await mkdir(join(dev, 'v4l/by-id'), { recursive: true });
    await mkdir(join(sys, 'video0'), { recursive: true });
    await writeFile(join(sys, 'video0/name'), 'HDMI capture\n');
    await writeFile(join(dev, 'video0'), '');
    await symlink('../../video0', link);
    await writeFile(tool, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    const backend = new FfmpegV4l2VideoBackend(tool, dev, sys);
    const [device] = await backend.listDevices();
    expect(device).toMatchObject({ name: 'HDMI capture (video0)', alternativeName: link, backend: 'ffmpeg-v4l2' });
    await rename(join(dev, 'video0'), join(dev, 'video4'));
    await unlink(link); await symlink('../../video4', link);
    expect((await backend.listDevices())[0].id).toBe(device.id);
    const handle = backend.createStream(device);
    expect(handle.process.spawnargs).toContain('v4l2');
    expect(handle.process.spawnargs).toContain(link);
    await new Promise(resolve => handle.process.once('close', resolve));
    const output = join(dir, 'frame.jpg');
    await writeFile(tool, '#!/bin/sh\nfor last do :; done\nprintf "%s\\n" "$@" > "$last"\n');
    await backend.captureFrame(device, output, { timeoutMs: 2000, format: 'jpg', quality: 85 });
    expect(await readFile(output, 'utf8')).toContain('-f\nv4l2\n-i\n' + link + '\n');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
