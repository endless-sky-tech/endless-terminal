import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { Server, IncomingMessage } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import {
  DEVICE_PROTOCOL,
  DEVICE_CLIENT_PROTOCOL_PREFIX,
  DeviceError,
  decodeDeviceDataFrame,
  encodeDeviceDataFrame,
  rpcEvent,
  rpcOverflowEvent,
  rpcFailure,
  rpcNotificationSchema,
  rpcRequestSchema,
  rpcResult,
  rpcStreamAck,
  rpcStreamClosed,
  type RpcId,
} from '../../common/device/protocol.js';
import type { TokenSource } from './auth.js';
import { currentToken, hasBearerToken, isLocalAddress } from './auth.js';
import { rpcErrorFromUnknown, type RpcGateway } from '../services/rpc-gateway.js';
import { MAX_DEVICE_FRAME_BYTES, MAX_REQUEST_BODY_BYTES } from '../../common/limits.js';
import type { MemberGrants } from '../../common/cloud/member-access.js';
import type { DeviceAccessService } from '../services/device-access.js';

const MAX_SOCKET_BUFFER_BYTES = 4 * 1024 * 1024;

function rawBuffer(value: RawData): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) return Buffer.concat(value);
  return Buffer.from(value as ArrayBuffer);
}

/**
 * 握手鉴权：未配置 token 时不校验；已配置时回环连接免 token，
 * 远程连接必须带 `Authorization: Bearer <token>`（不接受 URL 查询参数）。
 */
export function authorizeDeviceConnection(
  req: IncomingMessage,
  tokenSource: TokenSource,
  localCheck: (address: string) => boolean = isLocalAddress,
): boolean {
  const token = currentToken(tokenSource);
  if (!token || localCheck(req.socket.remoteAddress ?? '')) return true;
  return hasBearerToken(req.headers.authorization, token);
}

/** actor 只保留凭据指纹，避免 token 进入审计日志和设备动作上下文。 */
function actorFor(req: IncomingMessage, clientId: string): string {
  const authorization = req.headers.authorization;
  if (authorization?.startsWith('Bearer ')) {
    return `token:${createHash('sha256').update(authorization.slice(7)).digest('hex').slice(0, 16)}:client:${clientId}`;
  }
  return `local:${req.socket.remoteAddress ?? 'unknown'}:client:${clientId}`;
}

function send(socket: WebSocket, value: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
}

function protocolSet(value: string | string[] | undefined): Set<string> {
  const text = Array.isArray(value) ? value.join(',') : value ?? '';
  return new Set(text.split(',').map(item => item.trim()).filter(Boolean));
}

function clientIdFor(protocols: Set<string>): string | undefined {
  const clients = [...protocols].filter(value => value.startsWith(DEVICE_CLIENT_PROTOCOL_PREFIX));
  if (clients.length !== 1) return undefined;
  const id = clients[0].slice(DEVICE_CLIENT_PROTOCOL_PREFIX.length);
  return /^[0-9a-f]{32}$/.test(id) ? id : undefined;
}

/** 浏览器页面只能从当前服务端来源调用本机 RPC；无 Origin 的原生客户端仍由凭据鉴权。 */
export function authorizeDeviceOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const target = new URL(`http://${req.headers.host ?? ''}`);
    const source = new URL(origin);
    if (!['http:', 'https:'].includes(source.protocol) || source.host !== target.host) return false;
    const hostname = target.hostname.replace(/^\[|\]$/g, '');
    if (isLocalAddress(req.socket.remoteAddress ?? '') && hostname !== 'localhost' && !isLocalAddress(hostname)) return false;
    return true;
  } catch { return false; }
}

/**
 * `/ws` 使用 `endlesst.device.v1` 子协议承载 `endlesst.device/1` JSON-RPC 和二进制帧。
 * 本机回环连接免 token，远程连接必须携带 Bearer token（不使用 URL 查询参数）。
 */
export function setupDeviceRpc(
  httpServer: Server | import('node:https').Server,
  gateway: RpcGateway,
  token: TokenSource,
  memberGrants?: MemberGrants,
  deviceAccess?: DeviceAccessService,
  direct = false,
): { invalidateRemote(): void; invalidateActor(actor: string): void; close(): Promise<void> } {
  const grantFor = (req: IncomingMessage) => deviceAccess?.authenticate(
    req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '',
    clientIdFor(protocolSet(req.headers['sec-websocket-protocol'])), direct);
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    maxPayload: MAX_REQUEST_BODY_BYTES,
    perMessageDeflate: false,
    handleProtocols: protocols => protocols.has(DEVICE_PROTOCOL) ? DEVICE_PROTOCOL : false,
    verifyClient: (info, done) => {
      if (!authorizeDeviceOrigin(info.req)) done(false, 403, 'Forbidden');
      else if (direct) {
        if (grantFor(info.req)) done(true);
        else done(false, 401, 'Unauthorized');
      }
      else if (authorizeDeviceConnection(info.req, token) || memberGrants?.accepts(
        info.req.headers.authorization?.startsWith('Bearer ') ? info.req.headers.authorization.slice(7) : '',
        clientIdFor(protocolSet(info.req.headers['sec-websocket-protocol'])),
      ) || deviceAccess?.accepts(
        info.req.headers.authorization?.startsWith('Bearer ') ? info.req.headers.authorization.slice(7) : '',
        clientIdFor(protocolSet(info.req.headers['sec-websocket-protocol'])),
      )) done(true);
      else done(false, 401, 'Unauthorized');
    },
  });
  const clients = new Set<WebSocket>();
  // 远程客户端单独登记：秘钥轮换只需要断开它们，本机回环连接不受影响。
  const remoteClients = new Set<WebSocket>();
  const actors = new Map<WebSocket, string>();
  const ownerConnections = new Map<string, number>();
  const ownerCleanup = new Map<string, NodeJS.Timeout>();
  let closing: Promise<void> | undefined;

  wss.on('connection', (socket, req) => {
    clients.add(socket);
    const grant = grantFor(req);
    if (direct && !grant) { socket.terminate(); return; }
    const isLocal = !direct && !grant && isLocalAddress(req.socket.remoteAddress ?? '');
    if (!isLocal) remoteClients.add(socket);
    const clientId = clientIdFor(protocolSet(req.headers['sec-websocket-protocol']));
    const actor = actorFor(req, clientId ?? randomUUID().replaceAll('-', ''));
    actors.set(socket, actor);
    const requestScope = randomUUID();
    const releaseOwnerOnDisconnect = Boolean(req.headers.origin) || !clientId;
    if (releaseOwnerOnDisconnect) {
      const pending = ownerCleanup.get(actor);
      if (pending) clearTimeout(pending);
      ownerCleanup.delete(actor);
      ownerConnections.set(actor, (ownerConnections.get(actor) ?? 0) + 1);
    }
    let watchingSessions = false;
    const stopSessionWatch = gateway.onSessionsChanged(revision => {
      if (watchingSessions) send(socket, { jsonrpc: '2.0', method: 'session.changed', params: { revision } });
    });
    const activeStreams = new Set<string>();
    const activeRequests = new Map<string, number>();
    const flushTimer = setInterval(() => {
      for (const streamId of activeStreams) gateway.flushStream(streamId, actor);
    }, 50);
    flushTimer.unref?.();
    if (!protocolSet(req.headers['sec-websocket-protocol']).has(DEVICE_PROTOCOL)) {
      socket.close(1002, 'endlesst.device/1 is required');
      return;
    }

    const attachStream = (streamId: string): void => {
      try {
        gateway.attachStream(streamId, actor, {
          canSend(bytes) {
            // 大于常规发送窗口的完整视频帧在缓冲排空后单独发送，避免永久卡在队列。
            return socket.readyState === WebSocket.OPEN && bytes <= MAX_DEVICE_FRAME_BYTES && (
              socket.bufferedAmount === 0 || socket.bufferedAmount + bytes + 1024 <= MAX_SOCKET_BUFFER_BYTES
            );
          },
          event(meta) { send(socket, rpcEvent(meta)); },
          overflow(meta) { send(socket, rpcOverflowEvent(meta)); },
          closed(meta) { activeStreams.delete(meta.streamId); send(socket, rpcStreamClosed(meta)); },
          ended(meta) { send(socket, { jsonrpc: '2.0', method: 'stream.eof', params: meta }); },
          frame(frame) {
            if (socket.readyState !== WebSocket.OPEN) return;
            socket.send(encodeDeviceDataFrame({
              streamId: frame.streamId,
              payloadId: frame.payloadId,
              sequence: frame.sequence,
              direction: frame.direction,
              payload: frame.payload,
            }), error => {
              if (error) socket.terminate();
              else gateway.flushStream(streamId, actor);
            });
          },
        });
        activeStreams.add(streamId);
      } catch (error) {
        send(socket, rpcFailure(null, rpcErrorFromUnknown(error)));
      }
    };

    socket.on('message', (raw, isBinary) => {
      if (grant) {
        try { deviceAccess!.requireGrant(grant.id, grant.clientId); }
        catch { socket.terminate(); return; }
      }
      if (isBinary) {
        if (grant?.policy && !grant.policy.actions.includes('host.exec')) { socket.terminate(); return; }
        try {
          const frame = decodeDeviceDataFrame(rawBuffer(raw));
          void gateway.writeStreamFrame(frame, actor).then(bytesWritten => {
            send(socket, rpcStreamAck({
              streamId: frame.streamId,
              payloadId: frame.payloadId,
              sequence: frame.sequence,
              bytesWritten,
            }));
          }).catch(error => {
            send(socket, rpcStreamAck({
              streamId: frame.streamId,
              payloadId: frame.payloadId,
              sequence: frame.sequence,
              error: rpcErrorFromUnknown(error),
            }));
          });
        } catch (error) {
          const failure = error instanceof DeviceError ? error : new DeviceError('INVALID_FRAME', '无效的二进制设备帧。');
          send(socket, rpcFailure(null, { code: failure.code, message: failure.message }));
        }
        return;
      }
      if (rawBuffer(raw).byteLength > MAX_REQUEST_BODY_BYTES) {
        send(socket, rpcFailure(null, { code: 'PAYLOAD_TOO_LARGE', message: 'RPC 请求超过载荷限制。' }));
        return;
      }
      let value: unknown;
      try { value = JSON.parse(rawBuffer(raw).toString('utf8')); }
      catch { send(socket, rpcFailure(null, { code: 'PARSE_ERROR', message: 'RPC JSON 无法解析。' })); return; }
      const request = rpcRequestSchema.safeParse(value);
      const notification = request.success ? undefined : rpcNotificationSchema.safeParse(value);
      if (!request.success && !notification?.success) {
        send(socket, rpcFailure(null, { code: 'INVALID_REQUEST', message: 'RPC 请求格式无效。' }));
        return;
      }
      const parsedNotification = notification?.success ? notification.data : undefined;
      const method = request.success ? request.data.method : parsedNotification!.method;
      const params = request.success ? request.data.params : parsedNotification!.params;
      const id = request.success ? request.data.id as RpcId : undefined;
      const requestId = request.success ? String(id) : randomUUID();
      activeRequests.set(requestId, (activeRequests.get(requestId) ?? 0) + 1);
      if (!grant?.policy && method === 'session.watch') watchingSessions = true;
      void gateway.invoke(method, params, {
        actor,
        isLocal, grant, ownsStream: id => activeStreams.has(id),
        requestScope,
        requestId,
        deadlineMs: request.success ? request.data.deadlineMs : undefined,
        traceId: request.success ? request.data.traceId : undefined,
        idempotencyKey: request.success ? request.data.idempotencyKey : undefined,
      }).then(result => {
        if (!request.success || gateway.isCancelled(requestId, requestScope)) return;
        send(socket, rpcResult(id!, result));
        if (result && typeof result === 'object' && 'streamId' in result && (gateway.reliable.get(String(result.streamId)) || ['session.join', 'stream.open', 'ssh.shell.open', 'ssh.shell.attach', 'host.shell.open', 'host.shell.attach', 'telnet.shell.open', 'telnet.shell.attach'].includes(method))) {
          attachStream(String((result as { streamId: string }).streamId));
        }
      }).catch(error => {
        if (request.success && !gateway.isCancelled(requestId, requestScope)) send(socket, rpcFailure(id!, rpcErrorFromUnknown(error)));
      }).finally(() => {
        const remaining = (activeRequests.get(requestId) ?? 1) - 1;
        if (remaining > 0) activeRequests.set(requestId, remaining);
        else activeRequests.delete(requestId);
      });
    });

    socket.on('close', code => {
      stopSessionWatch();
      clearInterval(flushTimer);
      gateway.cancelRequestsForScope(requestScope, activeRequests.keys());
      gateway.media.closeScope(requestScope);
      activeRequests.clear();
      for (const streamId of activeStreams) gateway.releaseStream(streamId, code !== 1000 && code !== 1001);
      activeStreams.clear();
      clients.delete(socket);
      actors.delete(socket);
      remoteClients.delete(socket);
      if (releaseOwnerOnDisconnect) {
        const remaining = (ownerConnections.get(actor) ?? 1) - 1;
        if (remaining > 0) ownerConnections.set(actor, remaining);
        else if (!closing) {
          ownerConnections.delete(actor);
          const timer = setTimeout(() => {
            ownerCleanup.delete(actor);
            if (!ownerConnections.has(actor)) void gateway.releaseSessionsForOwner(actor).catch(() => {});
          }, 30_000);
          timer.unref?.();
          ownerCleanup.set(actor, timer);
        }
      }
    });
    socket.on('error', () => { /* close handles cleanup */ });
  });

  return {
    // 秘钥轮换只终止远程客户端，本机回环连接与监听继续保留。
    invalidateRemote() {
      for (const socket of remoteClients) socket.terminate();
    },
    invalidateActor(actor: string) {
      for (const [socket, owner] of actors) if (owner === actor) socket.terminate();
    },
    close() {
      if (closing) return closing;
      closing = new Promise<void>((resolve, reject) => {
        wss.close(error => error ? reject(error) : resolve());
      });
      for (const timer of ownerCleanup.values()) clearTimeout(timer);
      ownerCleanup.clear();
      ownerConnections.clear();
      // HTTP server.close 不会关闭升级后的 WebSocket，退出前必须释放全部客户端。
      for (const socket of clients) socket.terminate();
      return closing;
    },
  };
}
