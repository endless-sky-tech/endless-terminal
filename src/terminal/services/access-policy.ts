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
  const hid = policy.actions.includes('hid.control') ? target.hid : undefined;
  if (policy.actions.includes('hid.control')) {
    if (!hid?.keyboard.port || !hid.mouse.port || !hid.keyboard.serialNumber || !hid.mouse.serialNumber)
      return deny('请绑定键盘和鼠标的端口及唯一序列号。');
    if (!policy.actions.includes('video.capture')) return deny('KVM 控制需同时授权画面核对。');
    if ([hid.keyboard, hid.mouse].some(device => device.port.toUpperCase() === serial?.port.toUpperCase()) ||
        hid.keyboard.port.toUpperCase() === hid.mouse.port.toUpperCase() && (hid.keyboard.serialNumber !== hid.mouse.serialNumber || hid.keyboard.baudRate !== hid.mouse.baudRate))
      return deny('键鼠与调试串口冲突或共用的键鼠配置不一致。');
  }
  if (policy.actions.includes('video.stream') && !policy.actions.includes('video.capture')) return deny('持续采集需同时授权抓帧。');
  for (const action of policy.actions) {
    if (action === 'serial.write' && !serial?.serialNumber) return deny('写操作需要唯一串口序列号。');
    if (action.startsWith('serial.') && !serial?.port || action === 'video.capture' && !video?.deviceId || action === 'power' && !power)
      return deny('档案缺少授权操作所需的外设。');
  }
  // 修改固件版本允许复测，替换板卡、端口或电源则必须重新授权。
  const binding = createHash('sha256').update(JSON.stringify({ id, boardId, serial, video, power, hid })).digest('hex');
  return { binding, target };
}

export function allowedMethods(policy: AccessPolicy) {
  const methods = new Set(['system.capabilities', 'system.health']);
  const allow = (...names: string[]) => names.forEach(name => methods.add(name));
  allow('computer.list');
  if (policy.targetId) allow('config.targets.list', 'bench.control');
  for (const action of policy.actions) {
    if (action === 'serial.read' || action === 'serial.write') {
      allow('port.list', 'session.list', 'session.attach', 'session.inspect', 'session.close', 'serial.read', 'serial.wait');
      if (action === 'serial.write') allow('session.open', 'serial.write', 'terminal.exec');
    }
    if (action === 'video.capture') allow('video.list', 'video.capture', 'computer.capture', 'computer.snapshot', 'stream.credit', 'stream.close');
    if (action === 'video.stream') allow('computer.wait', 'stream.open');
    if (action === 'hid.control' || action === 'desktop')
      allow('computer.click', 'computer.drag', 'computer.move', 'computer.scroll', 'computer.key', 'computer.type');
    if (action === 'power') allow('power.status', 'power.set');
    if (action === 'host.exec') allow('host.exec', 'host.exec.start', 'operation.logs', 'operation.get', 'operation.cancel');
    if (action === 'desktop' || action === 'desktop.read')
      allow('desktop.windows', 'desktop.inspect', 'desktop.capture', 'computer.capture', 'computer.snapshot', 'stream.credit', 'stream.close');
    if (action === 'desktop' || action === 'desktop.read') allow('computer.wait');
    if (action === 'desktop') allow('desktop.input', 'computer.batch');
    if (action === 'hid.control' && policy.actions.includes('video.stream') && policy.actions.includes('video.capture'))
      allow('computer.batch');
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
  if (method.startsWith('computer.') && method !== 'computer.list' && params.target !== (target?.id ?? 'host')) return deny();
  if (!target) return;
  if (method === 'bench.control' && params.targetId !== target.id) return deny();
  const { serial, video, power } = target;
  if (method === 'stream.open' && (params.kind !== 'video' || params.deviceId !== video?.deviceId || params.sessionId)) return deny();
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
    hid: policy.actions.includes('hid.control') ? target.hid : undefined,
    power: policy.actions.includes('power') ? power : undefined,
  };
}
