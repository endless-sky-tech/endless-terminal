import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { mediaAsset } from './runtime.js';
import { CliError, type DeviceClient } from './client.js';
import { deviceMethod } from '../common/device/methods.js';

const assets = new Set(['media.html', 'media-viewer.js', 'media-client.js', 'device-rpc.js', 'i18n.js', 'locales.js']);
const methods = new Set(['media.source.list', 'media.session.open', 'media.session.answer', 'media.session.candidate', 'media.session.status', 'media.session.close']);

/** CLI 只代理规范 RPC 信令；浏览器直接与 Terminal 建立媒体连接。 */
export async function startMediaViewer(client: DeviceClient, options: { sourceId?: string; tracks?: string[]; transportPolicy?: string } = {}) {
  const prefix = `/${randomBytes(24).toString('hex')}/`;
  const peers = new Set<WebSocket>(), sessions = new Set<string>();
  const content = new Map([...assets].map(name => [name, mediaAsset(name)]));
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const name = url.pathname.slice(prefix.length);
    if (request.method !== 'GET' || !url.pathname.startsWith(prefix) || !assets.has(name)) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': name.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    response.end(content.get(name));
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 96 * 1024, handleProtocols: protocols => protocols.has('endlesst.device.v1') ? 'endlesst.device.v1' : false });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== `${prefix}ws` || peers.size) { socket.destroy(); return; }
    sockets.handleUpgrade(request, socket, head, ws => sockets.emit('connection', ws, request));
  });
  const release = async (id: string) => { sessions.delete(id); await client.call('media.session.close', { sessionId: id }, 2000).catch(() => {}); };
  sockets.on('connection', ws => {
    peers.add(ws);
    const owned = new Set<string>();
    let pending = 0;
    ws.on('error', () => {});
    ws.on('close', () => { peers.delete(ws); for (const id of owned) void release(id); });
    ws.on('message', async (bytes, binary) => {
      let id: unknown = null;
      try {
        if (binary) throw new Error('JSON RPC required');
        const request = JSON.parse(bytes.toString()); id = request.id;
        if (request.jsonrpc !== '2.0' || typeof id !== 'string' || !methods.has(request.method) || pending >= 16)
          throw new Error('Invalid media RPC request');
        if (request.method.startsWith('media.session.') && request.method !== 'media.session.open' && !owned.has(request.params?.sessionId))
          throw new Error('Media session does not belong to this viewer');
        pending++;
        let result: unknown;
        try { result = await client.call(request.method, request.params ?? {}, 15000); } finally { pending--; }
        if (request.method === 'media.session.open') {
          const opened = (result as { session: { sessionId: string } }).session.sessionId;
          owned.add(opened); sessions.add(opened);
          if (ws.readyState !== ws.OPEN) { await release(opened); return; }
        }
        if (request.method === 'media.session.close') { owned.delete(request.params.sessionId); sessions.delete(request.params.sessionId); }
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
      } catch (failure) {
        const error = failure as Error & { code?: string };
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: error.code ?? 'INVALID_ARGUMENT', message: error.message } }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address() as { port: number };
  const query = new URLSearchParams();
  if (options.sourceId) query.set('sourceId', options.sourceId);
  if (options.tracks) query.set('tracks', options.tracks.join(','));
  if (options.transportPolicy) query.set('transportPolicy', options.transportPolicy);
  return { url: `http://127.0.0.1:${address.port}${prefix}media.html?${query}`, async close() {
    for (const peer of peers) peer.terminate();
    await Promise.all([...sessions].map(release));
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}

export async function mediaPlay(client: DeviceClient, input: Record<string, unknown>): Promise<void> {
  const params = deviceMethod('media.session.open')!.params.safeParse(input);
  if (!params.success) throw new CliError('INVALID_ARGUMENT', params.error.message, 2);
  await client.requireCapabilities(['media.session.open']);
  const viewer = await startMediaViewer(client, params.data as Parameters<typeof startMediaViewer>[1]);
  console.log(`Open media viewer: ${viewer.url}`);
  console.log('Press Ctrl+C to stop.');
  try { await new Promise<void>(resolve => {
    const stop = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); resolve(); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  }); } finally { await viewer.close(); }
}
