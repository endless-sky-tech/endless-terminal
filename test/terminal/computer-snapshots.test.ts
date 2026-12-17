import { expect, it, vi } from 'vitest';
import { ComputerSnapshots, locate, nativeControls } from '../../src/terminal/services/computer-snapshots.js';

it('控件引用绑定最新快照、操作方和目标，单次消费且 30 秒过期', () => {
  vi.useFakeTimers();
  const cache = new ComputerSnapshots();
  const scope = { target: 'host', windowId: '42', engine: 'uia' as const };
  const control = { name: '确定', role: 'Button', enabled: true, invokable: true, automationId: 'Accept', depth: 1 };
  const view = nativeControls({ ...scope, bounds: { x: 0, y: 0, width: 300, height: 200 },
    title: '测试', elements: [control], truncated: false });
  try {
    const save = () => cache.save('a', scope, view).elements[0];
    const first = save();
    expect(first).not.toHaveProperty('automationId');
    expect(() => cache.take('b', 'host', first)).toThrow();
    expect(() => cache.take('a', 'other', first)).toThrow();
    const next = save();
    expect(() => cache.take('a', 'host', first)).toThrow();
    const { item } = cache.take('a', 'host', next);
    expect(() => cache.take('a', 'host', next)).toThrow();
    expect(locate(view, item)).toBe(0);
    expect(() => locate({ ...view, truncated: true }, item)).toThrow();
    for (const change of [{ automationId: 'Changed' }, { actionable: false }, { name: '删除' }])
      expect(() => locate({ ...view, elements: [{ ...item, ...change }] }, item)).toThrow();
    const expired = save();
    vi.advanceTimersByTime(30001);
    expect(() => cache.take('a', 'host', expired)).toThrow();
  } finally { cache.clear(); vi.useRealTimers(); }
});
