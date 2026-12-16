import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import type { AddressInfo } from 'node:net';
import { WECHAT_INBOX_PATH, WECHAT_INBOX_PORT, WECHAT_TOKEN_ENV, validWeChatToken, wechatDeliveryId,
  wechatNotificationSchema, type WeChatEvent } from '../../common/wechat.js';

const inboxLimit = 512;
const historyLimit = 2048;
const waitMs = 10_000;
const leaseMs = 60_000;

export interface WeChatInboxOptions { token: string; port: number; sourceApp?: string }

export function windowsWeChatInboxOptions(): WeChatInboxOptions | undefined {
  const token = process.env[WECHAT_TOKEN_ENV];
  if (process.platform !== 'win32' || !token) return;
  return { token, port: Number(process.env.ENDLESST_WECHAT_RELAY_PORT || WECHAT_INBOX_PORT), sourceApp: process.env.ENDLESST_WECHAT_SOURCE_APP };
}

export async function startWeChatInbox({ token, port, sourceApp = 'WeChat' }: WeChatInboxOptions) {
  const expectedSource = sourceApp.trim();
  if (!validWeChatToken(token) || !Number.isInteger(port) || port < 0 || port > 65535 || !expectedSource) {
    throw new Error('Invalid WeChat inbox settings');
  }
  const app = Fastify({ bodyLimit: 16 * 1024, requestTimeout: 15_000 });
  const secret = createHash('sha256').update(`Bearer ${token}`).digest();
  const inbox = new Map<string, { event: WeChatEvent; fingerprint: string }>();
  const acknowledged = new Map<string, string>();
  let claim: { deliveryId: string; reader: string; expiresAt: number } | undefined;
  let wakeReader: (() => void) | undefined;
  let closing = false;

  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const auth = createHash('sha256').update(request.headers.authorization ?? '').digest();
    if (!timingSafeEqual(secret, auth)) return reply.code(401).send({ state: 'unauthorized' });
  });

  app.post(WECHAT_INBOX_PATH, async (request, reply) => {
    const body = request.body;
    if (body && typeof body === 'object' && 'eventType' in body && body.eventType === 'relay.test') return { state: 'test_received' };
    const parsed = wechatNotificationSchema.safeParse(body);
    if (!parsed.success) return reply.code(400).send({ state: 'invalid_notification' });
    const { app: source, deliveryId, id, title, body: summary, createdAt } = parsed.data;
    if (source !== expectedSource) return { state: 'ignored_source' };
    const event: WeChatEvent = { event: 'wechat.notification', deliveryId, notificationId: id, app: source, conversation: title, summary, createdAt };
    const fingerprint = createHash('sha256').update(JSON.stringify(event)).digest('hex');
    const known = inbox.get(deliveryId)?.fingerprint ?? acknowledged.get(deliveryId);
    if (known && known !== fingerprint) return reply.code(409).send({ state: 'delivery_id_conflict' });
    if (known) return { state: 'duplicate' };
    if (inbox.size >= inboxLimit || closing) return reply.code(503).send({ state: 'inbox_full' });
    inbox.set(deliveryId, { event, fingerprint });
    wakeReader?.();
    return reply.code(202).send({ state: 'queued' });
  });

  app.get(WECHAT_INBOX_PATH, async (request, reply) => {
    const reader = request.headers['x-wechat-reader'];
    if (typeof reader !== 'string' || !/^[a-f0-9-]{36}$/.test(reader)) return reply.code(400).send({ state: 'invalid_reader' });
    if (wakeReader) return reply.code(409).send({ state: 'reader_busy' });
    if (!inbox.size && !closing) {
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          reply.raw.off('close', wake);
          wakeReader = undefined;
          resolve();
        };
        const timer = setTimeout(wake, waitMs);
        wakeReader = wake;
        reply.raw.once('close', wake);
      });
    }
    if (reply.raw.destroyed) return reply;
    if (closing) return reply.code(204).send();
    const next = inbox.values().next().value;
    if (!next) return reply.code(204).send();
    if (claim && claim.reader !== reader && claim.expiresAt > Date.now()) return reply.code(409).send({ state: 'reader_busy' });
    claim = { deliveryId: next.event.deliveryId, reader, expiresAt: Date.now() + leaseMs };
    return next.event;
  });

  app.delete<{ Params: { deliveryId: string } }>(`${WECHAT_INBOX_PATH}/:deliveryId`, async (request, reply) => {
    const { deliveryId } = request.params;
    if (!wechatDeliveryId.safeParse(deliveryId).success) return reply.code(400).send({ state: 'invalid_delivery_id' });
    if (acknowledged.has(deliveryId)) return reply.code(204).send();
    const pending = inbox.get(deliveryId);
    if (!pending || claim?.deliveryId !== deliveryId || claim.reader !== request.headers['x-wechat-reader']) {
      return reply.code(409).send({ state: 'claim_expired' });
    }
    inbox.delete(deliveryId);
    acknowledged.set(deliveryId, pending.fingerprint);
    if (acknowledged.size > historyLimit) acknowledged.delete(acknowledged.keys().next().value!);
    claim = undefined;
    return reply.code(204).send();
  });

  try { await app.listen({ host: '127.0.0.1', port }); }
  catch (error) { await app.close(); throw error; }
  return {
    port: (app.server.address() as AddressInfo).port,
    async close() { closing = true; wakeReader?.(); await app.close(); },
  };
}
