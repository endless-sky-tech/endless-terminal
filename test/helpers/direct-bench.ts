import { vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { SerialPortMock } from 'serialport';
import { DeviceClient } from '../../src/cli/client.js';
import { startServer } from '../../src/terminal/server.js';

vi.mock('serialport', async importOriginal => {
  const original = await importOriginal<typeof import('serialport')>();
  return { ...original, SerialPort: original.SerialPortMock };
});

export const target = { id: randomUUID(), name: 'Bench A', boardId: 'A', firmware: 'v1',
  serial: { port: '/dev/mockA', baudRate: 115200, serialNumber: '1' }, video: { deviceId: 'camera-A' } };

/** 只替换硬件边界。临时证书、授权、串口会话、WSS 与 RPC 使用真实实现。 */
export async function startTestBench(dir: string, webDir?: string, ip: '127.0.0.1' | '192.168.93.1' = '127.0.0.1') {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(0, ip, resolve));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const cert = join(dir, 'cert.pem'), key = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '2', '-subj', '/CN=Terminal', '-addext', 'subjectAltName=IP:' + ip, '-out', cert, '-keyout', key], { stdio: 'ignore' });
  const server = await startServer({ offline: true, direct: { url: 'https://' + ip + ':' + port, cert, key },
    configDir: dir, capturesDir: dir, webDir });
  const admin = new DeviceClient(server.address);
  try {
    SerialPortMock.binding.reset();
    SerialPortMock.binding.createPort(target.serial.port, { record: true });
    SerialPortMock.binding.createPort('/dev/mockB');
    vi.spyOn(server.videoManager, 'listDevices').mockResolvedValue([]);
    const capture = vi.spyOn(server.videoManager, 'captureFrame');
    async function setFrame(filePath: string) {
      const bytes = (await stat(filePath)).size;
      capture.mockImplementation(async () => {
        const at = new Date().toISOString();
        return { filePath, fileName: basename(filePath), captureId: randomUUID(), deviceId: target.video.deviceId,
          mimeType: 'image/png', deviceName: 'Mock', backend: 'ffmpeg-v4l2', elapsedMs: 1, source: 'device',
          frameTimestamp: at, createdAt: at, bytes };
      });
    }
    await setFrame(resolve('build/icon.png'));
    await admin.call('config.targets.save', { target });
    await admin.call('session.open', { port: target.serial.port, baudRate: target.serial.baudRate });
    await admin.call('session.open', { port: '/dev/mockB', baudRate: 115200 });
    const session = server.manager.getSession(target.serial.port)!;
    const { port: mock } = session as unknown as { port: SerialPortMock };
    if (!(mock instanceof SerialPortMock)) throw new Error('模拟串口未生效');
    const feed = async (data: string) => {
      const end = session.cursor() + Buffer.byteLength(data);
      mock.port!.emitData(data);
      if (session.cursor() < end) await vi.waitFor(() => {
        if (session.cursor() < end) throw new Error('模拟串口超时');
      }, { interval: 2, timeout: 3000 });
    };
    return { server, admin, feed, mock, setFrame };
  } catch (error) {
    await admin.dispose(); await server.close(); throw error;
  }
}
