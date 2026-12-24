import { ComputerService } from './computer-service.js';
import type { ComputerInput, ComputerOperation } from '../../common/device/computer.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import type { AppConfigStore, CapabilityPermissions } from '../config/store.js';
import type { SerialManager } from '../serial/manager.js';
import type { VideoManager } from '../video/manager.js';
import {
  DEVICE_PROTOCOL,
  DEVICE_PROTOCOL_NAME,
  DeviceError,
  deviceErrorCode,
  newRpcId,
  type DeviceDataFrame,
  type RpcError,
} from '../../common/device/protocol.js';
import { deviceMethod, deviceMethodNamesList, type DeviceMethodSpec } from '../../common/device/methods.js';
import { MAX_STREAM_CREDITS } from '../../common/limits.js';
import { RpcRuntime } from './audit.js';
import { SerialService } from './serial-service.js';
import { HidService } from './hid-service.js';
import { VideoService } from './video-service.js';
import { MediaService } from './media-service.js';
import { validateMediaConfig, type MediaConfig } from '../../common/device/media.js';
import { ConfigService } from './config-service.js';
import { SshService, type SshTarget } from './ssh-service.js';
import { HostService } from './host-service.js';
import { JobService } from './job-service.js';
import { ReliableStreams } from './reliable-streams.js';
import { NetworkService } from './network-service.js';
import { FileService } from './file-service.js';
import type { FileInput, FilePolicy } from '../../common/device/files.js';
import { TelnetService } from './telnet-service.js';
import { powerStatus, setPower } from './power-service.js';
import { MatterService, type MatterAttributePath, type MatterCommandPath } from './matter-service.js';
import type { MatterValue } from '../../common/device/matter.js';
import { SessionBroker, type StreamSink, type SharedSessionView } from './session-broker.js';
import type { TerminalUpdateService } from './terminal-updater.js';
import type { TerminalAccountService } from './account-service.js';
import { BenchControl } from './bench-control.js';
import { allowedMethods, authorizeAction, boundTarget, type GrantContext } from './access-policy.js';
import { AccessError, type AccessPolicy, type DirectEndpoint } from '../../common/device-access.js';
import type { DesktopCaptureParams, DesktopInputParams, DesktopInspectParams, DesktopWindowsParams } from '../../common/device/desktop.js';
import type { WindowsDesktopService } from '../windows-desktop/service.js';
import type { DeviceAccessService } from './device-access.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 2_147_000_000;
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const CANCELLED_MEMORY = 500;

export interface RpcInvokeContext {
  ownsStream?: (id: string) => boolean;
  grant?: GrantContext;
  actor?: string;
  isLocal?: boolean;
  requestScope?: string;
  requestId?: string;
  traceId?: string;
  deadlineMs?: number;
  idempotencyKey?: string;
}

/** 服务端身份证据：唯一 deviceId 与当前是否要求远程 bearer 秘钥。 */
export interface ServerIdentity {
  deviceId: string;
  authRequired: () => boolean;
}

export interface InvocationContext {
  ownsStream?: (id: string) => boolean;
  grant?: GrantContext;
  target?: Awaited<ReturnType<typeof authorizeAction>>;
  actor: string;
  isLocal: boolean;
  requestScope: string;
  requestId: string;
  operationId: string;
  traceId: string;
  timeoutMs: number;
  signal: AbortSignal;
}

interface IdempotencyEntry {
  digest: string;
  expiresAt: number;
  promise: Promise<unknown>;
}

/**
 * `endlesst.device/1` 的唯一 RPC registry：校验参数与结果、治理资源租约、
 * deadline、取消、幂等和审计，然后把方法分派给领域服务。
 * CLI、Web UI 和 cloud relay 共用同一套方法与语义。
 */
export class RpcGateway {
  readonly computer = new ComputerService(this);
  readonly control = new BenchControl();
  readonly reliable = new ReliableStreams();
  readonly network = new NetworkService(this.reliable);
  readonly files: FileService;
  readonly jobs: JobService;
  readonly broker: SessionBroker;
  readonly runtime: RpcRuntime;
  readonly serial: SerialService;
  readonly hid: HidService;
  readonly video: VideoService;
  readonly media = new MediaService();
  readonly config: ConfigService;
  readonly ssh: SshService;
  readonly host: HostService;
  readonly telnet: TelnetService;
  readonly matter: MatterService;
  windowsDesktop?: WindowsDesktopService;
  updates?: TerminalUpdateService;
  desktop?: import('../electron/preferences.js').DesktopSettings;
  account?: TerminalAccountService;
  access?: { direct?: DirectEndpoint; service: DeviceAccessService; prepare(): Promise<string> };
  management?: { agentGet(): Promise<unknown>; agentSet(input: Record<string, unknown>): Promise<unknown>; rotate(): Promise<{ token: string; authRequired: true }> };
  private readonly controllers = new Map<string, AbortController>();
  private readonly cancelledRequests: string[] = [];
  private readonly cancelledSet = new Set<string>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  private permissionsPromise?: Promise<CapabilityPermissions>;
  private sessionRevision = 0;
  private sessionChangeQueued = false;
  private readonly sessionListeners = new Set<(revision: number) => void>();
  onSessionsChanged(listener: (revision: number) => void): () => void { this.sessionListeners.add(listener); return () => this.sessionListeners.delete(listener); }
  private sessionsChanged(): void {
    this.sessionRevision += 1;
    if (this.sessionChangeQueued) return;
    this.sessionChangeQueued = true;
    queueMicrotask(() => { this.sessionChangeQueued = false; for (const listener of this.sessionListeners) listener(this.sessionRevision); });
  }
  private async sessionSnapshot(context: InvocationContext) {
    const sessions: SharedSessionView[] = [...this.broker.sharedSessions(context.actor), ...(this.videoManager?.sharedSessions(context.actor) || [])];
    return { revision: this.sessionRevision, sessions: context.grant?.policy
      ? sessions.filter(item => item.kind === 'serial' && item.port === context.target?.serial?.port) : sessions };
  }
  private async joinSession(sessionId: string, context: InvocationContext) {
    const { sessions } = await this.sessionSnapshot(context);
    const session = sessions.find(session => session.sessionId === sessionId);
    if (!session) throw new DeviceError('SESSION_NOT_FOUND', 'Shared session not found.', 404);
    await this.requirePermission(session.kind === 'serial' ? 'session.open' : session.kind === 'video' ? 'video.list' : `${session.kind}.shell.attach`, {});
    if (session.kind === 'serial') {
      this.broker.joinSerialSession(sessionId, context.actor);
      const record = this.broker.getSession(sessionId)!;
      const serial = this.manager.getSession(record.port)!;
      return this.broker.openSerialStream({ sessionId, actor: context.actor, source: 'rx', cursor: serial.formatOldestCursor() });
    }
    if (session.kind !== 'video') return this.broker.joinShell(sessionId, context.actor);
    const result = await this.openStream({ kind: 'video', deviceId: session.deviceId, expectedSessionId: sessionId }, context) as Record<string, unknown>;
    return { ...result, sessionId };
  }

  constructor(
    readonly manager: SerialManager,
    readonly configStore: AppConfigStore,
    readonly videoManager: VideoManager | undefined = undefined,
    runtime: RpcRuntime = new RpcRuntime(),
    readonly version = 'unknown',
    readonly identity: ServerIdentity,
    matter?: MatterService,
  ) {
    this.runtime = runtime;
    this.broker = new SessionBroker(manager);
    this.serial = new SerialService(manager, configStore, this.broker);
    this.hid = new HidService(manager, configStore, videoManager);
    this.video = new VideoService(videoManager);
    this.config = new ConfigService(configStore);
    this.ssh = new SshService(this.broker);
    this.files = new FileService(this.reliable, configStore, this.ssh);
    this.jobs = new JobService(join(configStore.directory, 'jobs'), this.reliable, this.ssh);
    this.host = new HostService(this.broker);
    this.telnet = new TelnetService(this.broker);
    this.matter = matter ?? new MatterService(join(configStore.directory, 'matter'));
    this.broker.onSessionsChanged(() => this.sessionsChanged());
    this.videoManager?.onSessionsChanged(() => this.sessionsChanged());
  }

  methods(): readonly string[] { return deviceMethodNamesList('desktop').filter(name => this.methodSpec(name)); }

  methodSpec(method: string): DeviceMethodSpec | undefined {
    const spec = deviceMethod(method);
    if (spec?.name.startsWith('desktop.') && !this.windowsDesktop) return undefined;
    if (spec?.name.startsWith('system.desktop.') && !this.desktop) return undefined;
    if (spec?.name.startsWith('system.update.') && !this.updates) return undefined;
    return spec;
  }

  isCancelled(requestId: string, requestScope?: string): boolean {
    return requestScope ? this.cancelledSet.has(requestKey(requestScope, requestId))
      : this.cancelledRequests.some(key => key.endsWith(`\0${requestId}`));
  }

  getStream(streamId: string) { return this.reliable.get(streamId) ?? this.broker.stream(streamId); }

  attachStream(streamId: string, actor: string, sink: StreamSink): void {
    if (this.reliable.get(streamId)) { this.reliable.attach(streamId, actor, sink); return; }
    this.broker.attachStream(streamId, actor, sink);
    this.ssh.markAttached(streamId);
    this.host.markAttached(streamId);
    this.telnet.markAttached(streamId);
  }

  releaseStream(streamId: string, reconnectable = true): void {
    if (this.reliable.get(streamId)) { this.reliable.close(streamId); return; }
    const kind = this.broker.stream(streamId)?.kind;
    this.broker.releaseStream(streamId, reconnectable);
    if (kind === 'ssh') this.ssh.markDetached(streamId);
    if (kind === 'host') this.host.markDetached(streamId);
    if (kind === 'telnet') this.telnet.markDetached(streamId);
  }

  async writeStreamFrame(frame: DeviceDataFrame, actor: string): Promise<number> {
    const reliable = this.reliable.get(frame.streamId);
    if (reliable) {
      await this.requirePermission(`${reliable.capability}.stream`, {});
      return this.reliable.write(frame, actor);
    }
    if (frame.direction !== 'tx') throw new DeviceError('INVALID_FRAME', 'Shell input must use tx direction.');
    const kind = this.broker.stream(frame.streamId)?.kind;
    await this.requirePermission(kind === 'telnet' ? 'telnet.shell.open' : kind === 'host' ? 'host.exec' : 'ssh.exec', {});
    const target = this.broker.prepareShellInput(frame.streamId, actor, frame.sequence);
    const input = { ...frame, streamId: target.streamId, sequence: target.sequence };
    if (kind === 'telnet') return this.telnet.writeFrame(input, target.owner);
    return kind === 'host' ? this.host.writeFrame(input, target.owner) : this.ssh.writeFrame(input, target.owner);
  }

  flushStream(streamId: string, actor: string): void {
    if (this.reliable.get(streamId)) this.reliable.flush(streamId, actor);
    else this.broker.flushStream(streamId, actor);
  }

  releaseStreamsForOwner(actor: string): void { this.reliable.closeMatching(stream => stream.owner === actor); this.broker.releaseStreamsForOwner(actor); }

  async releaseSessionsForOwner(actor: string): Promise<void> {
    this.computer.release(actor);
    this.windowsDesktop?.release(actor);
    this.broker.releaseSharedParticipantsForOwner(actor);
    this.broker.releaseVideoParticipantsForOwner(actor);
    this.ssh.closeForOwner(actor);
    this.host.closeForOwner(actor);
    this.telnet.closeForOwner(actor);
    this.media.closeOwner(actor);
    await this.broker.closeSessionsForOwner(actor);
  }

  cancelRequestsForScope(requestScope: string, requestIds: Iterable<string>): void {
    for (const requestId of requestIds) this.cancelRequest(requestId, requestScope);
  }

  /** 秘钥轮换后使远程持有的 session 失效（本机回环会话保留），返回被关闭的 sessionId。 */
  async invalidateRemoteSessions(): Promise<string[]> {
    this.computer.invalidate();
    this.windowsDesktop?.releaseRemote();
    this.jobs.closeMatching(job => !job.local);
    this.reliable.closeMatching(stream => !stream.local);
    this.broker.releaseRemoteSharedParticipants();
    this.ssh.closeRemote();
    this.host.closeRemote();
    this.telnet.closeRemote();
    this.media.closeRemote();
    return this.broker.closeSessionsForCredentials();
  }

  close(): void {
    this.computer.invalidate();
    this.windowsDesktop?.close();
    this.jobs.closeMatching(() => true);
    this.reliable.closeMatching(() => true);
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.ssh.close();
    this.host.close();
    this.telnet.close();
    this.media.close();
    this.broker.close();
    void this.matter.close().catch(() => {});
  }

  async invoke(method: string, input: unknown, context: RpcInvokeContext = {}): Promise<unknown> {
    const spec = this.methodSpec(method);
    if (!spec) {
      throw new DeviceError('METHOD_NOT_FOUND', `不支持 RPC 方法 ${method}。`, 404, { method });
    }
    const requestId = normalizeId(context.requestId) ?? newRpcId();
    const actor = normalizeActor(context.actor) ?? 'local';
    const requestScope = normalizeId(context.requestScope) ?? actor;
    const key = requestKey(requestScope, requestId);
    const traceId = normalizeId(context.traceId) ?? requestId;
    if (this.cancelledSet.has(key)) {
      throw new DeviceError('OPERATION_CANCELLED', 'RPC 操作已被取消。', 499);
    }
    const params = parseParams(spec, input);

    const grant = context.grant;
    const target = grant?.policy ? await authorizeAction(grant, method, params, this.configStore, this.broker, this.manager) : undefined;
    const idempotencyKey = normalizeId(context.idempotencyKey);
    const idempotencyMapKey = idempotencyKey ? `${actor}:${method}:${idempotencyKey}` : undefined;
    const digest = idempotencyMapKey ? digestOf(params) : undefined;
    if (idempotencyMapKey) {
      const existing = this.idempotency.get(idempotencyMapKey);
      if (existing && existing.expiresAt > Date.now()) {
        if (existing.digest !== digest) {
          throw new DeviceError('IDEMPOTENCY_CONFLICT', '相同 idempotencyKey 不能复用不同的参数。', 409);
        }
        return existing.promise;
      }
      this.idempotency.delete(idempotencyMapKey);
    }

    const timeoutMs = normalizeTimeout(context.deadlineMs);
    if (this.controllers.has(key)) throw new DeviceError('INVALID_REQUEST', 'Request ID is already active on this connection.', 409);
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const invocation: InvocationContext = { ownsStream: context.ownsStream, grant, target, actor, isLocal: context.isLocal ?? actor.startsWith('local:'), requestScope, requestId, operationId: newRpcId(), traceId, timeoutMs, signal: controller.signal };
    const promise = this.execute(spec, params, invocation);
    if (idempotencyMapKey) {
      this.idempotency.set(idempotencyMapKey, { digest: digest!, expiresAt: Date.now() + IDEMPOTENCY_TTL_MS, promise });
      const timer = setTimeout(() => {
        const current = this.idempotency.get(idempotencyMapKey);
        if (current?.promise === promise) this.idempotency.delete(idempotencyMapKey);
      }, IDEMPOTENCY_TTL_MS);
      timer.unref?.();
    }
    return promise;
  }

  private async execute(spec: DeviceMethodSpec, params: Record<string, unknown>, context: InvocationContext): Promise<unknown> {
    const startedAt = new Date();
    const resource = this.resourceFor(spec, params);
    this.runtime.journal.record({
      phase: 'started',
      requestId: context.requestId,
      traceId: context.traceId,
      method: spec.name,
      actor: publicActor(context.actor),
      resource,
      startedAt: startedAt.toISOString(),
      inputKeys: Object.keys(params).sort(),
    });

    let release: (() => void) | undefined;
    let operation: Promise<unknown> | undefined;
    let timedOut = false;
    try {
      await this.requirePermission(spec.name, params);
      if (context.grant) {
        try { this.access!.service.requireGrant(context.grant.id, context.grant.clientId); }
        catch { throw new DeviceError('FORBIDDEN', '授权已结束。', 403); }
      }
      this.control.require(spec.name, params, this.broker, context.isLocal ? 'local' : context.actor, context.grant);
      if (resource) release = this.runtime.leases.acquire(resource, context.operationId, context.timeoutMs);
      operation = this.dispatch(spec, params, context).then(async result => {
        const view = result as { streamId?: string; operationId?: string } | undefined;
        if (view?.streamId && this.reliable.get(view.streamId) || spec.name.endsWith('.exec.start')) {
          try { await this.requirePermission(spec.name, params); }
          catch (error) { if (view?.streamId) this.reliable.close(view.streamId); if (view?.operationId) await this.jobs.cancel(view.operationId, context.actor); throw error; }
        }
        return result;
      });
      const result = await withTimeout(
        operation,
        context.timeoutMs,
        context.requestId,
        () => { timedOut = true; this.abort(context.requestScope, context.requestId); },
      );
      this.validateResult(spec, result);
      this.recordFinished(spec, context, resource, startedAt, context.signal.aborted ? 'cancelled' : 'ok');
      return result;
    } catch (error) {
      if (timedOut && release && operation) {
        const deferredRelease = release;
        release = undefined;
        void operation.then(deferredRelease, deferredRelease);
      }
      const failure = toRpcError(error);
      const status = failure.code === 'OPERATION_CANCELLED' ? 'cancelled' : failure.code === 'REQUEST_TIMEOUT' ? 'timeout' : 'error';
      this.recordFinished(spec, context, resource, startedAt, status, failure);
      throw error instanceof DeviceError
        ? error
        : new DeviceError(failure.code, failure.message, (failure.data as { statusCode?: number } | undefined)?.statusCode ?? 500, failure.data);
    } finally {
      release?.();
      const key = requestKey(context.requestScope, context.requestId);
      if (this.controllers.get(key)?.signal === context.signal) this.controllers.delete(key);
    }
  }

  desktopInput(args: DesktopInputParams, context: InvocationContext, consumeFrame = false) {
    const { grant } = context;
    return this.windowsDesktop!.input(args, { ...context, checkGrant: () => {
      if (!grant) return;
      try { this.access!.service.requireGrant(grant.id, grant.clientId); }
      catch { throw new DeviceError('FORBIDDEN', '授权已结束。', 403); }
    } }, consumeFrame);
  }

  private async dispatch(spec: DeviceMethodSpec, params: Record<string, unknown>, context: InvocationContext): Promise<unknown> {
    const input = params;
    if (spec.name.startsWith('computer.'))
      return this.computer.invoke(spec.name.slice(9) as ComputerOperation, params as ComputerInput, context);
    if (/^hid\.(keyboard\.|mouse\.|calibration\.run)/.test(spec.name)) {
      const config = await this.configStore.readHidConfig();
      const device = spec.name.startsWith('hid.keyboard.') ? config.keyboard : config.mouse;
      if (device.port) this.control.checkHid(device.port, context.isLocal ? 'local' : context.actor);
    }
    switch (spec.name) {
      case 'desktop.windows': return this.windowsDesktop!.windows(input as DesktopWindowsParams, context);
      case 'desktop.capture': return this.windowsDesktop!.capture(input as DesktopCaptureParams, context);
      case 'desktop.inspect': return this.windowsDesktop!.inspect(input as DesktopInspectParams, context);
      case 'desktop.input': return this.desktopInput(input as DesktopInputParams, context);
      case 'media.config.get':
      case 'media.config.set': {
        if (!context.isLocal) throw new DeviceError('FORBIDDEN', 'Media configuration requires a local connection');
        if (spec.name === 'media.config.get') return { config: (await this.configStore.read()).media };
        const config = input.config as MediaConfig;
        try { validateMediaConfig(config); } catch (error) { throw new DeviceError('INVALID_ARGUMENT', String(error)); }
        await this.configStore.writeMedia(config);
        this.media.reset();
        await this.media.drained();
        return { configured: true };
      }
      case 'media.source.list': {
        const config = await this.configStore.read();
        return { sources: config.media.sources.map(source => ({ id: source.id, name: source.name,
          video: Boolean(source.video && config.permissions.video), audio: Boolean(source.audio && config.permissions.audio) })).filter(source => source.video || source.audio) };
      }
      case 'media.session.open': {
        const generation = this.media.generation;
        const config = await this.configStore.read();
        if (generation !== this.media.generation) throw new DeviceError('OPERATION_CANCELLED', 'Media settings changed');
        const source = config.media.sources.find(source => source.id === input.sourceId);
        if ((input.tracks as string[]).includes('video') && source?.video && this.videoManager?.isStreamActive(source.video.path))
          throw new DeviceError('RESOURCE_BUSY', 'Video device is already streaming');
        return this.media.open(config.media, input as { sourceId: string; tracks: Array<'video' | 'audio'>; transportPolicy?: 'all' | 'relay' }, context, config.permissions);
      }
      case 'media.session.answer': return this.media.answer(String(input.sessionId), String(input.sdp), context.actor);
      case 'media.session.candidate': return this.media.candidate(String(input.sessionId), String(input.candidate), String(input.mid), context.actor);
      case 'media.session.status': return this.media.status(String(input.sessionId), context.actor);
      case 'media.session.close': return this.media.closeSession(String(input.sessionId), context.actor);
      case 'system.capabilities': {
        const allowed = context.grant?.policy && allowedMethods(context.grant.policy);
        return {
          name: 'endlesst-terminal',
          version: this.version,
          apiVersion: 1,
          protocol: DEVICE_PROTOCOL_NAME,
          wireProtocol: DEVICE_PROTOCOL,
          methods: this.methods().filter(name => !allowed || allowed.has(name)),
          deviceId: this.identity.deviceId,
          authRequired: this.identity.authRequired(),
        };
      }
      case 'system.health': return this.health(context.actor, context.grant?.policy, context.target?.serial?.port);
      case 'system.desktop.get':
      case 'system.desktop.set':
        if (!context.isLocal) throw new DeviceError('FORBIDDEN', '仅本机可以调整后台运行。', 403);
        if (!this.desktop) throw new DeviceError('UNAVAILABLE', '此设置需要使用桌面应用。');
        return spec.name === 'system.desktop.get' ? this.desktop.get() : this.desktop.set(input as { keepRunning: boolean; openAtLogin: boolean });
      case 'system.history': return { events: this.runtime.journal.recent(Number(input.limit ?? 100)) };
      case 'system.update.check':
      case 'system.update.download':
      case 'system.update.install':
        if (!context.isLocal) throw new DeviceError('FORBIDDEN', '仅本机可以更新 Terminal。', 403);
        if (!this.updates) throw new DeviceError('UNAVAILABLE', '当前运行方式不支持桌面更新。');
        if (spec.name === 'system.update.download') await this.requirePermission('system.update.check', input);
        if (spec.name === 'system.update.install') return this.updates.install(context.signal);
        return spec.name === 'system.update.check' ? this.updates.check(context.signal) : this.updates.download(context.signal);
      case 'port.list': {
        const result = await this.serial.listPorts();
        return context.grant?.policy ? { ports: result.ports.filter(port => port.path === context.target?.serial?.port) } : result;
      }
      case 'matter.device.pair': return this.matter.pair(String(input.pairingCode), input.name as string | undefined, context.signal);
      case 'power.status':
      case 'power.set': {
        const target = { host: String(input.host), port: input.port as number | undefined };
        return spec.name === 'power.status' ? powerStatus(target, context.signal)
          : setPower(target, input.state as 'on' | 'off', context.signal);
      }
      case 'matter.device.list': return this.matter.list(context.signal);
      case 'matter.device.inspect': return this.matter.inspect(String(input.nodeId), context.signal);
      case 'matter.device.rename': return this.matter.rename(String(input.nodeId), String(input.name), context.signal);
      case 'matter.device.remove': return this.matter.remove(String(input.nodeId), context.signal);
      case 'matter.device.watch': return this.matter.watch(Number(input.revision), Number(input.timeoutMs ?? 30000), context.signal);
      case 'matter.attribute.read': return this.matter.read(input as unknown as MatterAttributePath, context.signal);
      case 'matter.attribute.write': return this.matter.write(input as unknown as MatterAttributePath, input.value as MatterValue, context.signal);
      case 'matter.command.invoke': return this.matter.invoke(input as unknown as MatterCommandPath, context.signal);
      case 'bench.control': {
        const target = context.target ?? (await this.configStore.read()).targets.find(item => item.id === input.targetId);
        if (!target) throw new DeviceError('INVALID_ARGUMENT', '未找到调试档案。');
        return this.control.change(target, String(input.action), Number(input.durationMs ?? 60000),
          context.isLocal ? 'local' : context.actor, context.isLocal, context.grant);
      }
      case 'config.targets.list': return { targets: context.target ? [context.target] : (await this.configStore.read()).targets };
      case 'config.targets.save': return { target: await this.configStore.saveTarget(input.target as import('../../common/targets.js').TargetProfile) };
      case 'config.targets.delete': return { removed: await this.configStore.deleteTarget(String(input.id)) };
      case 'session.open':
        return this.broker.openSession({
          port: String(input.port),
          baudRate: Number(input.baudRate),
          ...(input.dataBits !== undefined ? { dataBits: Number(input.dataBits) as 5 | 6 | 7 | 8 } : {}),
          ...(input.stopBits !== undefined ? { stopBits: Number(input.stopBits) as 1 | 2 } : {}),
          ...(input.parity !== undefined ? { parity: input.parity as 'none' | 'even' | 'odd' } : {}),
          ...(input.answerCursorQuery !== undefined ? { answerCursorQuery: Boolean(input.answerCursorQuery) } : {}),
        }, context.actor);
      case 'session.list':
      case 'session.watch': return this.sessionSnapshot(context);
      case 'session.resize': {
        const target = this.broker.shellParticipant(String(input.streamId), context.actor);
        if (!['ssh', 'host', 'telnet'].includes(target.kind)) throw new DeviceError('INVALID_ARGUMENT', 'Only shell sessions can be resized.');
        await this.requirePermission(`${target.kind}.shell.resize`, input);
        const service = target.kind === 'host' ? this.host : target.kind === 'telnet' ? this.telnet : this.ssh;
        return { ...service.resizeShell(target.id, target.owner, Number(input.rows), Number(input.cols)), streamId: String(input.streamId) };
      }
      case 'session.join': return this.joinSession(String(input.sessionId), context);
      case 'session.attach': return this.broker.attachSession(String(input.sessionId), context.actor);
      case 'session.inspect': return this.broker.inspectSession(String(input.sessionId), context.actor);
      case 'session.close': return this.broker.closeSession(String(input.sessionId), context.actor);
      case 'stream.open': return this.openStream(input, context);
      case 'stream.credit':
        if (this.reliable.get(String(input.streamId))) return this.reliable.credit(String(input.streamId), context.actor, Number(input.credits));
        return this.broker.creditStream(String(input.streamId), context.actor, Number(input.credits));
      case 'stream.detach': {
        const streamId = String(input.streamId);
        const stream = this.broker.stream(streamId);
        if (!context.ownsStream?.(streamId) || !stream || stream.owner !== context.actor ||
            stream.parentShellId || !['host', 'ssh', 'telnet'].includes(stream.kind))
          throw new DeviceError('FORBIDDEN', '只能分离本连接持有的 Shell。', 403);
        // 先从原 WebSocket 的活动流集合移除，防止旧连接关闭时再次释放已重新附着的 Shell。
        stream.sink?.closed?.({ streamId });
        this.releaseStream(streamId);
        return { streamId, status: 'detached' };
      }
      case 'stream.close': {
        if (!this.reliable.get(String(input.streamId))) return this.broker.closeStream(String(input.streamId), context.actor);
        this.reliable.require(String(input.streamId), context.actor); this.reliable.close(String(input.streamId));
        return { streamId: input.streamId, status: 'closed' };
      }
      case 'stream.shutdown': return this.reliable.shutdown(String(input.streamId), context.actor);
      case 'network.tcp.open': return this.network.open(input as { host: string; port: number; connectTimeoutMs?: number }, context.actor, context.isLocal, context.signal);
      case 'host.file.open': case 'ssh.file.open': return this.files.open(input as FileInput & Partial<SshTarget>, spec.name.startsWith('ssh.') ? 'ssh' : 'host', context.actor, context.isLocal, context.signal);
      case 'host.file.finish': case 'ssh.file.finish': return this.files.finish(String(input.transferId), context.actor, context.signal);
      case 'config.files.get': return { files: (await this.configStore.read()).files };
      case 'config.files.set': {
        if (!context.isLocal) throw new DeviceError('FORBIDDEN', 'Only the local Terminal UI can change transfer roots.');
        const previous = (await this.configStore.read()).files;
        if (JSON.stringify(previous) === JSON.stringify(input.files)) return { files: previous };
        const files = await this.configStore.writeFilePolicy(input.files as FilePolicy);
        this.reliable.closeMatching(stream => stream.kind === 'file');
        return { files };
      }
      case 'serial.write':
        return this.serial.write({
          sessionId: String(input.sessionId),
          data: String(input.data),
          ...(input.encoding !== undefined ? { encoding: String(input.encoding) } : {}),
          ...(input.lineEnding !== undefined ? { lineEnding: input.lineEnding as 'none' | 'lf' | 'cr' | 'crlf' } : {}),
        }, context.actor, context.signal);
      case 'serial.read':
        return this.serial.read({
          sessionId: String(input.sessionId),
          ...(input.lines !== undefined ? { lines: Number(input.lines) } : {}),
          ...(input.cursor !== undefined ? { cursor: String(input.cursor) } : {}),
          ...(input.source !== undefined ? { source: input.source as 'all' | 'rx' } : {}),
        }, context.actor);
      case 'serial.wait':
        return this.serial.wait({
          sessionId: String(input.sessionId),
          pattern: String(input.pattern),
          ...(input.cursor !== undefined ? { cursor: String(input.cursor) } : {}),
          ...(input.source !== undefined ? { source: input.source as 'all' | 'rx' } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: Number(input.timeoutMs) } : {}),
        }, context.actor, context.signal);
      case 'terminal.exec':
        return this.serial.exec({
          sessionId: String(input.sessionId),
          command: String(input.command),
          ...(input.encoding !== undefined ? { encoding: String(input.encoding) } : {}),
          ...(input.expect !== undefined ? { expect: String(input.expect) } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: Number(input.timeoutMs) } : {}),
          ...(input.lineEnding !== undefined ? { lineEnding: input.lineEnding as 'none' | 'lf' | 'cr' | 'crlf' } : {}),
          ...(input.cleanOutput !== undefined ? { cleanOutput: Boolean(input.cleanOutput) } : {}),
          ...(input.answerCursorQuery !== undefined ? { answerCursorQuery: Boolean(input.answerCursorQuery) } : {}),
        }, context.actor, context.signal);
      case 'host.exec.start': case 'ssh.exec.start': return this.jobs.start(spec.name.startsWith('ssh.') ? 'ssh' : 'host', input as never, context.actor, context.isLocal, context.signal);
      case 'operation.get': return this.jobs.get(String(input.operationId), context.actor);
      case 'operation.logs': return this.jobs.logs(String(input.operationId), context.actor, input.stdoutOffset as number | undefined, input.stderrOffset as number | undefined);
      case 'host.exec': return this.host.exec(input as unknown as { command: string; cwd?: string; env?: Record<string, string> }, context.signal);
      case 'telnet.shell.open': {
        const opened = await this.telnet.openShell(input as unknown as { host: string; port?: number; rows?: number; cols?: number }, context.actor, context.isLocal, context.signal);
        try {
          await this.requirePermission('telnet.shell.open', input);
          if (context.signal.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Telnet operation cancelled', 499);
          return opened;
        } catch (error) { if (this.getStream(opened.streamId)) this.telnet.closeShell(opened.streamId, context.actor); throw error; }
      }
      case 'telnet.shell.attach': return this.telnet.attachShell(String(input.streamId), context.actor);
      case 'telnet.shell.resize': return this.telnet.resizeShell(String(input.streamId), context.actor, Number(input.rows), Number(input.cols));
      case 'telnet.shell.close': return this.telnet.closeShell(String(input.streamId), context.actor);
      case 'host.shell.open': return this.host.openShell(input, context.actor, context.isLocal, context.signal);
      case 'host.shell.attach': return this.host.attachShell(String(input.streamId), context.actor);
      case 'host.shell.resize': return this.host.resizeShell(String(input.streamId), context.actor, Number(input.rows), Number(input.cols));
      case 'host.shell.close': return this.host.closeShell(String(input.streamId), context.actor);
      case 'auth.status':
        if (!context.isLocal) throw new DeviceError('FORBIDDEN', '仅本机可以管理鉴权。');
        return { deviceId: this.identity.deviceId, authRequired: this.identity.authRequired() };
      case 'access.invite.create':
      case 'access.clients.list':
      case 'access.revoke':
        if (!context.isLocal) throw new DeviceError('FORBIDDEN', 'Access management requires a local connection');
        if (!this.access) throw new DeviceError('UNAVAILABLE', 'Device access is unavailable');
        try {
          if (spec.name === 'access.clients.list') return this.access.service.list();
          if (spec.name === 'access.revoke') return await this.access.service.revoke(String(input.id));
          const policy = input.policy as AccessPolicy | undefined;
          const direct = input.direct ? this.access.direct : undefined;
          if (input.direct && !direct) throw new AccessError('DIRECT_DISABLED');
          const binding = policy && (await boundTarget(this.configStore, policy)).binding;
          return await this.access.service.create(input.mode as 'session' | 'persistent', direct?.url ?? await this.access.prepare(), policy, binding, direct);
        } catch (error) {
          if (error instanceof AccessError) throw new DeviceError('FORBIDDEN', error.code, 403, { accessError: error.code });
          throw error;
        }
      case 'account.status':
      case 'account.login':
      case 'account.logout':
      case 'account.bind':
        if (!context.isLocal) throw new DeviceError('FORBIDDEN', '仅本机可以登录或管理账号。');
        if (!this.account) throw new DeviceError('UNAVAILABLE', '账号服务尚未初始化。');
        if (spec.name === 'account.login') return this.account.login(String(input.username), String(input.password));
        if (spec.name === 'account.logout') return this.account.logout();
        return spec.name === 'account.bind' ? this.account.bind() : this.account.status();
      case 'auth.rotate':
      case 'config.agent.get':
      case 'config.agent.set': {
        if (!context.isLocal) throw new DeviceError('FORBIDDEN', '仅本机可以管理设备注册与密钥。');
        if (!this.management) throw new DeviceError('UNAVAILABLE', '管理服务尚未初始化。');
        if (spec.name === 'auth.rotate') return this.management.rotate();
        return spec.name === 'config.agent.get' ? this.management.agentGet() : this.management.agentSet(input);
      }
      case 'ssh.hostkey.scan': return this.ssh.scanHostKey(String(input.host), input.port === undefined ? 22 : Number(input.port), context.signal);
      case 'ssh.exec': return this.ssh.exec(input as unknown as SshTarget & { command: string }, context.signal);
      case 'ssh.shell.open': return this.ssh.openShell(input as unknown as SshTarget & { rows?: number; cols?: number }, context.actor, context.isLocal, context.signal);
      case 'ssh.shell.attach': return this.ssh.attachShell(String(input.streamId), context.actor);
      case 'ssh.shell.resize': return this.ssh.resizeShell(String(input.streamId), context.actor, Number(input.rows), Number(input.cols));
      case 'ssh.shell.close': return this.ssh.closeShell(String(input.streamId), context.actor);
      case 'operation.cancel': return input.operationId ? this.jobs.cancel(String(input.operationId), context.actor) : this.cancelRequest(String(input.requestId), context.requestScope);
      case 'hid.config.get': return this.hid.getConfig();
      case 'hid.config.set': return this.hid.setConfig(input.hid as never);
      case 'hid.keyboard.press':
        return this.hid.keyboardPress({
          key: String(input.key),
          ...(input.modifiers !== undefined ? { modifiers: input.modifiers as never } : {}),
          ...(input.holdMs !== undefined ? { holdMs: Number(input.holdMs) } : {}),
        }, context.signal);
      case 'hid.keyboard.combo':
        return this.hid.keyboardCombo({
          keys: input.keys as string[],
          ...(input.holdMs !== undefined ? { holdMs: Number(input.holdMs) } : {}),
        }, context.signal);
      case 'hid.keyboard.type':
        return this.hid.keyboardType({
          text: String(input.text),
          ...(input.intervalMs !== undefined ? { intervalMs: Number(input.intervalMs) } : {}),
        }, context.signal);
      case 'hid.mouse.move':
        return this.hid.mouseMove({
          ...(input.dx !== undefined ? { dx: Number(input.dx) } : {}),
          ...(input.dy !== undefined ? { dy: Number(input.dy) } : {}),
          ...(input.wheel !== undefined ? { wheel: Number(input.wheel) } : {}),
        }, context.signal);
      case 'hid.mouse.click':
        return this.hid.mouseClick({
          ...(input.button !== undefined ? { button: input.button as 'left' | 'right' | 'middle' } : {}),
          ...(input.clicks !== undefined ? { clicks: Number(input.clicks) } : {}),
          ...(input.delayMs !== undefined ? { delayMs: Number(input.delayMs) } : {}),
        }, context.signal);
      case 'hid.mouse.moveTo': return this.hid.mouseMoveTo(input as never, context.signal);
      case 'hid.mouse.clickAt': return this.hid.mouseClickAt(input as never, context.signal);
      case 'hid.calibration.get': return this.hid.calibrationStatus();
      case 'hid.calibration.run':
        return this.hid.runCalibration({
          ...(input.videoDeviceId !== undefined ? { videoDeviceId: String(input.videoDeviceId) } : {}),
          ...(input.width !== undefined ? { width: Number(input.width) } : {}),
          ...(input.height !== undefined ? { height: Number(input.height) } : {}),
          ...(input.settleMs !== undefined ? { settleMs: Number(input.settleMs) } : {}),
        }, context.actor, context.signal);
      case 'video.list': {
        const result = await this.video.list();
        return context.grant?.policy ? { devices: result.devices.filter(device => device.id === context.target?.video?.deviceId) } : result;
      }
      case 'video.capture': return this.video.capture(input as never, Boolean(context.grant?.policy));
      case 'video.stream.start': {
        const result = await this.video.startStream(input as never);
        const device = result.device as { id: string };
        this.videoManager?.setSessionOwner(device.id, context.actor);
        return result;
      }
      case 'video.stream.status': return this.video.status(input as never);
      case 'video.stream.stop': return this.video.stop(input as never);
      case 'config.commands.get': return this.config.commands();
      case 'config.commands.set': return this.config.setCommands(input.commands as unknown[]);
      case 'config.permissions.get': return this.config.permissions();
      case 'config.permissions.set': {
        if (!context.isLocal) {
          throw new DeviceError('FORBIDDEN', '只有 Terminal 本机 UI 可以修改能力权限。', 403);
        }
        if (typeof (input.permissions as Record<string, unknown>).matter !== 'boolean') {
          throw new DeviceError('INVALID_ARGUMENT', 'Desktop permissions require the matter field');
        }
        const result = await this.config.setPermissions(input.permissions as CapabilityPermissions);
        this.permissionsPromise = Promise.resolve(result.permissions);
        this.reliable.closeMatching(stream => !result.permissions[stream.capability]);
        this.jobs.closeMatching(job => !result.permissions[job.view.kind]);
        this.media.permissions(result.permissions);
        if (!result.permissions.video) this.broker.releaseVideoParticipantsForOwner();
        if (!result.permissions.video || !result.permissions.hid || !result.permissions.host) this.computer.invalidate();
        if (!result.permissions.host) this.windowsDesktop?.close();
        await this.media.drained();
        this.sessionsChanged();
        if (!result.permissions.ssh) this.ssh.close();
        if (!result.permissions.host) this.host.close();
        if (!result.permissions.network) this.telnet.close();
        await this.matter.setEnabled(result.permissions.matter);
        return result;
      }
      case 'config.serialProfile.get': return this.config.serialProfile(String(input.port));
      case 'config.serialProfile.set':
        return this.config.setSerialProfile(String(input.port), {
          ...(input.defaultLineEnding !== undefined ? { defaultLineEnding: input.defaultLineEnding as never } : {}),
          ...(input.defaultPromptPattern !== undefined ? { defaultPromptPattern: String(input.defaultPromptPattern) } : {}),
          ...(input.cleanOutput !== undefined ? { cleanOutput: Boolean(input.cleanOutput) } : {}),
        });
      default:
        throw new DeviceError('METHOD_NOT_FOUND', `不支持 RPC 方法 ${spec.name}。`, 404);
    }
  }

  private async openStream(input: Record<string, unknown>, context: InvocationContext): Promise<unknown> {
    if ((input.kind ?? 'serial') === 'video') {
      const deviceId = input.deviceId === undefined ? undefined : String(input.deviceId);
      if (!deviceId) throw new DeviceError('INVALID_ARGUMENT', 'video stream 需要 deviceId。');
      const manager = this.video.require();
      // 视频流按设备复用；stream 只是该设备帧的 RPC 出口。
      if (input.expectedSessionId) {
        if (manager.getStreamStatus(deviceId).sessionId !== input.expectedSessionId) throw new DeviceError('SESSION_NOT_FOUND', 'Video session has ended.', 404);
      } else await manager.ensureStream(deviceId, {
        ...(input.width !== undefined ? { width: Number(input.width), height: Number(input.height) } : {}),
      }, Boolean(context.grant?.policy));
      manager.setSessionOwner(deviceId, context.actor);
      const stream = this.broker.openVideoStream(deviceId, context.actor, creditValue(input.credits));
      this.broker.setStreamDetach(stream.streamId, manager.addStreamFrameListener(deviceId, frame => {
        // 普通预览在重连时可按名称恢复。限权订阅不得跟随到另一采集卡。
        if (context.grant?.policy && manager.getStreamStatus(deviceId).currentDeviceId !== deviceId) {
          this.broker.releaseStream(stream.streamId, false);
          return;
        }
        this.broker.deliverVideoFrame(stream.streamId, frame, new Date().toISOString());
      }));
      this.broker.replaceDetachedVideoParticipants(stream.streamId);
      const status = manager.getStreamStatus(deviceId);
      return { ...stream, sessionId: status.sessionId, ...(status.width !== undefined ? { width: status.width, height: status.height } : {}) };
    }
    if (input.sessionId === undefined) throw new DeviceError('INVALID_ARGUMENT', 'sessionId 是必填字段。');
    return this.broker.openSerialStream({
      sessionId: String(input.sessionId),
      actor: context.actor,
      source: (input.source ?? 'all') as 'all' | 'rx' | 'tx',
      ...(input.cursor !== undefined ? { cursor: String(input.cursor) } : {}),
      ...(input.credits !== undefined ? { credits: creditValue(input.credits) } : {}),
    });
  }

  private async requirePermission(method: string, params: Record<string, unknown>): Promise<void> {
    if ((method === 'video.capture' || method === 'video.stream.start' || (method === 'stream.open' && params.kind === 'video')) &&
        typeof params.deviceId === 'string' && this.media.busy(params.deviceId)) throw new DeviceError('RESOURCE_BUSY', 'Video device has an active media session');
    let capability: keyof CapabilityPermissions | undefined;
    if (method.startsWith('computer.') && method !== 'computer.list') {
      if (params.target === 'host') capability = 'host';
      else {
        capability = 'video';
        if (method !== 'computer.capture' && method !== 'computer.snapshot' && method !== 'computer.wait') await this.requirePermission('hid.input', {});
      }
    }
    else if (method.startsWith('ssh.')) capability = 'ssh';
    else if (method.startsWith('power.')) capability = 'power';
    else if (method.startsWith('matter.')) capability = 'matter';
    else if (method.startsWith('telnet.')) capability = 'network';
    else if (method.startsWith('hid.')) capability = 'hid';
    else if (method.startsWith('video.')) capability = 'video';
    else if (['session.list', 'session.watch', 'session.join', 'session.resize'].includes(method)) return;
    else if (method.startsWith('serial.') || method.startsWith('session.') || method === 'terminal.exec' || method === 'port.list') capability = 'serial';
    else if (method.startsWith('host.') || method.startsWith('desktop.') || ['system.update.download', 'system.update.install'].includes(method)) capability = 'host';
    else if (method === 'system.update.check') capability = 'network';
    else if (method.startsWith('net.') || method.startsWith('network.')) capability = 'network';
    else if (method === 'stream.open') capability = params.kind === 'video' ? 'video' : 'serial';
    else if (method === 'stream.credit' || method === 'stream.shutdown') {
      const reliable = this.reliable.get(String(params.streamId));
      if (reliable) capability = reliable.capability;
      const kind = this.broker.stream(String(params.streamId))?.kind;
      if (kind) capability = kind === 'telnet' ? 'network' : kind;
    }
    if (!capability) return;
    const permissions = await (this.permissionsPromise ??= this.configStore.readPermissions());
    if (!permissions[capability]) throw new DeviceError('FORBIDDEN', `${capability} 能力已在 Terminal 中关闭。`, 403, { capability });
  }

  /** 串口写入和关闭按物理端口互斥；其余方法由方法表声明资源。 */
  private resourceFor(spec: DeviceMethodSpec, params: Record<string, unknown>): string | undefined {
    if (spec.name === 'serial.write' || spec.name === 'terminal.exec' || spec.name === 'session.close') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
      const port = sessionId ? this.broker.getSession(sessionId)?.port : undefined;
      return `serial:${port ?? 'unknown'}`;
    }
    return spec.resource?.(params);
  }

  private health(actor: string, policy?: AccessPolicy, port?: string): Record<string, unknown> {
    return {
      status: 'ok',
      protocol: DEVICE_PROTOCOL_NAME,
      uptimeMs: Math.round(process.uptime() * 1000),
      version: this.version,
      sessions: this.broker.listSessions(actor).filter(session => !policy || session.port === port),
      leases: policy ? [] : this.runtime.leases.snapshot(),
      ...(!policy && this.videoManager ? { video: { stream: this.videoManager.getStreamStatus() } } : {}),
    };
  }

  private cancelRequest(requestId: string, requestScope: string): { requestId: string; cancelled: boolean; active: boolean } {
    const key = requestKey(requestScope, requestId);
    const controller = this.controllers.get(key);
    this.rememberCancelled(key);
    controller?.abort(new DeviceError('OPERATION_CANCELLED', 'RPC 操作已被取消。', 499));
    this.controllers.delete(key);
    return { requestId, cancelled: true, active: Boolean(controller) };
  }

  /** deadline 触发的中止：不记入 cancelled，超时响应仍需送回客户端。 */
  private abort(requestScope: string, requestId: string): void {
    const key = requestKey(requestScope, requestId);
    this.controllers.get(key)?.abort();
    this.controllers.delete(key);
  }

  private rememberCancelled(key: string): void {
    if (this.cancelledSet.has(key)) return;
    this.cancelledSet.add(key);
    this.cancelledRequests.push(key);
    while (this.cancelledRequests.length > CANCELLED_MEMORY) {
      const oldest = this.cancelledRequests.shift()!;
      this.cancelledSet.delete(oldest);
    }
  }

  private validateResult(spec: DeviceMethodSpec, result: unknown): void {
    const parsed = spec.result.safeParse(result);
    if (parsed.success) return;
    throw new DeviceError('INTERNAL_ERROR', `${spec.name} 的返回结果不符合 common schema。`, 500, {
      issues: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`),
    });
  }

  private recordFinished(
    spec: DeviceMethodSpec,
    context: InvocationContext,
    resource: string | undefined,
    startedAt: Date,
    status: 'ok' | 'error' | 'timeout' | 'cancelled',
    failure?: RpcError,
  ): void {
    const finishedAt = new Date();
    this.runtime.journal.record({
      phase: status === 'timeout' ? 'timeout' : status === 'cancelled' ? 'cancelled' : 'finished',
      requestId: context.requestId,
      traceId: context.traceId,
      method: spec.name,
      actor: publicActor(context.actor),
      resource,
      status,
      ...(failure ? { errorCode: failure.code, errorMessage: failure.message } : {}),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      elapsedMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    });
  }
}

function parseParams(spec: DeviceMethodSpec, input: unknown): Record<string, unknown> {
  const value = input === undefined || input === null ? {} : input;
  const parsed = spec.params.safeParse(value);
  if (!parsed.success) {
    throw new DeviceError('INVALID_ARGUMENT', `${spec.name} 参数无效：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'params'} ${issue.message}`).join('; ')}`, 400, {
      issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })),
    });
  }
  return parsed.data as Record<string, unknown>;
}

function creditValue(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const credits = Number(value);
  return Math.max(1, Math.min(MAX_STREAM_CREDITS, Math.trunc(credits)));
}

export function rpcErrorFromUnknown(error: unknown): RpcError {
  const failure = toRpcError(error);
  return {
    code: failure.code,
    message: failure.message,
    data: failure.data,
  };
}

function toRpcError(error: unknown): RpcError {
  if (error instanceof DeviceError) {
    return { code: error.code, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) };
  }
  if (error instanceof z.ZodError) {
    return { code: 'INVALID_ARGUMENT', message: error.message };
  }
  const code = deviceErrorCode((error as { code?: unknown })?.code, 'DEVICE_ERROR');
  return { code, message: error instanceof Error ? error.message : String(error) };
}

function normalizeId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= 128 ? normalized : undefined;
}

function requestKey(actor: string, requestId: string): string { return `${actor}\0${requestId}`; }

function publicActor(actor: string): string { return actor.replace(/:client:[0-9a-f]{32}$/, ''); }

function normalizeActor(value: string | undefined): string | undefined {
  const normalized = normalizeId(value);
  return normalized ? normalized.slice(0, 256) : undefined;
}

function normalizeTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new DeviceError('INVALID_ARGUMENT', 'deadlineMs 必须是 1 到 2147000000 之间的整数。');
  }
  return value;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, requestId: string, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new DeviceError('REQUEST_TIMEOUT', `RPC 请求 ${requestId} 超过 ${timeoutMs}ms 期限。`, 504));
          onTimeout();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`);
  return `{${entries.join(',')}}`;
}
