import { MAX_REQUEST_BODY_BYTES } from '../common/limits.js';
import {
  DEVICE_PROTOCOL,
  deviceClientProtocol,
  DEVICE_PROTOCOL_NAME,
  decodeDeviceDataFrame,
  encodeDeviceDataFrame,
  rpcRequest,
  rpcResponseSchema,
  type RpcResponse,
  type DeviceDataFrame,
} from '../common/device/protocol.js';
import { deviceMethod } from '../common/device/methods.js';
import { isValidDeviceId } from '../common/identity.js';
import { randomUUID } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import type { ConnectionDiagnostics } from '../common/cloud/diagnostics.js';

export class CliError extends Error {
  constructor(public readonly code: string, message: string, public readonly exitCode: number, public readonly data?: unknown) { super(message); }
}

const PARAM_ERROR_CODES = new Set(['INVALID_ARGUMENT', 'INVALID_CURSOR', 'INVALID_REQUEST', 'PAYLOAD_TOO_LARGE']);
const COMMUNICATION_ERROR_CODES = new Set([
  'FORBIDDEN',
  'UNAVAILABLE',
  'REQUEST_TIMEOUT',
  'CONNECTION_FAILED',
  'CONNECTION_CLOSED',
  'INCOMPATIBLE_SERVER',
  'UNKNOWN_SERVER',
]);

function exitCodeFor(code: string, status?: number): number {
  if (PARAM_ERROR_CODES.has(code)) return 2;
  if (COMMUNICATION_ERROR_CODES.has(code)) return 3;
  if (status === 401 || status === 403) return 3;
  return 1;
}

function rawText(raw: RawData): string {
  return Buffer.isBuffer(raw) ? raw.toString('utf8') : Buffer.from(raw as ArrayBuffer).toString('utf8');
}

interface CapabilitySnapshot {
  socket: WebSocket;
  expectedDeviceId?: string;
  version: string;
  methods: readonly string[];
}

/** 只使用 `endlesst.device/1` WebSocket RPC；CLI 不直接打开串口，也不使用 HTTP action。 */
export class DeviceClient {
  readonly url: URL;
  /**
   * 释放复用连接；cloud 内联隧道会覆盖为整条隧道的关闭。
   * 常驻隧道附着的客户端不覆盖此方法：只关本进程的 WS，不动隧道。
   */
  dispose = async (): Promise<void> => { await this.closeSharedSocket(); };
  /** cloud 连接实际采用的数据通道；严格 P2P 探测成功后才标记为 p2p。 */
  transport?: 'relay' | 'p2p' | 'turn' | 'direct';
  connectionDiagnostics?: () => ConnectionDiagnostics;
  /** 已配对条目的 deviceId；system.capabilities 返回不同 ID 时拒绝继续操作。 */
  expectedDeviceId?: string;
  clientId = randomUUID().replaceAll('-', '');
  private readonly sessions = new Map<string, string>();
  /** 单条命令内的多次 RPC 复用同一条 WS，按请求 id 多路复用。 */
  private sharedSocket: WebSocket | null = null;
  private capabilitySnapshot?: CapabilitySnapshot;
  private opening?: Promise<WebSocket>;
  readonly traffic = { sentBytes: 0, receivedBytes: 0 };
  private byteBudget?: { start: number; limit: number };
  private readonly streamListeners = new Map<string, (message: DeviceDataFrame | Record<string, any>) => void>();
  readonly notifications = new Set<(message: Record<string, any>) => void>();
  /** 共享连接建立时使用的 clientId；身份变化时重建连接。 */
  private sharedSocketClientId?: string;
  private readonly pendingCalls = new Map<string, { resolve: (value: unknown) => void; reject: (error: CliError) => void; timer: NodeJS.Timeout }>();
  private disposed = false;

  constructor(address: string, private readonly token?: string, private readonly tls?: import('ws').ClientOptions) {
    try {
      this.url = new URL(address);
      if (!['http:', 'https:', 'ws:', 'wss:'].includes(this.url.protocol) || this.url.username || this.url.password || this.url.search || this.url.hash) throw new Error();
      if (this.url.protocol === 'ws:') this.url.protocol = 'http:';
      if (this.url.protocol === 'wss:') this.url.protocol = 'https:';
      if (!this.url.pathname.endsWith('/')) this.url.pathname += '/';
    } catch {
      throw new CliError('INVALID_URL', '服务地址必须是 http(s) URL，且不包含凭据、查询参数或片段。', 2);
    }
  }

  socketUrl(): string {
    const url = new URL('ws', this.url);
    url.protocol = this.url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = '/ws';
    url.search = '';
    return url.toString();
  }

  headers(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  protocols(): string[] { return [DEVICE_PROTOCOL, deviceClientProtocol(this.clientId)]; }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000, options: { id?: string; traceId?: string; idempotencyKey?: string } = {}): Promise<T> {
    const spec = deviceMethod(method);
    if (!spec) throw new CliError('METHOD_NOT_FOUND', `不支持 RPC 方法 ${method}。`, 2);
    const id = options.id ?? randomUUID();
    const payload = JSON.stringify({ ...rpcRequest(id, method, params), ...options, id, deadlineMs: timeoutMs });
    if (Buffer.byteLength(payload, 'utf8') > MAX_REQUEST_BODY_BYTES) throw new CliError('PAYLOAD_TOO_LARGE', 'RPC 请求超过载荷限制。', 2);
    const socket = await this.connection(timeoutMs);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new CliError('REQUEST_TIMEOUT', 'WebSocket RPC 请求超时；写入可能已执行，请先检查 system.health 或 session.inspect。', 3));
      }, timeoutMs);
      this.pendingCalls.set(id, {
        timer,
        resolve: resolve as (value: unknown) => void,
        reject: error => reject(error),
      });
      try { this.countBytes(Buffer.byteLength(payload), true); socket.send(payload); }
      catch (error) {
        this.pendingCalls.delete(id);
        clearTimeout(timer);
        reject(error instanceof CliError ? error : new CliError('CONNECTION_CLOSED', 'RPC 连接已关闭。', 3));
      }
    });
  }

  /** 惰性建立并复用共享 RPC 连接；断开后下一次调用自动重连，clientId 变化时重建。 */
  private connection(timeoutMs: number): Promise<WebSocket> {
    if (this.opening) return this.opening;
    const pending = this.openConnection(timeoutMs);
    this.opening = pending;
    void pending.finally(() => { if (this.opening === pending) this.opening = undefined; }).catch(() => {});
    return pending;
  }

  private openConnection(timeoutMs: number): Promise<WebSocket> {
    if (this.disposed) return Promise.reject(new CliError('CONNECTION_CLOSED', 'RPC 连接已关闭。', 3));
    const existing = this.sharedSocket;
    if (existing && existing.readyState === WebSocket.OPEN && this.sharedSocketClientId === this.clientId) return Promise.resolve(existing);
    if (existing) {
      // 探活（如 cloud 隧道建立期的 capabilities）可能用早期身份开了连接；
      // 身份已变（持久 clientId 就位）时必须换新连接，否则会话参与权会错绑到随机身份上。
      this.sharedSocket = null;
      this.sharedSocketClientId = undefined;
      try { existing.terminate(); } catch { /* 忽略 */ }
    }
    return new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(this.socketUrl(), this.protocols(), {
        handshakeTimeout: Math.min(12_000, timeoutMs),
        ...this.tls, headers: this.headers(),
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { socket.terminate(); } catch { /* 忽略 */ }
        reject(new CliError('CONNECTION_FAILED', '连接服务超时。', 3));
      }, Math.min(12_000, timeoutMs) + 2000);
      const fail = (error: CliError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // 失败路径主动断开底层连接：对无响应端点（如隧道被拒）ws 不一定回收 socket。
        try { socket.terminate(); } catch { /* 忽略 */ }
        reject(error);
      };
      socket.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.disposed) {
          try { socket.close(); } catch { /* 忽略 */ }
          reject(new CliError('CONNECTION_CLOSED', 'RPC 连接已关闭。', 3));
          return;
        }
        this.sharedSocket = socket;
        this.sharedSocketClientId = this.clientId;
        socket.on('message', (raw: RawData, isBinary: boolean) => this.onRpcMessage(socket, raw, isBinary));
        socket.once('close', () => this.onRpcClosed(socket));
        resolve(socket);
      });
      socket.once('unexpected-response', (_request, response) => {
        // 握手被拒绝时带上 HTTP 状态，便于区分鉴权失败和连接失败。
        const status = response.statusCode ?? 0;
        fail(new CliError(
          status === 401 || status === 403 ? 'AUTH_FAILED' : 'CONNECTION_FAILED',
          status === 401 || status === 403 ? '服务拒绝了 WebSocket 鉴权，请检查 token。' : `WebSocket 握手失败（${status}）。`,
          3,
        ));
      });
      socket.once('error', () => fail(new CliError('CONNECTION_FAILED', '无法连接服务，请检查服务是否启动及地址配置。', 3)));
    });
  }

  private onRpcMessage(socket: WebSocket, raw: RawData, isBinary: boolean): void {
    const size = Buffer.isBuffer(raw) ? raw.length : Array.isArray(raw) ? raw.reduce((n, part) => n + part.length, 0) : raw.byteLength;
    try { this.countBytes(size, false); } catch (error) {
      for (const pending of this.pendingCalls.values()) { clearTimeout(pending.timer); pending.reject(error as CliError); } this.pendingCalls.clear();
      for (const [streamId, listener] of this.streamListeners) listener({ method: 'stream.closed', params: { streamId, error: { code: (error as CliError).code, message: (error as Error).message } } });
      socket.terminate(); return;
    }
    if (isBinary) {
      try { const frame = decodeDeviceDataFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)); this.streamListeners.get(frame.streamId)?.(frame); }
      catch { socket.terminate(); }
      return;
    }
    let value: unknown;
    try { value = JSON.parse(rawText(raw)); }
    catch {
      // 协议层垃圾帧：连接已不可信，终止并让所有在途请求走重连。
      this.sharedSocket = null;
      for (const pending of this.pendingCalls.values()) {
        clearTimeout(pending.timer);
        pending.reject(new CliError('INVALID_RESPONSE', '服务返回了无效 RPC JSON。', 3));
      }
      this.pendingCalls.clear();
      try { socket.terminate(); } catch { /* 忽略 */ }
      return;
    }
    const parsed = rpcResponseSchema.safeParse(value);
    if (!parsed.success) {
      const event = value as { method?: string; params?: { streamId?: string } };
      if (event?.params?.streamId) this.streamListeners.get(event.params.streamId)?.(event);
      else for (const listener of this.notifications) listener(event);
      return;
    }
    const pending = this.pendingCalls.get(String(parsed.data.id));
    if (!pending) return;
    this.pendingCalls.delete(String(parsed.data.id));
    clearTimeout(pending.timer);
    const response = parsed.data as RpcResponse;
    if (response.error) {
      const status = Number((response.error.data as { statusCode?: number } | undefined)?.statusCode);
      pending.reject(new CliError(response.error.code, response.error.message, exitCodeFor(response.error.code, Number.isFinite(status) ? status : undefined), response.error.data));
    } else pending.resolve(response.result);
  }

  private onRpcClosed(socket: WebSocket): void {
    if (this.sharedSocket && this.sharedSocket !== socket) return;
    if (this.sharedSocket === socket) {
      this.sharedSocket = null;
      this.sharedSocketClientId = undefined;
    }
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CliError('CONNECTION_CLOSED', 'RPC 连接已关闭。', 3));
    }
    this.pendingCalls.clear();
    for (const [streamId, listener] of this.streamListeners) listener({ method: 'stream.closed', params: { streamId, error: { code: 'CONNECTION_CLOSED', message: 'RPC connection closed.' } } });
  }

  subscribeStream(streamId: string, listener: (message: DeviceDataFrame | Record<string, any>) => void): () => void {
    if (this.streamListeners.has(streamId)) throw new CliError('RESOURCE_BUSY', 'Stream already has a consumer.', 1);
    this.streamListeners.set(streamId, listener);
    return () => this.streamListeners.delete(streamId);
  }

  sendStreamFrame(frame: DeviceDataFrame): void {
    if (!this.sharedSocket || this.sharedSocket.readyState !== WebSocket.OPEN) throw new CliError('CONNECTION_CLOSED', 'RPC connection closed.', 3);
    if (this.sharedSocket.bufferedAmount > 4 * 1024 * 1024) throw new CliError('RESOURCE_BUSY', 'RPC send buffer is full.', 3);
    const encoded = encodeDeviceDataFrame(frame); this.countBytes(encoded.length, true); this.sharedSocket.send(encoded);
  }

  setRelayBudget(limit?: number): void {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new CliError('INVALID_ARGUMENT', 'Relay budget must be a nonnegative integer.', 2);
    this.byteBudget = limit !== undefined && this.transport !== 'direct' && this.transport !== 'p2p' && this.transport !== undefined ? { start: this.traffic.sentBytes + this.traffic.receivedBytes, limit } : undefined;
  }
  private countBytes(bytes: number, outgoing: boolean): void {
    if (!outgoing) this.traffic.receivedBytes += bytes;
    if (this.byteBudget && this.traffic.sentBytes + this.traffic.receivedBytes + (outgoing ? bytes : 0) - this.byteBudget.start > this.byteBudget.limit) throw new CliError('RELAY_BUDGET_EXCEEDED', 'Relay RPC byte budget exceeded; reconnect to inspect transfer state.', 3);
    if (outgoing) this.traffic.sentBytes += bytes;
  }

  private async closeSharedSocket(): Promise<void> {
    this.disposed = true;
    const socket = this.sharedSocket;
    this.sharedSocket = null;
    this.sharedSocketClientId = undefined;
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CliError('CONNECTION_CLOSED', 'RPC 连接已关闭。', 3));
    }
    this.pendingCalls.clear();
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>(resolve => {
      socket.once('close', resolve);
      try { socket.close(); } catch { resolve(); }
      setTimeout(() => {
        try { socket.terminate(); } catch { /* 忽略 */ }
        resolve();
      }, 500).unref();
    });
  }

  async capabilities(timeoutMs = 5000): Promise<{ name: string; version: string; apiVersion: number; protocol: string; methods: string[]; deviceId?: string; authRequired?: boolean }> {
    this.capabilitySnapshot = undefined;
    const socket = await this.connection(timeoutMs);
    const value = await this.call<{ name?: string; version?: string; apiVersion?: number; methods?: string[]; protocol?: string; deviceId?: unknown; authRequired?: unknown }>('system.capabilities', {}, timeoutMs);
    if (value?.protocol !== DEVICE_PROTOCOL_NAME || !Array.isArray(value.methods)) {
      throw new CliError('INCOMPATIBLE_SERVER', '服务不支持 endlesst.device/1。', 3);
    }
    // 旧版服务端可能缺席 deviceId/authRequired；配对校验只在服务端给出有效 ID 时进行。
    const deviceId = isValidDeviceId(value.deviceId) ? value.deviceId : undefined;
    if (this.expectedDeviceId && deviceId && this.expectedDeviceId !== deviceId) {
      throw new CliError(
        'DEVICE_MISMATCH',
        `目标设备 ID 与配对不符：期望 ${this.expectedDeviceId}，实际 ${deviceId}；请核对 Cloud 的设备身份并重新配对。`,
        3,
      );
    }
    const version = value.version ?? 'unknown';
    if (socket === this.sharedSocket && socket.readyState === WebSocket.OPEN) {
      this.capabilitySnapshot = { socket, expectedDeviceId: this.expectedDeviceId, version, methods: [...value.methods] };
    }
    return {
      name: value.name ?? 'endlesst-terminal',
      version,
      apiVersion: value.apiVersion ?? 1,
      protocol: value.protocol,
      methods: value.methods,
      ...(deviceId ? { deviceId } : {}),
      ...(typeof value.authRequired === 'boolean' ? { authRequired: value.authRequired } : {}),
    };
  }

  async health(): Promise<unknown> { return this.call('system.health', {}, 5000); }

  /** 同一条 RPC 连接复用握手时已验证的能力表。显式查询 capabilities 仍读取实时结果。 */
  async requireCapabilities(methods: string[]): Promise<void> {
    const snapshot = this.capabilitySnapshot;
    const capabilities = snapshot && snapshot.socket === this.sharedSocket && snapshot.socket.readyState === WebSocket.OPEN
      && this.sharedSocketClientId === this.clientId && snapshot.expectedDeviceId === this.expectedDeviceId
      ? snapshot : await this.capabilities();
    const missing = methods.filter(method => !capabilities.methods.includes(method));
    if (missing.length) {
      const hint = missing.some(method => method.startsWith('session.')) ? ' Select a Terminal device that provides shared sessions.' : '';
      throw new CliError('INCOMPATIBLE_SERVER', `Terminal ${capabilities.version} does not support ${missing.join(', ')}.${hint}`, 3);
    }
  }

  async history(limit = 100): Promise<unknown> { return this.call('system.history', { limit }, 5000); }

  rememberSession(port: string, sessionId: string): void { this.sessions.set(port, sessionId); }

  forgetSession(port: string): void { this.sessions.delete(port); }

  /** 按端口加入已有 session：写入者共享端口，读取者只读观察。 */
  async resolveSession(port: string, access: 'writer' | 'observer' | 'member' = 'writer'): Promise<string> {
    const health = await this.health() as { sessions?: Array<{ sessionId: string; port: string; status: string; mode?: string; baudRate?: number }> };
    const session = (health.sessions ?? []).find(item => item.port === port);
    if (!session) {
      this.sessions.delete(port);
      throw new CliError('SESSION_NOT_FOUND', `串口 ${port} 尚未连接，请先执行 serial connect。`, 1);
    }
    if (access === 'member' && !session.mode) {
      throw new CliError('FORBIDDEN', `当前 CLI 未加入串口 ${port} 的会话。`, 3);
    }
    if (access === 'observer' && !session.mode) {
      await this.call('session.attach', { sessionId: session.sessionId });
    }
    if (access === 'writer' && (!['owner', 'writer'].includes(session.mode ?? '') || session.status !== 'connected')) {
      if (!session.baudRate) throw new CliError('SESSION_DISCONNECTED', `串口 ${port} 缺少波特率，请重新执行 serial connect。`, 1);
      await this.call('session.open', { port, baudRate: session.baudRate });
    }
    this.sessions.set(port, session.sessionId);
    return session.sessionId;
  }

  /**
   * serial watch：`stream.open` 建立 credit 流，每收到一帧就补充额度，
   * 结束时 `stream.close`。输出为 NDJSON，载荷保留原始字节的 base64。
   */
  async watch(port: string, durationMs: number | undefined, onEvent: (event: unknown) => void): Promise<void> {
    const sessionId = await this.resolveSession(port);
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.socketUrl(), this.protocols(), { handshakeTimeout: 10_000, ...this.tls, headers: this.headers() });
      const pending = new Map<string, Record<string, unknown>>();
      let streamId: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stopping = false;
      let nextId = 1;
      const send = (method: string, params: Record<string, unknown>) => socket.send(JSON.stringify(rpcRequest(String(nextId++), method, params)));
      const stop = () => {
        if (stopping) return;
        stopping = true;
        if (streamId && socket.readyState === WebSocket.OPEN) send('stream.close', { streamId });
        socket.close();
      };
      process.once('SIGINT', stop);
      socket.on('open', () => {
        send('stream.open', { sessionId, source: 'all' });
        if (durationMs !== undefined) timer = setTimeout(stop, durationMs);
      });
      socket.on('message', (raw: RawData, isBinary: boolean) => {
        if (isBinary) {
          try {
            const frame = decodeDeviceDataFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
            const meta = pending.get(frame.payloadId);
            pending.delete(frame.payloadId);
            onEvent({ ...(meta ?? {}), dataBase64: Buffer.from(frame.payload).toString('base64') });
            if (streamId) send('stream.credit', { streamId, credits: 1 });
          } catch (error) {
            reject(new CliError('INVALID_EVENT', `服务返回了无效二进制帧：${(error as Error).message}`, 3));
            stop();
          }
          return;
        }
        let value: Record<string, unknown>;
        try { value = JSON.parse(rawText(raw)) as Record<string, unknown>; }
        catch { reject(new CliError('INVALID_EVENT', '服务返回了无效的串口事件。', 3)); stop(); return; }
        if (value.error) {
          process.exitCode = exitCodeFor(String((value.error as { code?: string }).code ?? 'DEVICE_ERROR'));
          stop();
          return;
        }
        if (value.method === 'stream.event') {
          const params = value.params as Record<string, unknown>;
          pending.set(String(params.payloadId), params);
          return;
        }
        if (value.method === 'stream.overflow') {
          process.exitCode = 1;
          onEvent({ method: 'stream.overflow', ...(value.params as Record<string, unknown>) });
          return;
        }
        if (value.result && typeof value.result === 'object' && 'streamId' in value.result) {
          streamId = String((value.result as { streamId: string }).streamId);
        }
      });
      socket.once('error', () => reject(new CliError('CONNECTION_FAILED', '串口事件连接失败。', 3)));
      socket.on('close', code => {
        clearTimeout(timer);
        process.removeListener('SIGINT', stop);
        if (!stopping) reject(new CliError('CONNECTION_CLOSED', `串口事件连接已关闭（${code}）。`, 3));
        else resolve();
      });
    });
  }

  /** 宿主机和 SSH shell 共用二进制流，服务端持有实际会话。 */
  async shell(input: Record<string, unknown>, onData: (data: Buffer) => void, kind: 'ssh' | 'host' | 'telnet' = 'ssh'): Promise<void> {
    if (typeof input.sessionId === 'string') {
      await this.requireCapabilities(['session.list', 'session.join', 'session.resize']);
      const catalog = await this.call<{ sessions: Array<{ sessionId: string; kind: string }> }>('session.list');
      const session = catalog.sessions.find(session => session.sessionId === input.sessionId);
      if (!session || !['ssh', 'host', 'telnet'].includes(session.kind)) throw new CliError('INVALID_ARGUMENT', 'Use session attach for SSH, Telnet or host shells.', 2);
    }
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.socketUrl(), this.protocols(), { handshakeTimeout: 10_000, ...this.tls, headers: this.headers() });
      let streamId: string | undefined;
      let nextId = 1;
      let sequence = 0;
      let stopping = false;
      let settled = false;
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      const wasRaw = Boolean(process.stdin.isRaw);
      const send = (method: string, params: Record<string, unknown>): string => {
        const id = String(nextId++);
        socket.send(JSON.stringify({ ...rpcRequest(id, method, params), deadlineMs: 30_000 }));
        return id;
      };
      const shared = typeof input.sessionId === 'string';
      let openId = '';
      let closeId = '';
      const cleanup = () => {
        clearTimeout(closeTimer);
        process.stdin.off('data', onInput);
        process.stdin.off('end', stop);
        process.stdout.off('resize', onResize);
        process.off('SIGINT', stop);
        if (process.stdin.isTTY && !wasRaw) process.stdin.setRawMode(false);
        process.stdin.pause();
      };
      const finish = (error?: CliError) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (socket.readyState === WebSocket.OPEN) socket.close();
        if (error) reject(error); else resolve();
      };
      const stop = () => {
        if (stopping) return;
        stopping = true;
        if (streamId && socket.readyState === WebSocket.OPEN) {
          closeId = send(shared ? 'stream.close' : `${kind}.shell.close`, { streamId });
          closeTimer = setTimeout(() => finish(), 1500);
        } else finish();
      };
      const onResize = () => {
        if (streamId && socket.readyState === WebSocket.OPEN) {
          send(shared ? 'session.resize' : `${kind}.shell.resize`, { streamId, rows: process.stdout.rows ?? 24, cols: process.stdout.columns ?? 80 });
        }
      };
      const onInput = (raw: Buffer | string) => {
        if (!streamId || socket.readyState !== WebSocket.OPEN) return;
        const data = Buffer.from(raw);
        for (let offset = 0; offset < data.length; offset += 256 * 1024) {
          if (socket.bufferedAmount > 4 * 1024 * 1024) {
            finish(new CliError('RESOURCE_BUSY', 'Shell 输入队列已满。', 1));
            return;
          }
          socket.send(encodeDeviceDataFrame({
            streamId,
            payloadId: randomUUID(),
            sequence: ++sequence,
            direction: 'tx',
            payload: data.subarray(offset, offset + 256 * 1024),
          }));
        }
      };
      socket.on('open', () => { openId = send(shared ? 'session.join' : `${kind}.shell.open`, shared ? { sessionId: input.sessionId } : input); });
      socket.on('message', (raw: RawData, isBinary: boolean) => {
        if (isBinary) {
          try {
            const frame = decodeDeviceDataFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
            if (frame.streamId !== streamId || frame.direction !== 'rx') return;
            onData(Buffer.from(frame.payload));
            send('stream.credit', { streamId, credits: 1 });
          } catch (error) { finish(new CliError('INVALID_EVENT', `Shell 输出帧无效：${(error as Error).message}`, 3)); }
          return;
        }
        let value: Record<string, unknown>;
        try { value = JSON.parse(rawText(raw)) as Record<string, unknown>; }
        catch { finish(new CliError('INVALID_RESPONSE', 'Shell RPC 返回了无效 JSON。', 3)); return; }
        if (value.method === 'stream.closed' && (value.params as { streamId?: string })?.streamId === streamId) { finish(); return; }
        if (value.method === 'stream.overflow' && (value.params as { streamId?: string })?.streamId === streamId) {
          finish(new CliError('RESOURCE_BUSY', 'Shell 输出缓冲区溢出。', 1)); return;
        }
        if (value.method === 'stream.ack') {
          const ack = value.params as { error?: { code: string; message: string } };
          if (ack.error) finish(new CliError(ack.error.code, ack.error.message, exitCodeFor(ack.error.code)));
          return;
        }
        if (value.id === openId && value.result && typeof value.result === 'object') {
          const result = value.result as { streamId: string; kind?: string };
          streamId = String(result.streamId);
          if (shared) {
            if (!['ssh', 'host', 'telnet'].includes(result.kind || '')) {
              send('stream.close', { streamId });
              finish(new CliError('INVALID_ARGUMENT', 'Use serial watch/write or media stream/capture for this session kind.', 2)); return;
            }
            kind = result.kind as 'ssh' | 'host' | 'telnet';
          }
          if (process.stdin.isTTY && !wasRaw) process.stdin.setRawMode(true);
          process.stdin.resume();
          process.stdin.on('data', onInput);
          process.stdin.once('end', stop);
          process.stdout.on('resize', onResize);
          process.once('SIGINT', stop);
          return;
        }
        if (value.id === closeId && closeId) { finish(); return; }
        if (value.error && value.id === openId) {
          const error = value.error as { code: string; message: string };
          finish(new CliError(error.code, error.message, exitCodeFor(error.code)));
        }
      });
      socket.on('unexpected-response', (_request, response) => finish(new CliError('AUTH_FAILED', `Shell RPC 握手失败（${response.statusCode ?? 0}）。`, 3)));
      socket.once('error', () => finish(new CliError('CONNECTION_FAILED', '无法连接 Terminal Shell RPC。', 3)));
      socket.once('close', code => {
        if (!settled) finish(stopping ? undefined : new CliError('CONNECTION_CLOSED', `Shell RPC 连接已关闭（${code}）。`, 3));
      });
    });
  }

}

/** 请求期限预算：包含命令自身 timeoutMs 和进程开销。 */
export function operationBudget(method: string, input: Record<string, unknown>): number {
  let budget = Number(input.timeoutMs ?? (method.startsWith('video.') ? 5000 : 10000));
  if (method === 'computer.batch') budget = 60000;
  if (method === 'matter.device.pair') budget = 120000;
  if (method === 'hid.keyboard.type') budget = String(input.text ?? '').length * (Number(input.intervalMs ?? 5) + 10);
  return Math.min(2_147_000_000, Math.max(30000, budget + 5000));
}
