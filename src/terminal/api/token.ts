import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TokenStore } from '../config/token-store.js';
import { isLocalAddress } from './auth.js';

export function registerTokenRoutes(app: FastifyInstance, store: TokenStore, onRotate: () => void | Promise<void>, deviceId?: string): void {
  const localOnly = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isLocalAddress(req.ip) || req.headers['sec-fetch-site'] === 'cross-site') {
      return reply.code(403).send({ error: '请在服务端本机管理 token。' });
    }
    const hostname = new URL(`http://${req.headers.host}`).hostname.replace(/^\[|\]$/g, '');
    if (hostname !== 'localhost' && !isLocalAddress(hostname)) return reply.code(403).send({ error: '请通过 localhost 管理 token。' });
    const origin = req.headers.origin;
    if (origin && origin !== `${req.protocol}://${req.headers.host}`) return reply.code(403).send({ error: '不允许跨站管理 token。' });
    if (req.method === 'POST' && req.headers['content-type'] !== 'application/json') return reply.code(415).send({ error: '需要 application/json 请求。' });
  };
  app.get('/api/auth/status', { preHandler: localOnly }, async () => ({
    enabled: store.authRequired(),
    mode: store.mode(),
    ...(deviceId ? { deviceId } : {}),
    ...(store.current() ? { token: store.current() } : {}),
  }));
  app.post('/api/auth/token', { preHandler: localOnly }, async (_req, reply) => {
    try {
      const token = await store.rotate();
      await onRotate();
      return { enabled: true, mode: store.mode(), token };
    } catch {
      return reply.code(500).send({ error: '无法保存新秘钥，请检查配置目录权限后重试。' });
    }
  });
}
