import { DeviceError } from '../../common/device/protocol.js';
import type { TargetProfile } from '../../common/targets.js';
import type { GrantContext } from './access-policy.js';
import type { SessionBroker } from './session-broker.js';

type Holder = { epoch: number; actor: string; owner: string; expiresAt: number; targetId: string };
const busy = () => new DeviceError('RESOURCE_BUSY', '此物理资源正由其他客户端控制。', 409);
const powerKey = (host: string, port: number) => 'power:' + host.toLowerCase() + ':' + port;
const serialKey = (port: string) => 'serial:' + (process.platform === 'win32' ? port.toUpperCase() : port);

/** 同一物理接口共享控制权。观察者不占用，写请求不会自动续租或抢回控制权。 */
export class BenchControl {
  private epoch = 0;
  private readonly holders = new Map<string, Holder>();

  private current(key: string) {
    const holder = this.holders.get(key);
    if (holder && holder.expiresAt <= Date.now()) this.holders.delete(key);
    return this.holders.get(key);
  }

  release(actor: string) {
    for (const [key, holder] of this.holders) if (holder.actor === actor) this.holders.delete(key);
  }

  change(target: TargetProfile, action: string, durationMs: number, actor: string, local: boolean, grant?: GrantContext) {
    const policy = grant?.policy;
    const write = local || policy?.actions.includes('serial.write');
    const hid = local || !policy || policy.actions.includes('hid.control');
    const power = local || policy?.actions.includes('power');
    if (!local && action !== 'status' && (!policy || target.id !== policy.targetId || action === 'takeover' || !write && !power && !hid))
      throw new DeviceError('FORBIDDEN', '此客户端不能申请控制权。', 403);
    const keys: string[] = [];
    if (target.serial && (write || action === 'status')) keys.push(serialKey(target.serial.port));
    if (target.power && (power || action === 'status')) keys.push(powerKey(target.power.host, target.power.port));
    const hidKeys = new Set<string>();
    if (target.hid && hid) for (const { port } of [target.hid.keyboard, target.hid.mouse]) {
      if (!port) continue;
      const key = serialKey(port);
      hidKeys.add(key);
      if (!keys.includes(key)) keys.push(key);
    }
    if (!keys.length && action !== 'status') throw new DeviceError('INVALID_ARGUMENT', '没有可控制的物理资源。');
    if (action === 'claim' || action === 'release') {
      for (const key of keys) {
        const holder = this.current(key);
        if (holder && (holder.actor !== actor || holder.targetId !== target.id)) throw busy();
      }
    }
    const expiresAt = Math.min(Date.now() + durationMs, grant?.expiresAt ?? Infinity);
    for (const key of keys) {
      if (action === 'release') this.holders.delete(key);
      if (action === 'takeover' || action === 'claim') this.holders.set(key,
        { epoch: ++this.epoch, actor, owner: grant?.id ?? 'local', expiresAt, targetId: target.id });
    }
    return { resources: keys.map(key => {
      const holder = this.current(key);
      return { kind: hidKeys.has(key) ? 'hid' : key.startsWith('serial:') ? 'serial' : 'power', owner: holder?.owner, expiresAt: holder?.expiresAt, mine: holder?.actor === actor };
    }) };
  }

  // 键鼠模拟器也是串口设备，和旧 HID 入口、串口写入共享物理控制权。
  hidEpoch(port: string) { return this.current(serialKey(port))?.epoch ?? 0; }

  checkHid(port: string, actor: string, targetId?: string, scoped = false, epoch?: number) {
    const holder = this.current(serialKey(port));
    if (holder && (holder.actor !== actor || holder.targetId !== targetId)) throw busy();
    if ((scoped && !holder) || (epoch !== undefined && epoch !== (holder?.epoch ?? 0)))
      throw new DeviceError('FORBIDDEN', '键鼠控制权已变更，请重新申请并抓帧。', 403);
    return holder?.epoch ?? 0;
  }

  require(method: string, input: Record<string, unknown>, broker: SessionBroker, actor: string, grant?: GrantContext) {
    let key: string;
    if (method === 'session.open') key = serialKey(String(input.port));
    else if (method === 'serial.write' || method === 'terminal.exec') key = serialKey(broker.getSession(String(input.sessionId))?.port ?? '');
    else if (method === 'power.set') key = powerKey(String(input.host), Number(input.port ?? 80));
    else return;
    const holder = this.current(key);
    if (holder && holder.actor !== actor) throw busy();
    if (grant?.policy && (!holder || holder.targetId !== grant.policy.targetId))
      throw new DeviceError('FORBIDDEN', '请先执行 bench claim 申请控制权。', 403);
  }
}
