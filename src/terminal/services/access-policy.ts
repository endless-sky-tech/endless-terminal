import { createHash } from 'node:crypto';
import type { AccessPolicy } from '../../common/device-access.js';
import { DeviceError } from '../../common/device/protocol.js';
import type { TargetProfile } from '../../common/targets.js';
import type { AppConfigStore } from '../config/store.js';
import type { SerialManager } from '../serial/manager.js';
import type { SessionBroker } from './session-broker.js';

export interface GrantContext {
  id: string;
  expiresAt: number | null;
  clientId: string;
  policy?: AccessPolicy;
  binding?: string;
}

const deny = (message = '此客户端未获该操作授权。'): never => { throw new DeviceError('FORBIDDEN', message, 403); };

export async function boundTarget(store: AppConfigStore, policy: AccessPolicy) {
  if (!policy.targetId) return {};
  const target = (await store.read()).targets.find(item => item.id === policy.targetId);
  if (!target) return deny('请先在现场保存调试档案。');
  const { id, boardId, serial, video, power } = target;
  for (const action of policy.actions) {
    if (action === 'serial.write' && !serial?.serialNumber) return deny('写操作需要唯一串口序列号。');
    if (action.startsWith('serial.') && !serial?.port || action === 'video.capture' && !video?.deviceId || action === 'power' && !power)
      return deny('档案缺少授权操作所需的外设。');
  }
  // 修改固件版本允许复测，替换板卡、端口或电源则必须重新授权。
  const binding = createHash('sha256').update(JSON.stringify({ id, boardId, serial, video, power })).digest('hex');
  return { binding, target };
}

export function allowedMethods(policy: AccessPolicy) {
  const methods = new Set(['system.capabilities', 'system.health']);
  const allow = (...names: string[]) => names.forEach(name => methods.add(name));
  if (policy.targetId) allow('config.targets.list', 'bench.control');
  for (const action of policy.actions) {
    if (action === 'serial.read' || action === 'serial.write') {
      allow('port.list', 'session.list', 'session.attach', 'session.inspect', 'session.close', 'serial.read', 'serial.wait');
      if (action === 'serial.write') allow('session.open', 'serial.write', 'terminal.exec');
    }
    if (action === 'video.capture') allow('video.list', 'video.capture');
    if (action === 'power') allow('power.status', 'power.set');
    if (action === 'host.exec') allow('host.exec', 'host.exec.start', 'operation.logs', 'operation.get', 'operation.cancel');
    if (action === 'desktop') allow('desktop.windows', 'desktop.inspect', 'desktop.capture', 'desktop.input');
    if (action === 'host.exec' || action === 'desktop') allow('stream.credit', 'stream.close', 'stream.shutdown');
  }
  return methods;
}

export async function checkBinding(serial: NonNullable<TargetProfile['serial']>, manager: SerialManager) {
  if (!serial.serialNumber) return deny('写操作需要唯一串口序列号。请现场确认板卡及绑定。');
  const ports = (await manager.listPorts()).filter(port => port.serialNumber === serial.serialNumber &&
    (!serial.vendorId || port.vendorId === serial.vendorId) && (!serial.productId || port.productId === serial.productId));
  if (ports.length !== 1 || ports[0].path !== serial.port) return deny('串口标识已改变或不唯一，请现场重新确认。');
}

/** 仅在服务端读取授权范围，默认拒绝未知方法。检查在幂等缓存之前执行。 */
export async function authorizeAction(grant: GrantContext, method: string, params: Record<string, unknown>,
  store: AppConfigStore, broker: SessionBroker, manager: SerialManager) {
  const { policy } = grant;
  if (!policy) return;
  if (!allowedMethods(policy).has(method)) return deny();
  const { binding, target } = await boundTarget(store, policy);
  if (binding !== grant.binding) return deny('档案绑定已改变，请重新授权。');
  if (!target) return;
  if (method === 'bench.control' && params.targetId !== target.id) return deny();
  const { serial, video, power } = target;
  if (method === 'video.capture' && params.deviceId !== video?.deviceId) return deny();
  if (method.startsWith('power.') && (params.host !== power?.host || (params.port ?? 80) !== power?.port)) return deny();
  if (method === 'session.open' && (params.port !== serial?.port || params.baudRate !== serial?.baudRate)) return deny();
  if (params.sessionId && (!serial || broker.getSession(String(params.sessionId))?.port !== serial.port)) return deny();
  if (serial && (params.sessionId || method === 'session.open' || method === 'power.set')) {
    if (serial.serialNumber || ['session.open', 'terminal.exec', 'serial.write', 'power.set'].includes(method)) await checkBinding(serial, manager);
    if (!policy.actions.includes('serial.write') && method.startsWith('serial.')) params.source = 'rx';
  }
  return {
    id: target.id, name: target.name, boardId: target.boardId, firmware: target.firmware,
    serial: policy.actions.some(a => a.startsWith('serial.')) ? serial : undefined,
    video: policy.actions.includes('video.capture') ? video : undefined,
    power: policy.actions.includes('power') ? power : undefined,
  };
}
