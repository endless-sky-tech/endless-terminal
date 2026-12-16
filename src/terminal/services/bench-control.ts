import { DeviceError } from '../../common/device/protocol.js';
import type { TargetProfile } from '../../common/targets.js';
import type { GrantContext } from './access-policy.js';
import type { SessionBroker } from './session-broker.js';

type Holder = { actor: string; owner: string; expiresAt: number; targetId: string };
const busy = () => new DeviceError('RESOURCE_BUSY', '此物理资源正由其他客户端控制。', 409);
const powerKey = (host: string, port: number) => 'power:' + host.toLowerCase() + ':' + port;
const serialKey = (port: string) => 'serial:' + (process.platform === 'win32' ? port.toUpperCase() : port);

/** 同一物理接口共享控制权。观察者不占用，写请求不会自动续租或抢回控制权。 */
export class BenchControl {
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
    const power = local || policy?.actions.includes('power');
    if (!local && (!policy || target.id !== policy.targetId || action === 'takeover' || (!write && !power && action !== 'status')))
      throw new DeviceError('FORBIDDEN', '此客户端不能申请控制权。', 403);
    const keys: string[] = [];
    if (target.serial && (write || action === 'status')) keys.push(serialKey(target.serial.port));
    if (target.power && (power || action === 'status')) keys.push(powerKey(target.power.host, target.power.port));
    if (!keys.length && action !== 'status') throw new DeviceError('INVALID_ARGUMENT', '没有可控制的物理资源。');
    if (action === 'claim' || action === 'release') {
      for (const key of keys) {
        const holder = this.current(key);
        if (holder && holder.actor !== actor) throw busy();
      }
    }
    const expiresAt = Math.min(Date.now() + durationMs, grant?.expiresAt ?? Infinity);
    for (const key of keys) {
      if (action === 'release') this.holders.delete(key);
      if (action === 'takeover' || action === 'claim') this.holders.set(key,
        { actor, owner: grant?.id ?? 'local', expiresAt, targetId: target.id });
    }
    return { resources: keys.map(key => {
      const holder = this.current(key);
      return { kind: key.startsWith('serial:') ? 'serial' : 'power', owner: holder?.owner, expiresAt: holder?.expiresAt, mine: holder?.actor === actor };
    }) };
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
