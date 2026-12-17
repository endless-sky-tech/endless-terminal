import { randomBytes } from 'node:crypto';
import type { Snapshot } from '../../common/device/computer.js';
import type { DesktopInspectResult } from '../../common/device/desktop.js';
import { DeviceError } from '../../common/device/protocol.js';
import type { Candidate, Observation } from './computer-perception.js';

type Context = {
  target: string; engine: Snapshot['engine']; windowId?: string;
  identity?: DesktopInspectResult['target']; frameId?: string;
};
type Saved = Context & Observation & { prefix: string; expires: number; timer: NodeJS.Timeout };

export function nativeControls(view: DesktopInspectResult): Observation {
  return { truncated: view.truncated, elements: view.elements.map(item => ({
    name: item.name, role: item.role, automationId: item.automationId, enabled: item.enabled,
    actionable: item.enabled && item.invokable && !!item.automationId,
  })) };
}

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
export const matches = (a: string, b: string) => !!normalize(a) && normalize(a) === normalize(b);
const invalid = () => new DeviceError('INVALID_ARGUMENT', '引用失效或不属于此目标，请重新获取快照。');

export function locate(view: Observation, saved: Candidate) {
  const indexes = view.elements.map((e, index) => ({ e, index })).filter(({ e }) =>
    e.automationId === saved.automationId && e.name === saved.name && e.role === saved.role &&
    JSON.stringify(e.bounds) === JSON.stringify(saved.bounds));
  if (view.truncated || indexes.length !== 1 || !indexes[0].e.actionable) throw invalid();
  return indexes[0].index;
}

export class ComputerSnapshots {
  private readonly records = new Map<string, Saved>();

  clear(owner?: string) {
    if (owner === undefined) {
      for (const key of this.records.keys()) this.clear(key);
      return;
    }
    clearTimeout(this.records.get(owner)?.timer);
    this.records.delete(owner);
  }

  save(owner: string, scope: Context, view: Observation): Snapshot {
    this.clear(owner);
    if (this.records.size >= 32) this.clear(this.records.keys().next().value);
    const prefix = 'e' + randomBytes(8).toString('hex') + '-';
    const timer = setTimeout(() => this.clear(owner), 30000);
    timer.unref();
    this.records.set(owner, { ...scope, ...view, prefix, timer, expires: performance.now() + 30000 });
    return { engine: scope.engine, windowId: scope.windowId, truncated: view.truncated,
      elements: view.elements.map(({ automationId, ...item }, index) => ({ ...item, ref: prefix + (index + 1) })) };
  }

  take(owner: string, target: string, selector: { text?: string; ref?: string }) {
    const saved = this.records.get(owner);
    if (!saved || saved.target !== target || saved.expires <= performance.now() || saved.truncated) throw invalid();
    const hits = saved.elements.filter((e, i) => selector.ref
      ? selector.ref === saved.prefix + (i + 1) : matches(e.name, selector.text!) && e.actionable);
    if (hits.length !== 1 || !hits[0].actionable)
      throw new DeviceError('INVALID_ARGUMENT', '没有唯一可点击的匹配项，请检查最新快照。');
    locate(saved, hits[0]);
    this.clear(owner);
    return { saved, item: hits[0] };
  }
}
