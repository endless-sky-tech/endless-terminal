import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceMethod } from '../../src/common/device/methods.js';
import { createVideoController } from '../../src/terminal/web/video-controller.js';
import { setLanguage } from '../../src/terminal/web/i18n.js';

// 只模拟控制器使用的 DOM 接口；RPC 参数仍由实际协议 schema 校验。
class Element extends EventTarget {
  value = '';
  textContent = '';
  innerHTML = '';
  hidden = false;
  disabled = false;
  src = '';
  title = '';
  children: Element[] = [];
  classList = { toggle: vi.fn(), contains: () => false };
  appendChild(child: Element) { this.children.push(child); }
  replaceChildren(...children: Element[]) { this.children = children; }
  setAttribute() {}
  removeAttribute() {}
}

function createHarness(devices = [{ id: 'camera-one', name: 'Camera One' }]) {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const document = {
    getElementById: element,
    querySelector: element,
    createElement: () => new Element(),
    addEventListener: vi.fn(),
  };
  vi.stubGlobal('document', document);
  vi.stubGlobal('Option', class extends Element { constructor(text: string, value: string) { super(); this.textContent = text; this.value = value; } });
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    const parsed = deviceMethod(method)!.params.safeParse(params);
    if (!parsed.success) throw Object.assign(new Error('Invalid RPC params'), { code: 'INVALID_ARGUMENT' });
    if (method === 'video.list') return { devices };
    if (method === 'video.stream.start') return { device: devices[0], status: 'started' };
    if (method === 'stream.open') return { streamId: '11111111-1111-4111-8111-111111111111' };
    if (method === 'video.stream.status') return { stream: { active: true, state: 'live' } };
    return {};
  });
  let onFrame: (frame: { streamId: string; payload: Uint8Array }) => void = () => {};
  const controller = createVideoController({ root: document, rpc: { call }, onFrame: (handler: typeof onFrame) => { onFrame = handler; } });
  return {
    controller, call, element,
    click: (id: string) => element(id).dispatchEvent(new Event('click')),
    frame: () => onFrame({ streamId: '11111111-1111-4111-8111-111111111111', payload: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }),
  };
}

describe('视频预览重试', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setLanguage('en');
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('关闭控制器释放订阅，迟到的帧和计时器不恢复视频', async () => {
    const { controller, call, click, frame } = createHarness();
    await controller.init(); click('btn-video-live');
    await vi.advanceTimersByTimeAsync(0); frame();
    await controller.dispose();
    expect(call).toHaveBeenCalledWith('stream.close', { streamId: '11111111-1111-4111-8111-111111111111' });
    const calls = call.mock.calls.length;
    frame(); await vi.advanceTimersByTimeAsync(30_000);
    expect(controller.isLive()).toBe(false);
    expect(call.mock.calls).toHaveLength(calls);
  });

  it('多设备且未选择时，不打开默认摄像头或进入重试循环', async () => {
    const { controller, call, element, click } = createHarness([
      { id: 'camera-one', name: 'Camera One' },
      { id: 'camera-two', name: 'Camera Two' },
    ]);
    await controller.init();
    expect(controller.getSelectedDeviceId()).toBe('');
    click('btn-video-live');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(call.mock.calls.filter(([method]) => method !== 'video.list')).toHaveLength(0);
    expect(element('btn-video-live').disabled).toBe(true);
    expect(controller.isLive()).toBe(false);
    element('video-device-select').value = 'camera-two';
    element('video-device-select').dispatchEvent(new Event('change'));
    expect(element('btn-video-live').disabled).toBe(false);
    click('btn-video-live');
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledWith('stream.open', { kind: 'video', deviceId: 'camera-two' });
    click('btn-video-live');
  });

  it.each(['FORBIDDEN', 'INVALID_ARGUMENT', 'METHOD_NOT_FOUND'])('%s 错误展示原因并停止自动重试', async (code) => {
    const { controller, call, element, click } = createHarness();
    await controller.init();
    call.mockRejectedValue(Object.assign(new Error('Video request rejected'), { code }));
    click('btn-video-live');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(call.mock.calls.filter(([method]) => method === 'stream.open')).toHaveLength(1);
    expect(controller.isLive()).toBe(false);
    expect(element('video-status').textContent).toBe('Video request rejected');
  });

  it('临时连接失败后恢复订阅，持续收到帧时不再重试或重启采集', async () => {
    const { controller, call, element, click, frame } = createHarness();
    await controller.init();
    call.mockRejectedValueOnce(new Error('RPC connection closed'));
    click('btn-video-live');
    await vi.advanceTimersByTimeAsync(500);
    for (let index = 0; index < 6; index++) {
      frame();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(controller.isLive()).toBe(true);
    expect(element('video-status').textContent).toBe('Live');
    expect(call.mock.calls.filter(([method]) => method === 'stream.open')).toHaveLength(2);
    expect(call.mock.calls.some(([method]) => method === 'video.stream.start')).toBe(false);
    click('btn-video-live');
  });

  it('采集端重连时显示具体错误，前端不另外循环开流', async () => {
    const { controller, call, element, click } = createHarness();
    await controller.init();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (method, params) => method === 'video.stream.status'
      ? { stream: { active: true, state: 'reconnecting', reconnectAttempt: 4, message: 'Could not open video device' } }
      : original(method, params));
    click('btn-video-live');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(call.mock.calls.filter(([method]) => method === 'stream.open')).toHaveLength(1);
    expect(element('video-live-empty').textContent).toContain('Could not open video device');
    expect(element('video-live-empty').textContent).toContain('attempt 4');
    click('btn-video-live');
  });

  it('采集仍正常但本窗口不再收到帧时，关闭旧订阅并重新订阅', async () => {
    const { controller, call, click, frame } = createHarness();
    await controller.init();
    click('btn-video-live');
    await vi.advanceTimersByTimeAsync(0);
    frame();
    await vi.advanceTimersByTimeAsync(4000);
    expect(call.mock.calls.filter(([method]) => method === 'stream.open')).toHaveLength(2);
    expect(call).toHaveBeenCalledWith('stream.close', { streamId: '11111111-1111-4111-8111-111111111111' });
    expect(call.mock.calls.some(([method]) => method === 'video.stream.start')).toBe(false);
    frame();
    click('btn-video-live');
  });

  it('启动未完成时可以停止，迟到的订阅会被关闭且不会重新显示直播', async () => {
    const { controller, call, element, click } = createHarness();
    await controller.init();
    let complete!: (value: any) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    click('btn-video-live');
    await vi.advanceTimersByTimeAsync(0);
    expect(element('btn-video-live').disabled).toBe(false);
    click('btn-video-live');
    complete({ streamId: '11111111-1111-4111-8111-111111111111' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(controller.isLive()).toBe(false);
    expect(element('video-status').textContent).toBe('Idle');
    expect(call).toHaveBeenCalledWith('stream.close', { streamId: '11111111-1111-4111-8111-111111111111' });
    expect(call.mock.calls.filter(([method]) => method === 'stream.open')).toHaveLength(1);
  });
});
