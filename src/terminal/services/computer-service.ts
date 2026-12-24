import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type { ComputerInput, ComputerOperation, PhysicalInput, Scope, Snapshot } from '../../common/device/computer.js';
import { DeviceError } from '../../common/device/protocol.js';
import type { TargetProfile } from '../../common/targets.js';
import { authorizeAction, checkBinding } from './access-policy.js';
import { CuaInitializationError, cuaWindow, readScreen } from './computer-perception.js';
import { ComputerSnapshots, nativeControls, locate, matches } from './computer-snapshots.js';
import { hostAction, sendBoardInput } from './computer-input.js';
import { TRANSFER_CHUNK_BYTES } from './reliable-streams.js';
import type { InvocationContext, RpcGateway } from './rpc-gateway.js';

const stale = () => new DeviceError('INVALID_ARGUMENT', '请重新截取当前目标的画面。');
const binding = ({ id, boardId, video, hid, serial }: TargetProfile) => JSON.stringify({ id, boardId, video, hid, serial });
const actor = (ctx: InvocationContext) => ctx.isLocal ? 'local' : ctx.actor;
type Frame = { captureId: string; width: number; height: number; sha256: string; frameTimestamp: string };
type Saved = { frame: Frame; binding: string; expires: number; bytes: Buffer; timer: NodeJS.Timeout;
  keyboardEpoch?: number; mouseEpoch?: number };
const unavailable = () => new DeviceError('UNAVAILABLE', '未配置或无法使用指定的采集源。', 503);

export class ComputerService {
  private readonly snapshots = new ComputerSnapshots();
  private revision = 0;
  private readonly latest = new Map<string, Saved>();
  private readonly pending = new Map<string, string>();
  constructor(private readonly gateway: RpcGateway) {}

  release(owner: string) {
    this.snapshots.clear(owner);
    clearTimeout(this.latest.get(owner)?.timer);
    this.latest.delete(owner);
    const id = this.pending.get(owner);
    if (id) this.gateway.reliable.close(id);
  }

  invalidate() {
    this.revision++;
    this.snapshots.clear();
    for (const entry of this.latest.values()) clearTimeout(entry.timer);
    this.latest.clear();
  }

  private async list(ctx: InvocationContext) {
    const g = this.gateway;
    const { permissions, targets } = await g.configStore.read();
    const policy = ctx.grant?.policy;
    const computers = [];
    if (!policy?.targetId) {
      const status: Record<string, string> = {};
      const available = !permissions.host ? 'disabled' : g.windowsDesktop ? 'unverified' : 'missing';
      if (!policy || policy.actions.some(a => a.startsWith('desktop'))) status.desktop = available;
      if (!policy || policy.actions.includes('desktop')) status.mouse = status.keyboard = available;
      if (!policy || policy.actions.includes('host.exec')) status.exec = permissions.host ? 'available' : 'disabled';
      computers.push({ target: 'host', name: 'Host', kind: 'host', status, capabilities: Object.keys(status), control: [] });
    }
    const visible = ctx.target ? [ctx.target] : policy ? [] : targets;
    const ports = visible.some(t => (permissions.hid && t.hid) || (permissions.serial && t.serial))
      ? await g.manager.listPorts().catch(() => undefined) : undefined;
    const portState = (device: TargetProfile['serial'], enabled: boolean) => {
      if (!enabled) return 'disabled';
      if (!device?.port) return 'unconfigured';
      if (!ports) return 'unverified';
      const matches = ports.filter(p => device.serialNumber ? p.serialNumber === device.serialNumber &&
        (!device.vendorId || p.vendorId === device.vendorId) && (!device.productId || p.productId === device.productId) : p.path === device.port);
      if (matches.length > 1) return 'ambiguous';
      if (matches[0]?.path !== device.port) return 'missing';
      return device.serialNumber ? 'available' : 'unverified';
    };
    for (const t of visible) {
      const status: Record<string, string> = {};
      if (!policy || t.serial) status.serial = portState(t.serial, permissions.serial);
      if (!policy || t.hid) {
        status.keyboard = portState(t.hid?.keyboard, permissions.hid);
        status.mouse = portState(t.hid?.mouse, permissions.hid);
      }
      if (!policy || t.video) status.video = !permissions.video ? 'disabled' : !t.video?.deviceId ? 'unconfigured'
        : !g.videoManager ? 'missing' : g.videoManager.getStreamFrame(t.video.deviceId) ? 'available' : 'unverified';
      const control = g.control.change(t, 'status', 0, actor(ctx), ctx.isLocal, ctx.grant).resources;
      computers.push({ target: t.id, name: t.name, kind: 'dut', status, capabilities: policy?.actions ?? Object.keys(status), control });
    }
    return { computers };
  }

  private async sample(target: TargetProfile, ctx: InvocationContext) {
    const deviceId = target.video?.deviceId;
    const g = this.gateway;
    if (!deviceId || !g.videoManager) throw unavailable();
    if (g.media.busy(deviceId)) throw new DeviceError('RESOURCE_BUSY', '此采集源正在被其他媒体会话使用。');
    ctx.signal.throwIfAborted();
    const { capture, bytes } = await g.videoManager.sample(deviceId).catch(error => {
      if (error instanceof DeviceError) throw error;
      throw new DeviceError('UNAVAILABLE', '无法取得新帧，请检查视频信号、驱动与采集卡占用。', 503);
    });
    ctx.signal.throwIfAborted();
    if (capture.deviceId !== deviceId || !Number.isFinite(Date.parse(capture.frameTimestamp)) ||
        bytes.length < 24 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') throw unavailable();
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height || width > 16384 || height > 16384) throw unavailable();
    const frame = { captureId: randomUUID(), target: target.id, deviceId, frameTimestamp: capture.frameTimestamp,
      width, height, mimeType: 'image/png', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    return { frame, bytes };
  }

  private publish(target: TargetProfile, { frame, bytes }: Awaited<ReturnType<ComputerService['sample']>>, ctx: InvocationContext) {
    const g = this.gateway;
    const owner = ctx.actor;
    this.release(owner);
    if (this.pending.size >= 8) throw new DeviceError('RESOURCE_BUSY', '待下载画面过多。');
    let offset = 0;
    const stream = g.reliable.open({
      kind: 'desktop', capability: 'video', owner, local: ctx.isLocal,
      read: async () => {
        if (offset === bytes.length) return null;
        const data = bytes.subarray(offset, offset + TRANSFER_CHUNK_BYTES);
        offset += data.length;
        return data;
      },
      close: () => { clearTimeout(timer); this.pending.delete(owner); },
    });
    const timer = setTimeout(() => g.reliable.close(stream.streamId), 30000);
    timer.unref();
    this.pending.set(owner, stream.streamId);
    this.pin(target, { frame, bytes }, owner);
    return { ...stream, capture: frame };
  }

  private pin(target: TargetProfile, { frame, bytes }: { frame: Frame; bytes: Buffer }, owner: string) {
    const g = this.gateway;
    // 区域等待需要原始基准帧，最多保留八张，超时释放。
    if (this.latest.size >= 8) {
      const oldest = [...this.latest.keys()].find(key => !this.pending.has(key));
      if (oldest) this.release(oldest);
    }
    if (this.latest.size >= 8) throw new DeviceError('RESOURCE_BUSY', '缓存画面过多。');
    const ttl = Math.max(0, Math.min(30000, Date.parse(frame.frameTimestamp) + 30000 - Date.now()));
    const expiry = setTimeout(() => this.latest.delete(owner), ttl);
    expiry.unref();
    this.latest.set(owner, { frame, bytes, binding: binding(target), expires: performance.now() + ttl, timer: expiry,
      mouseEpoch: target.hid && g.control.hidEpoch(target.hid.mouse.port),
      keyboardEpoch: target.hid && g.control.hidEpoch(target.hid.keyboard.port) });
  }

  private validate(ctx: InvocationContext, target: TargetProfile, frameId: string) {
    const saved = this.latest.get(ctx.actor);
    if (!saved || saved.frame.captureId !== frameId || saved.expires <= performance.now() || saved.binding !== binding(target))
      throw stale();
    return saved;
  }

  private guard(ctx: InvocationContext, revision: number) {
    ctx.signal.throwIfAborted();
    if (revision !== this.revision) throw stale();
    if (ctx.grant) this.gateway.access!.service.requireGrant(ctx.grant.id, ctx.grant.clientId);
  }

  private async observe(scope: Scope, target: TargetProfile | undefined, ctx: InvocationContext,
    explicitUia = scope.engine === 'uia'): Promise<Snapshot> {
    const revision = this.revision;
    const owner = ctx.actor;
    this.snapshots.clear(owner);
    if (target) {
      const sample = await this.sample(target, ctx);
      if (sample.frame.width * sample.frame.height > 16_777_216) throw unavailable();
      const view = await readScreen(sample.bytes, scope.template);
      this.guard(ctx, revision);
      this.release(owner);
      this.pin(target, sample, owner);
      return this.snapshots.save(owner, { engine: 'maa', target: target.id, frameId: sample.frame.captureId }, view);
    }
    const desktop = this.gateway.windowsDesktop!;
    let engine: 'uia' | 'cua' = scope.engine === 'uia' ? 'uia' : 'cua';
    const tree = await desktop.inspect({ windowId: scope.windowId, limit: engine === 'uia' ? 150 : 1 }, ctx);
    if (!tree.target) throw stale();
    let view;
    if (engine === 'uia') {
      view = nativeControls(tree);
    } else {
      try {
        view = await cuaWindow(tree.target.processId, tree.windowId);
      } catch (error) {
        // 仅首次自动选型允许改用 UIA，仍须核对最初的窗口身份。
        if (scope.engine || !(error instanceof CuaInitializationError)) throw error;
        this.guard(ctx, revision);
        const fallback = await desktop.inspect({ windowId: tree.windowId, limit: 150 }, ctx);
        if (fallback.windowId !== tree.windowId || JSON.stringify(fallback.target) !== JSON.stringify(tree.target)) throw stale();
        engine = 'uia';
        view = nativeControls(fallback);
      }
    }
    // UIA 的 Invoke 可能改变前台。自动降级仅用于读取，轮询不能把自动选型变成显式授权。
    if (engine === 'uia' && !explicitUia) for (const item of view.elements) item.actionable = false;
    this.guard(ctx, revision);
    return this.snapshots.save(owner, { engine, target: 'host', windowId: tree.windowId, identity: tree.target }, view);
  }

  private async wait(scope: Scope & { text?: string; timeoutMs?: number }, target: TargetProfile | undefined, ctx: InvocationContext) {
    const deadline = performance.now() + (scope.timeoutMs ?? 5000);
    const revision = this.revision;
    let { windowId, engine } = scope;
    while (true) {
      this.guard(ctx, revision);
      const view = await this.observe({ ...scope, windowId, engine }, target, ctx, scope.engine === 'uia');
      engine = view.engine;
      windowId ??= view.windowId;
      const matched = view.elements.some(item => matches(item.name, scope.text ?? scope.template!));
      if (matched || performance.now() >= deadline) return { ...view, matched };
      await pause(150, undefined, { signal: ctx.signal });
    }
  }

  private async select(selector: { target: string; text?: string; ref?: string; afterCapture?: boolean },
    target: TargetProfile | undefined, ctx: InvocationContext) {
    const { saved, item } = this.snapshots.take(ctx.actor, selector.target, selector);
    const afterCapture = selector.afterCapture;
    if (target) {
      const box = item.bounds!;
      const x = Math.floor(box.x + box.width / 2), y = Math.floor(box.y + box.height / 2);
      const frameId = saved.frameId!;
      const { frame } = this.validate(ctx, target, frameId);
      if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) throw stale();
      return this.physical('click', { target: target.id, frameId, x, y, afterCapture }, target, ctx, true);
    }
    const desktop = this.gateway.windowsDesktop!;
    const revision = this.revision;
    const windowId = saved.windowId!;
    const tree = await desktop.inspect({ windowId, limit: saved.engine === 'uia' ? 150 : 1 }, ctx);
    if (!tree.target || JSON.stringify(tree.target) !== JSON.stringify(saved.identity)) throw stale();
    const verify = (view: ReturnType<typeof nativeControls>) => {
      this.guard(ctx, revision);
      if (saved.expires <= performance.now()) throw stale();
      if (selector.text && view.elements.filter(e => e.actionable && matches(e.name, selector.text!)).length !== 1)
        throw stale();
      return locate(view, item);
    };
    desktop.release(ctx.actor);
    const start = performance.now();
    let effect = 'unverified';
    if (saved.engine === 'cua') {
      const result = await cuaWindow(tree.target.processId, windowId, verify);
      if ('effect' in result) effect = String(result.effect);
    } else {
      verify(nativeControls(tree));
      await desktop.invokeControl(windowId, { target: tree.target, automationId: item.automationId!,
        name: item.name, role: item.role }, ctx);
    }
    const outcome = { applied: true, applyMs: performance.now() - start, effect };
    if (!afterCapture) return outcome;
    try {
      await pause(150, undefined, { signal: ctx.signal });
      this.guard(ctx, revision);
      return { ...outcome, ...await desktop.capture({ windowId }, ctx) };
    } catch {
      return { ...outcome, captureError: { code: 'UNAVAILABLE', message: '操作已发送，请单独抓帧核对。' } };
    }
  }

  async invoke(op: ComputerOperation, input: ComputerInput, ctx: InvocationContext) {
    const g = this.gateway;
    if (op === 'list') return this.list(ctx);
    const host = input.target === 'host';
    if (host && !g.windowsDesktop) throw new DeviceError('UNAVAILABLE', '当前 Terminal 没有 Windows 桌面服务。', 503);
    const target = host ? undefined : ctx.target ?? (await g.configStore.read()).targets.find(t => t.id === input.target);
    if (!host && target?.id !== input.target) throw new DeviceError('INVALID_ARGUMENT', '未找到指定档案。');
    if (op === 'snapshot') return this.observe(input, target, ctx);
    if (op === 'wait' && !('frameId' in input && input.frameId)) return this.wait(input, target, ctx);
    if (op === 'batch' && 'steps' in input) {
      // 固定目标并在每步重新检查授权。批处理不会自动重放已发出的输入。
      const revision = this.revision;
      let completed = 0;
      let { windowId, engine } = input;
      if (host) engine ??= 'cua';
      try {
        for (const step of input.steps) {
          this.guard(ctx, revision);
          const scope = { target: input.target, windowId, engine };
          const view = step.op === 'wait' ? await this.wait({ ...scope, text: step.text }, target, ctx)
            : await this.observe(scope, target, ctx);
          engine = view.engine;
          windowId ??= view.windowId;
          if ('matched' in view && !view.matched) return { engine, completed, stopped: true, reason: 'NO_MATCH' };
          if (step.op === 'click') await this.select({ target: input.target, text: step.text }, target, ctx);
          completed++;
        }
        return { engine, completed, stopped: false };
      } catch (error) {
        return { engine, completed, stopped: true, reason: error instanceof DeviceError ? error.code : 'UNKNOWN' };
      }
    }
    if (op === 'click' && (('ref' in input && input.ref) || ('text' in input && input.text)))
      return this.select(input, target, ctx);
    this.snapshots.clear(ctx.actor);
    if (!target && op === 'capture')
      return g.windowsDesktop!.capture({ windowId: 'windowId' in input ? input.windowId : undefined }, ctx);
    if (target && 'windowId' in input) throw new DeviceError('INVALID_ARGUMENT', '被测设备不接受 Windows 窗口编号。');
    if (target && op === 'capture') return this.publish(target, await this.sample(target, ctx), ctx);
    if (op === 'wait' && 'frameId' in input && input.frameId) {
      if (!target) throw stale();
      const saved = this.validate(ctx, target, input.frameId);
      const area = 'region' in input ? input.region : undefined;
      if (area && (area.x + area.w > saved.frame.width || area.y + area.h > saved.frame.height))
        throw new DeviceError('INVALID_ARGUMENT', '比较区域超过截图边界。');
      const baseline = area ? await g.videoManager!.regionDigest(saved.bytes, area) : saved.frame.sha256;
      const deadline = performance.now() + (('timeoutMs' in input && input.timeoutMs) || 5000);
      while (true) {
        const sample = await this.sample(target, ctx);
        if (this.latest.get(ctx.actor) !== saved || sample.frame.width !== saved.frame.width || sample.frame.height !== saved.frame.height)
          throw stale();
        const current = area ? await g.videoManager!.regionDigest(sample.bytes, area) : sample.frame.sha256;
        const matched = current !== baseline && sample.frame.frameTimestamp > saved.frame.frameTimestamp;
        if (matched || performance.now() >= deadline) return { ...this.publish(target, sample, ctx), matched };
        await pause(120, undefined, { signal: ctx.signal });
      }
    }
    return this.physical(op, input as PhysicalInput, target, ctx);
  }

  private async physical(op: ComputerOperation, input: PhysicalInput, target: TargetProfile | undefined,
    ctx: InvocationContext, exactFrame = false) {
    const g = this.gateway;
    if (!target) {
      const desktop = g.windowsDesktop!;
      const windowId = desktop.windowForFrame(ctx.actor, input.frameId);
      return g.desktopInput({ windowId, action: hostAction(op, input), delivery: input.delivery, afterCapture: input.afterCapture }, ctx, true);
    }
    const saved = input.frameId ? this.validate(ctx, target, input.frameId) : undefined;
    if (!('x' in input || 'key' in input || 'text' in input)) throw stale();
    const device = 'x' in input ? target.hid?.mouse : target.hid?.keyboard;
    if (!device?.port || !device.serialNumber || target.serial?.port.toUpperCase() === device.port.toUpperCase())
      throw new DeviceError('FORBIDDEN', '请绑定唯一、独立的键鼠接口。', 403);
    const revision = this.revision;
    const check = (epoch?: number) => {
      if (this.revision !== revision) throw new DeviceError('FORBIDDEN', '外设权限已改变。', 403);
      if (ctx.grant) g.access!.service.requireGrant(ctx.grant.id, ctx.grant.clientId);
      return g.control.checkHid(device.port, actor(ctx), target.id, Boolean(ctx.grant?.policy), epoch);
    };
    const epoch = check('x' in input ? saved?.mouseEpoch : saved?.keyboardEpoch);
    if (saved) {
      const { frame } = await this.sample(target, ctx).catch(error => { this.release(ctx.actor); throw error; });
      if (frame.width !== saved.frame.width || frame.height !== saved.frame.height || (exactFrame && frame.sha256 !== saved.frame.sha256)) {
        this.release(ctx.actor);
        throw stale();
      }
    }
    await checkBinding(device, g.manager);
    if (ctx.grant?.policy) await authorizeAction(ctx.grant, 'computer.' + op, input, g.configStore, g.broker, g.manager);
    else {
      const current = (await g.configStore.read()).targets.find(t => t.id === target.id);
      if (!current || binding(current) !== binding(target)) throw stale();
    }
    check(epoch);
    const existing = g.manager.getSession(device.port);
    if (existing && existing.config.baudRate !== device.baudRate) throw new DeviceError('RESOURCE_BUSY', '键鼠接口的波特率冲突。', 409);
    const session = await g.manager.connect({ port: device.port, baudRate: device.baudRate });
    if (input.frameId) this.validate(ctx, target, input.frameId);
    this.release(ctx.actor);
    const start = performance.now();
    await sendBoardInput(op, input, session, target, saved?.frame, ctx.signal, () => check(epoch));
    const result = { applied: true, applyMs: performance.now() - start };
    if (!input.afterCapture) return result;
    const end = Date.now();
    try {
      do {
        await pause(16, undefined, { signal: ctx.signal });
        const sample = await this.sample(target, ctx);
        if (Date.parse(sample.frame.frameTimestamp) > end) return { ...result, ...this.publish(target, sample, ctx) };
      } while (Date.now() - end < 3000);
      throw unavailable();
    } catch {
      return { ...result, captureError: { code: 'UNAVAILABLE', message: '输入已发出，未取得新的画面，请单独抓帧核对。' } };
    }
  }
}
