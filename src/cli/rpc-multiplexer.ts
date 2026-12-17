import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { DEVICE_PROTOCOL, decodeDeviceDataFrame, encodeDeviceDataFrame, rpcRequestSchema } from '../common/device/protocol.js';
import { DeviceClient, CliError } from './client.js';

/** 本机命令复用同一上游 RPC 连接；按本机连接管理请求、二进制流与媒体会话归属。 */
export async function startRpcMultiplexer(upstream: DeviceClient) {
  const token = randomBytes(32).toString('hex'), bearer = Buffer.from(`Bearer ${token}`);
  const server = createServer((_req, response) => { response.writeHead(404); response.end(); });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, handleProtocols: protocols => protocols.has(DEVICE_PROTOCOL) ? DEVICE_PROTOCOL : false });
  const owners = new Map<string, WebSocket>();
  const mediaOwners = new Map<string, WebSocket>();
  const closeMedia = (sessionId: string) => upstream.call('media.session.close', { sessionId }, 2000).catch(() => {});
  server.on('upgrade', (request, socket, head) => {
    const authorization = Buffer.from(request.headers.authorization ?? '');
    if (request.url !== '/ws' || request.headers.origin || authorization.length !== bearer.length || !timingSafeEqual(authorization, bearer)) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws, request));
  });
  wss.on('connection', socket => {
    const requests = new Map<string, string>(), streams = new Map<string, () => void>();
    const send = (value: unknown) => { if (socket.readyState !== WebSocket.OPEN) return; if (socket.bufferedAmount > 4 * 1024 * 1024) { socket.close(1013, 'Local consumer is too slow.'); return; } socket.send(Buffer.isBuffer(value) ? value : JSON.stringify(value)); };
    const notification = (message: Record<string, any>) => send(message);
    upstream.notifications.add(notification);
    const shells = new Set<string>();
    const attach = (id: string) => {
      if (owners.has(id) && owners.get(id) !== socket) throw new CliError('RESOURCE_BUSY', 'Stream is attached to another local client.', 1);
      if (streams.has(id)) return;
      owners.set(id, socket);
      streams.set(id, upstream.subscribeStream(id, event => {
        send('payload' in event ? encodeDeviceDataFrame(event as Parameters<typeof encodeDeviceDataFrame>[0]) : event);
        if (!('payload' in event) && event.method === 'stream.closed') { streams.get(id)?.(); streams.delete(id); shells.delete(id); owners.delete(id); }
      }));
    };
    socket.on('message', (raw, binary) => {
      if (binary) {
        try { const frame = decodeDeviceDataFrame(Buffer.from(raw as Buffer)); if (owners.get(frame.streamId) !== socket) throw new Error('Stream is not attached to this client.'); upstream.sendStreamFrame(frame); }
        catch { socket.close(1008, 'Invalid stream input.'); } return;
      }
      let value: unknown;
      try { value = JSON.parse(raw.toString()); } catch { socket.close(1007); return; }
      const parsed = rpcRequestSchema.safeParse(value);
      if (!parsed.success) { send({ jsonrpc: '2.0', id: null, error: { code: 'INVALID_REQUEST', message: 'Invalid RPC request.' } }); return; }
      const request = parsed.data, id = String(request.id), upstreamId = randomUUID(), params = { ...(request.params as Record<string, unknown> ?? {}) };
      const mediaSessionId = request.method.startsWith('media.session.') && typeof params.sessionId === 'string' ? params.sessionId : undefined;
      if (requests.size >= 128 || requests.has(id)) { send({ jsonrpc: '2.0', id: request.id, error: { code: 'RESOURCE_BUSY', message: 'Local request limit reached or request ID reused.' } }); return; }
      if (typeof params.streamId === 'string' && owners.has(params.streamId) && owners.get(params.streamId) !== socket) { send({ jsonrpc: '2.0', id: request.id, error: { code: 'FORBIDDEN', message: 'Stream belongs to another local client.' } }); return; }
      if (mediaSessionId !== undefined && mediaOwners.get(mediaSessionId) !== socket) {
        send({ jsonrpc: '2.0', id: request.id, error: { code: 'FORBIDDEN', message: 'Media session does not belong to this local client.' } }); return;
      }
      if (request.method === 'operation.cancel' && typeof params.requestId === 'string') {
        const mapped = requests.get(params.requestId); if (!mapped) { send({ jsonrpc: '2.0', id: request.id, result: { requestId: params.requestId, cancelled: false } }); return; } params.requestId = mapped;
      }
      requests.set(id, upstreamId);
      void upstream.call<Record<string, unknown>>(request.method, params, request.deadlineMs ?? 30000, { id: upstreamId, traceId: request.traceId, idempotencyKey: request.idempotencyKey }).then(result => {
        if (typeof result?.streamId === 'string' && (request.method.startsWith('desktop.') || request.method.startsWith('computer.') || /(?:open|attach|join|start)$/.test(request.method))) {
          if (socket.readyState !== WebSocket.OPEN) { void upstream.call('stream.close', { streamId: result.streamId }).catch(() => {}); return; }
          if (/^(host|ssh|telnet)\.shell\.(open|attach)$/.test(request.method)) shells.add(result.streamId);
          attach(result.streamId);
        }
        if (request.method === 'media.session.open') {
          const sessionId = (result?.session as { sessionId?: unknown } | undefined)?.sessionId;
          if (typeof sessionId === 'string') {
            const owner = mediaOwners.get(sessionId);
            if (owner && owner !== socket) throw new CliError('FORBIDDEN', 'Media session belongs to another local client.', 3);
            if (socket.readyState !== WebSocket.OPEN) { void closeMedia(sessionId); return; }
            mediaOwners.set(sessionId, socket);
          }
        }
        if (request.method === 'media.session.close' && mediaSessionId !== undefined) mediaOwners.delete(mediaSessionId);
        if (request.method === 'operation.cancel' && 'requestId' in result) result.requestId = (request.params as Record<string, unknown>).requestId;
        send({ jsonrpc: '2.0', id: request.id, result });
      }).catch(error => {
        if (mediaSessionId !== undefined && error instanceof CliError && error.code === 'SESSION_NOT_FOUND') mediaOwners.delete(mediaSessionId);
        send({ jsonrpc: '2.0', id: request.id, error: { code: error instanceof CliError ? error.code : 'UNAVAILABLE', message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });
      }).finally(() => requests.delete(id));
    });
    socket.once('close', () => {
      upstream.notifications.delete(notification);
      for (const [streamId, unsubscribe] of streams) {
        unsubscribe(); owners.delete(streamId);
        // 本地 CLI 退出与关闭远端 Shell 是两个操作。主 Shell 沿用服务端断线保留期限。
        const method = shells.has(streamId) ? 'stream.detach' : 'stream.close';
        void upstream.call(method, { streamId }).catch(error => {
          if (method === 'stream.detach' && error instanceof CliError && error.code === 'METHOD_NOT_FOUND')
            return upstream.call('stream.close', { streamId }).catch(() => {});
        });
      }
      for (const [sessionId, owner] of mediaOwners) {
        if (owner !== socket) continue;
        mediaOwners.delete(sessionId);
        void closeMedia(sessionId);
      }
      for (const requestId of requests.values()) void upstream.call('operation.cancel', { requestId }).catch(() => {});
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token, async close() { for (const client of wss.clients) client.terminate(); await new Promise<void>(resolve => wss.close(() => resolve())); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
