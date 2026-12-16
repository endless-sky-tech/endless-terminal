import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WECHAT_INBOX_PATH, wechatEventSchema, type WeChatEvent } from '../common/wechat.js';
import { CliError } from './client.js';

const maxBodyBytes = 16 * 1024;
const maxInFlight = 8;
const historyLimit = 2048;

class WebhookError extends Error {
  constructor(readonly status: number, readonly state: string) { super(state); }
}

async function readEvent(request: IncomingMessage): Promise<WeChatEvent> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new WebhookError(413, 'payload_too_large');
    chunks.push(chunk);
  }
  try { return wechatEventSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
  catch { throw new WebhookError(400, 'invalid_event'); }
}

export async function startLocalWeChatWebhook(port: number, token: string, deliver: (event: string) => Promise<void>,
  print: (value: unknown) => void) {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const expected = digest(`Bearer ${token}`);
  const history = new Map<string, string>();
  const pending = new Map<string, { fingerprint: string; result: Promise<void> }>();

  async function dispatch(event: WeChatEvent) {
    const { deliveryId } = event;
    const body = JSON.stringify(event);
    const fingerprint = digest(body).toString('hex');
    const active = pending.get(deliveryId);
    const known = active?.fingerprint ?? history.get(deliveryId);
    if (known && known !== fingerprint) throw new WebhookError(409, 'delivery_id_conflict');
    if (known) {
      await active?.result;
      return 'duplicate';
    }
    if (pending.size >= maxInFlight) throw new WebhookError(503, 'busy');
    const result = deliver(body);
    pending.set(deliveryId, { fingerprint, result });
    try {
      await result;
      history.set(deliveryId, fingerprint);
      if (history.size > historyLimit) history.delete(history.keys().next().value!);
      return 'delivered';
    } finally { pending.delete(deliveryId); }
  }

  function respond(response: ServerResponse, status: number, data: object) {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(data));
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.url !== WECHAT_INBOX_PATH) throw new WebhookError(404, 'not_found');
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      throw new WebhookError(405, 'method_not_allowed');
    }
    if (!timingSafeEqual(expected, digest(request.headers.authorization ?? ''))) throw new WebhookError(401, 'unauthorized');
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw new WebhookError(415, 'unsupported_media_type');
    if (Number(request.headers['content-length']) > maxBodyBytes) throw new WebhookError(413, 'payload_too_large');
    const event = await readEvent(request);
    const state = await dispatch(event);
    respond(response, 200, { state, deliveryId: event.deliveryId });
    if (state === 'delivered') print({ state: 'local_webhook_delivered', deliveryId: event.deliveryId });
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8192 }, (request, response) => {
    void handle(request, response).catch(error => {
      if (response.destroyed || response.writableEnded) return;
      if (!request.complete) response.setHeader('Connection', 'close');
      const failure = error instanceof WebhookError ? error : new WebhookError(503, 'orca_unavailable');
      respond(response, failure.status, { state: failure.state });
    });
  });
  server.listen({ host: '127.0.0.1', port });
  await once(server, 'listening').catch(() => { throw new CliError('CONNECTION_FAILED', '无法启动本地微信 Webhook。', 3); });
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}${WECHAT_INBOX_PATH}`;
  return {
    endpoint,
    dispatch,
    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
