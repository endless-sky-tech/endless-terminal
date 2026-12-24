import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopCaptureResult } from '../../src/common/device/desktop.js';
import { WindowsDesktopService } from '../../src/terminal/windows-desktop/service.js';
import { createGatewayHarness, createStreamSink, type GatewayHarness } from '../helpers/gateway-harness.js';

vi.mock('serialport', () => ({ SerialPort: vi.fn() }));

describe('Windows 桌面 RPC', () => {
  const actor = { actor: 'local:desktop-test', isLocal: true };
  const other = { actor: 'local:other', isLocal: true };
  const windowBounds = { x: -64, y: 20, width: 768, height: 512 };
  const bounds = { x: 0, y: 40, width: 512, height: 256 };
  const image = Buffer.alloc(80_000, 0x83);
  let harness: GatewayHarness;
  const worker = {
    invoke: vi.fn(async (method: string, _args: object, _signal: AbortSignal): Promise<{ value: unknown; image?: Buffer }> => method === 'capture'
      ? { value: { windowId: '12044', bounds, windowBounds, width: 256, height: 128, mimeType: 'image/jpeg', captureMs: 4, encodeMs: 1 }, image }
      : { value: { outcome: { applied: true, applyMs: 1 } } }),
    close: vi.fn(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    harness = await createGatewayHarness();
    harness.gateway.windowsDesktop = new WindowsDesktopService(worker, harness.gateway.reliable);
  });
  afterEach(async () => { await harness.close(); });

  it('按额度传输图片，并将缩放后的点击坐标映射回桌面', async () => {
    const { gateway } = harness;
    const frame = desktopCaptureResult.parse(await gateway.invoke('desktop.capture', { maxEdge: 256 }, actor));
    expect(frame.capture.size).toBe(image.length);
    const { sink, frames } = createStreamSink();
    expect(() => gateway.attachStream(frame.streamId, other.actor, sink)).toThrow();
    gateway.attachStream(frame.streamId, actor.actor, sink);
    expect(frames).toHaveLength(0);
    await gateway.invoke('stream.credit', { streamId: frame.streamId, credits: 3 }, actor);
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(Buffer.concat(frames.map(part => part.payload))).toEqual(image);

    const action = { kind: 'click', captureId: frame.capture.captureId, x: 10, y: 5 };
    const args = { windowId: frame.capture.windowId, delivery: 'foreground', action };
    await expect(gateway.invoke('desktop.input', args, other)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await gateway.invoke('desktop.input', args, actor);
    expect(worker.invoke).toHaveBeenLastCalledWith('input', {
      windowId: '12044', delivery: 'foreground', action: { kind: 'click', button: undefined, windowBounds, x: 21, y: 51 },
    }, expect.any(AbortSignal));
    await gateway.invoke('desktop.capture', {}, actor);
    await expect(gateway.invoke('desktop.input', args, actor)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(gateway.getStream(frame.streamId)).toBeUndefined();
  });

  it('按目标拖动转换两个端点，并拒绝跨客户端和已使用的帧', async () => {
    const { gateway } = harness;
    const frame = desktopCaptureResult.parse(await gateway.invoke('computer.capture', { target: 'host' }, actor));
    const args = { target: 'host', delivery: 'foreground', frameId: frame.capture.captureId, x: 10, y: 5, toX: 90, toY: 35 };
    await expect(gateway.invoke('computer.drag', args, other)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(gateway.invoke('computer.drag', { ...args, toX: 256 }, actor)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await gateway.invoke('computer.drag', args, actor);
    expect(worker.invoke).toHaveBeenLastCalledWith('input', expect.objectContaining({
      windowId: '12044', action: { kind: 'drag', button: undefined, windowBounds, x: 21, y: 51, toX: 181, toY: 111 },
    }), expect.any(AbortSignal));
    await expect(gateway.invoke('computer.drag', args, actor)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(gateway.invoke('computer.key', { target: 'host', key: 'Enter' }, actor)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('关闭宿主机能力会撤销图片流并阻止后续输入', async () => {
    const { gateway, config } = harness;
    const frame = desktopCaptureResult.parse(await gateway.invoke('desktop.capture', {}, actor));
    const permissions = await config.readPermissions();
    await gateway.invoke('config.permissions.set', { permissions: { ...permissions, host: false } }, actor);
    expect(worker.close).toHaveBeenCalledOnce();
    expect(gateway.getStream(frame.streamId)).toBeUndefined();
    await expect(gateway.invoke('desktop.inspect', {}, actor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(worker.invoke).toHaveBeenCalledOnce();
  });

  it('输入已执行而回帧失败时保留 applied 并使旧截图失效', async () => {
    const error = { code: 'UNAVAILABLE', message: 'The original window closed after input.' };
    const frame = desktopCaptureResult.parse(await harness.gateway.invoke('desktop.capture', {}, actor));
    worker.invoke.mockResolvedValueOnce({ value: { outcome: { applied: true, applyMs: 1, captureError: error } } });
    const args = { windowId: frame.capture.windowId, delivery: 'foreground', action: { kind: 'scroll', captureId: frame.capture.captureId, x: 10, y: 5, ticks: 1 }, afterCapture: true };
    expect(await harness.gateway.invoke('desktop.input', args, actor)).toMatchObject({ applied: true, captureError: error });
    await expect(harness.gateway.invoke('desktop.input', args, actor)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(worker.invoke).toHaveBeenCalledTimes(2);
  });
});
