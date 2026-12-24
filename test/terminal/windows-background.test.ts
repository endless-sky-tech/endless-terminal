import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopCaptureResult } from '../../src/common/device/desktop.js';
import { CuaInitializationError } from '../../src/terminal/services/computer-perception.js';
import { DeviceAccessService } from '../../src/terminal/services/device-access.js';
import { WindowsDesktopService } from '../../src/terminal/windows-desktop/service.js';
import { mockCuaDriver } from '../helpers/cua-driver.js';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';

vi.mock('serialport', () => ({ SerialPort: vi.fn() }));

describe('Windows 后台键鼠', () => {
  const actor = { actor: 'local:test', isLocal: true };
  const windowId = '9007199254740993';
  const target = { processId: 42, threadId: 97, dpi: 144, monitor: 'DISPLAY3' };
  const windowBounds = { x: -1000, y: 50, width: 800, height: 600 };
  const bounds = { x: -900, y: 80, width: 600, height: 400 };
  const frame = { value: { windowId, target, windowBounds, bounds, width: 300, height: 200,
    mimeType: 'image/jpeg', captureMs: 1, encodeMs: 1 }, image: Buffer.from([1]) };
  const tree = { windowId, target, bounds: windowBounds, title: 'Test', elements: [], truncated: false };
  const worker = {
    invoke: vi.fn(async (method: string): Promise<{ value: unknown; image?: Buffer }> => {
      if (method === 'capture') return frame;
      if (method === 'inspect') return { value: tree };
      throw new Error('意外的前台输入');
    }),
    close: vi.fn(),
  };
  let harness: GatewayHarness;
  let cua: ReturnType<typeof mockCuaDriver>;
  const capture = async (args = {}) => desktopCaptureResult.parse(
    await harness.gateway.invoke('desktop.capture', args, actor)).capture.captureId;
  const send = (op: string, frameId: string, args: object = {}) =>
    harness.gateway.invoke('computer.' + op, { target: 'host', frameId, ...args }, actor);
  const point = { x: 5, y: 10 };

  beforeEach(async () => {
    vi.clearAllMocks();
    harness = await createGatewayHarness();
    harness.gateway.windowsDesktop = new WindowsDesktopService(worker, harness.gateway.reliable);
    cua = mockCuaDriver(target.processId, windowId, 798, 598);
  });
  afterEach(async () => {
    expect(worker.invoke.mock.calls.some(([method]) => method === 'input')).toBe(false);
    await harness.close();
    vi.restoreAllMocks();
  });

  it('按裁剪、缩放和驱动边界换算窗口坐标，保留完整句柄，拖动两个端点都核对', async () => {
    const { driver } = cua;
    const id = await capture();
    await expect(send('click', id, { ...point, button: 'middle' })).resolves.toMatchObject({ applied: true, effect: 'confirmed' });
    expect(driver.getWindowState.mock.calls[0][0]).toMatchObject({ includeScreenshot: true, maxImageDimension: 0 });
    const exact = { inner: { pid: 42, windowId: 9007199254740993n } };
    expect(driver.click.mock.calls[0][0]).toMatchObject({ target: exact, deliveryMode: 0, button: 2,
      position: { inner: { x: 110, y: 50 } } });
    await expect(send('click', id, point)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const second = await capture();
    await expect(send('drag', second, { ...point, toX: 300, toY: 45 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await send('drag', second, { ...point, toX: 299, toY: 45, button: 'right' });
    expect(driver.drag.mock.calls[0][0]).toMatchObject({ target: exact, button: 1,
      fromX: 110, fromY: 50, toX: 698, toY: 120 });
    expect(driver.shutdown).toHaveBeenCalledTimes(2);
  });

  it('文字、按键及组合键均限定到同一窗口，回帧可用于下一次操作', async () => {
    const { driver } = cua;
    const result = await send('type', await capture(), { text: '测试', afterCapture: true }) as { capture: { captureId: string } };
    expect(result).toMatchObject({ applied: true, effect: 'unverified' });
    expect(driver.typeText.mock.calls[0][0]).toMatchObject({ text: '测试', target: { inner: { pid: 42, windowId: BigInt(windowId) } } });
    await send('key', result.capture.captureId, { delivery: 'background', key: 'ArrowDown' });
    expect(driver.pressKey.mock.calls[0][0]).toMatchObject({ key: 'down', target: { inner: { pid: 42, windowId: BigInt(windowId) } } });
    await send('key', await capture(), { key: 'A', modifiers: ['ctrl', 'shift', 'ctrl'] });
    expect(driver.hotkey.mock.calls[0][0]).toMatchObject({ keys: ['ctrl', 'shift', 'a'], target: { inner: { pid: 42, windowId: BigInt(windowId) } } });
    expect(driver.pressKey).toHaveBeenCalledOnce();
  });

  it('拒绝整屏帧、跨客户端、缺帧、无法后台执行的动作和给板卡指定投递模式', async () => {
    await expect(send('click', await capture({ scope: 'desktop' }), point)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const frameId = await capture();
    await expect(harness.gateway.invoke('computer.type', { target: 'host', frameId, text: 'x' },
      { actor: 'local:other' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(harness.gateway.invoke('desktop.input', { windowId, action: { kind: 'key', key: 13 } }, actor))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    for (const action of [{ kind: 'move', ...point, captureId: frameId }, { kind: 'focus' },
      { kind: 'activate', ...point, captureId: frameId }, { kind: 'invoke', automationId: 'Apply' }]) {
      await expect(harness.gateway.invoke('desktop.input', { windowId, action }, actor)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
    await expect(send('key', frameId, { target: frameId, delivery: 'background', key: 'a' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(cua.open).not.toHaveBeenCalled();
  });

  it('拒绝驱动不同窗、尺寸不匹配、DPI 变化和等待驱动期间撤销的帧', async () => {
    const id = await capture();
    cua.driver.getWindowState.mockResolvedValueOnce({ ...cua.state, windowId: 1n })
      .mockResolvedValueOnce({ ...cua.state, screenshotHeight: 555 });
    await expect(send('click', id, point)).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    await expect(send('click', id, point)).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    worker.invoke.mockResolvedValueOnce({ value: { ...tree, target: { ...target, dpi: 96 } } });
    await expect(send('click', id, point)).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    cua.driver.getWindowState.mockImplementationOnce(async () => {
      harness.gateway.windowsDesktop!.release(actor.actor);
      return cua.state;
    });
    await expect(send('click', id, point)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(cua.driver.click).not.toHaveBeenCalled();
  });

  it('准备输入期间授权过期，在最后一次窗口核验后停止', async () => {
    const service = new DeviceAccessService(harness.dir, 'test', () => {});
    const grant = { id: 'test', clientId: 'test', expiresAt: null, mode: 'session' as const };
    const check = vi.spyOn(service, 'requireGrant').mockReturnValueOnce(grant);
    harness.gateway.access = { service, prepare: async () => '' };
    const params = { target: 'host', frameId: await capture(), text: 'test' };
    await expect(harness.gateway.invoke('computer.type', params, { ...actor, grant })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(check).toHaveBeenCalledTimes(2);
    expect(cua.driver.typeText).not.toHaveBeenCalled();
  });

  it('初始化失败、驱动拒绝或回执未知均不切换前台，已投递的帧不能再次使用', async () => {
    const { driver } = cua;
    cua.open.mockRejectedValueOnce(new CuaInitializationError());
    await expect(send('click', await capture(), point)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    driver.click.mockResolvedValueOnce({ effect: 4 }).mockRejectedValueOnce(new Error('timeout'));
    for (let i = 0; i < 2; i++) {
      const id = await capture();
      await expect(send('click', id, point)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      await expect(send('click', id, point)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    driver.hotkey.mockResolvedValueOnce({ isError: true, errorCode: 'background_unavailable' });
    await expect(send('key', await capture(), { key: 'A', modifiers: ['ctrl'] })).rejects.toMatchObject({
      code: 'UNAVAILABLE', data: { reason: 'background_unavailable' },
    });
    expect(driver.click).toHaveBeenCalledTimes(2);
    expect(driver.hotkey).toHaveBeenCalledOnce();
    expect(driver.pressKey).not.toHaveBeenCalled();
    expect(driver.shutdown).toHaveBeenCalledTimes(3);
  });

  it('驱动回执提示使用全局输入时停止，不报告后台操作成功', async () => {
    cua.driver.click.mockResolvedValueOnce({ effect: 0, route: 2 });
    const id = await capture();
    await expect(send('click', id, point)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(send('click', id, point)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(cua.driver.click).toHaveBeenCalledOnce();
  });

  it('回帧来自替换窗口时保留回执，不返回错误窗口的图片', async () => {
    const id = await capture();
    worker.invoke.mockResolvedValueOnce({ value: tree }).mockResolvedValueOnce({
      ...frame, value: { ...frame.value, target: { ...target, threadId: 41 } },
    });
    const result = await send('type', id, { text: 'hello', afterCapture: true });
    expect(result).toMatchObject({ applied: true, captureError: { code: 'UNAVAILABLE' } });
    expect(result).not.toHaveProperty('streamId');
    expect(cua.driver.typeText).toHaveBeenCalledOnce();
  });
});
