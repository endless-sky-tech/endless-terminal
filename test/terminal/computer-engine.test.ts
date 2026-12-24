import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceError } from '../../src/common/device/protocol.js';
import * as perception from '../../src/terminal/services/computer-perception.js';
import { WindowsDesktopService } from '../../src/terminal/windows-desktop/service.js';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';

vi.mock('serialport', () => ({ SerialPort: vi.fn() }));

describe('Windows 后台操作引擎', () => {
  const actor = { actor: 'local:engine-test', isLocal: true };
  const host = { target: 'host', windowId: '12044' };
  const button = { name: 'Verify', role: 'Button', enabled: true, automationId: 'verify' };
  const native = {
    windowId: host.windowId, title: '测试窗口', bounds: { x: 0, y: 0, width: 400, height: 240 },
    target: { processId: 123, threadId: 456, monitor: 'test', dpi: 144 },
    truncated: false, elements: [{ ...button, depth: 1, invokable: true }],
  };
  const view = { truncated: false, elements: [{ ...button, actionable: true }] };
  const steps = [{ op: 'wait', text: button.name }, { op: 'click', text: button.name }];
  const click = { target: host.target, text: button.name };
  let harness: GatewayHarness;
  const worker = {
    invoke: vi.fn(async (method: string) => method === 'inspect' ? { value: native }
      : { value: { outcome: { applied: true, applyMs: 1 } } }),
    close: vi.fn(),
  };
  const call = (method: string, params: object) => harness.gateway.invoke('computer.' + method, params, actor);
  const unavailable = () => new perception.CuaInitializationError();
  const inputCalls = () => worker.invoke.mock.calls.filter(([op]) => op === 'input');

  beforeEach(async () => {
    vi.clearAllMocks();
    harness = await createGatewayHarness();
    harness.gateway.windowsDesktop = new WindowsDesktopService(worker, harness.gateway.reliable);
    vi.spyOn(perception, 'cuaWindow').mockImplementation(async (_pid, _window, resolve) => {
      if (!resolve) return view;
      expect(resolve(view)).toBe(0);
      return { ...view, effect: 'unverified' };
    });
  });
  afterEach(async () => { vi.restoreAllMocks(); await harness.close(); });

  it('默认用 Cua 观察、按文字点击、等待和批处理，效果未知时同一引用不会被重复发送', async () => {
    await expect(call('snapshot', host)).resolves.toMatchObject({ engine: 'cua' });
    await expect(call('click', click)).resolves.toMatchObject({ applied: true, effect: 'unverified' });
    await expect(call('click', click)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(call('wait', { ...host, text: button.name })).resolves.toMatchObject({ engine: 'cua', matched: true });
    await expect(call('batch', { ...host, steps })).resolves.toEqual({ engine: 'cua', completed: 2, stopped: false });
    expect(perception.cuaWindow).toHaveBeenCalledWith(123, host.windowId, expect.any(Function));
    expect(inputCalls()).toHaveLength(0);
  });

  it('只有显式 uia 才能调用 UIA，自动回退只读，含点击的批处理遇到初始化失败就停止', async () => {
    vi.mocked(perception.cuaWindow).mockRejectedValue(unavailable());
    await expect(call('snapshot', { ...host, engine: 'uia' })).resolves.toMatchObject({ engine: 'uia' });
    expect(perception.cuaWindow).not.toHaveBeenCalled();
    await expect(call('batch', { ...host, steps, engine: 'uia' })).resolves.toMatchObject({ engine: 'uia', completed: 2, stopped: false });
    await expect(call('wait', { ...host, text: button.name })).resolves.toMatchObject({
      engine: 'uia', elements: [{ actionable: false }], matched: true,
    });
    await expect(call('click', click)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(call('batch', { ...host, steps })).resolves.toMatchObject({ engine: 'cua', completed: 0, stopped: true });
    expect(perception.cuaWindow).toHaveBeenCalledTimes(2);
    expect(inputCalls()).toHaveLength(1);
    await expect(call('snapshot', { ...host, engine: 'cua' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(call('click', click)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('自动回退复核原窗口身份，窗口被替换时拒绝操作', async () => {
    vi.mocked(perception.cuaWindow).mockRejectedValueOnce(unavailable());
    worker.invoke.mockResolvedValueOnce({ value: native }).mockResolvedValueOnce({
      value: { ...native, target: { ...native.target, processId: 789 } },
    });
    await expect(call('snapshot', host)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(inputCalls()).toHaveLength(0);
  });

  it('读取失败、点击拒绝或重开驱动失败均不改用 UIA 重试', async () => {
    const driver = vi.mocked(perception.cuaWindow);
    const refused = new DeviceError('UNAVAILABLE', '操作被拒绝');
    driver.mockRejectedValueOnce(refused);
    await expect(call('snapshot', host)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    for (const cause of [refused, unavailable()]) {
      await call('snapshot', host);
      driver.mockRejectedValueOnce(cause);
      await expect(call('click', click)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
    driver.mockResolvedValueOnce(view).mockRejectedValueOnce(unavailable());
    await expect(call('batch', { ...host, steps })).resolves.toMatchObject({
      engine: 'cua', completed: 1, stopped: true, reason: 'UNAVAILABLE',
    });
    driver.mockResolvedValueOnce({ elements: [], truncated: false }).mockRejectedValueOnce(unavailable());
    await expect(call('wait', { ...host, text: button.name })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(inputCalls()).toHaveLength(0);
  });
});
