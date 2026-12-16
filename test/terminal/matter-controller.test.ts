import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMatterController, switchCapabilities } from '../../src/terminal/web/matter-controller.js';
import { deviceMethod } from '../../src/common/device/methods.js';

class Element extends EventTarget {
  value = ''; textContent = ''; className = ''; type = ''; maxLength = 0; disabled = false; hidden = false;
  children: Element[] = [];
  append(...elements: Element[]) { this.children.push(...elements); }
  replaceChildren(...elements: Element[]) { this.children = elements; }
  setAttribute() {}
  querySelectorAll() { return []; }
}
const device = { nodeId: '18446744073709551614', name: '<img src=x onerror=alert(1)>', status: 'connected', endpoints: [2, 7].map(endpointId => ({
  endpointId, deviceTypes: [], clusters: [{ id: 6, name: 'OnOff', attributes: [{ id: 0, name: 'onOff', value: false, writable: false }], commands: [{ id: 0, name: 'off' }, { id: 1, name: 'on' }] }],
})) };

describe('Matter 界面操作', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('根据端点能力生成控件，缺少命令的端点不展示开关', () => {
    expect(switchCapabilities(device).map((value: any) => value.endpointId)).toEqual([2, 7]);
    const partial = structuredClone(device); partial.endpoints[1].clusters[0].commands = [];
    expect(switchCapabilities(partial).map((value: any) => value.endpointId)).toEqual([2]);
  });
  it('共享码提交后清空，关闭窗口丢弃迟到结果并释放 RPC', async () => {
    const elements = new Map<string, Element>();
    const get = (id: string) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id)!; };
    let finish!: (value: unknown) => void;
    const call = vi.fn(async (method: string, params = {}) => {
      deviceMethod(method)!.params.parse(params);
      if (method === 'matter.device.list') return { revision: 1, devices: [device] };
      if (method === 'matter.device.watch') return new Promise(() => {});
      if (method === 'matter.device.pair') return new Promise(resolve => { finish = resolve; });
      return {};
    });
    const rpc = { call, close: vi.fn() };
    const controller = createMatterController({ root: { getElementById: get, createElement: () => new Element() }, rpc });
    await controller.open();
    expect(get('matter-devices').children[0].children[0].children[0].value).toBe(device.name);
    get('matter-pairing-code').value = '12345-678901';
    get('matter-pair-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await Promise.resolve();
    expect(get('matter-pairing-code').value).toBe('');
    expect(call).toHaveBeenCalledWith('matter.device.pair', { pairingCode: '12345678901' }, { deadlineMs: 120000 });
    const count = call.mock.calls.length;
    controller.close(); finish({ device });
    await Promise.resolve(); await Promise.resolve();
    expect(get('matter-modal').hidden).toBe(true);
    expect(rpc.close).toHaveBeenCalledOnce();
    // 迟到的配对结果不再刷新，也不会重启状态观察。
    expect(call.mock.calls.length).toBe(count);
  });
});
