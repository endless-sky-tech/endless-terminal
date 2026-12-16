import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TokenSource } from './auth.js';
import { createAuthHook, isLocalAddress } from './auth.js';
import { normalizeCloudUrl } from '../../common/cloud/protocol.js';
import { INVALID_PLATFORM_URL, type AgentManager } from '../agent/manager.js';

export function registerAgentRoutes(app: FastifyInstance, agent: AgentManager, token: TokenSource): void {
  const auth = createAuthHook(token);
  // 设备注册凭据的配置读写仅限服务端本机管理界面（经 localhost）。
  const localOnly = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isLocalAddress(req.ip) || req.headers['sec-fetch-site'] === 'cross-site') {
      return reply.code(403).send({ error: '请在服务端本机管理云平台注册。' });
    }
    const hostname = new URL(`http://${req.headers.host}`).hostname.replace(/^\[|\]$/g, '');
    if (hostname !== 'localhost' && !isLocalAddress(hostname)) return reply.code(403).send({ error: '请通过 localhost 管理云平台注册。' });
    const origin = req.headers.origin;
    if (origin && origin !== `${req.protocol}://${req.headers.host}`) return reply.code(403).send({ error: '不允许跨站管理云平台注册。' });
    if (req.method === 'POST' && req.headers['content-type'] !== 'application/json') return reply.code(415).send({ error: '需要 application/json 请求。' });
  };

  app.get('/api/agent/status', { preHandler: auth }, async () => agent.status());
  app.post('/api/agent/restart', { preHandler: auth }, async () => {
    await agent.restart();
    return agent.status();
  });

  app.get('/api/agent/config', { preHandler: localOnly }, async () => {
    const config = await agent.readConfig();
    return { ...config, status: agent.status() };
  });

  app.post('/api/agent/config', { preHandler: localOnly }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: { enabled?: boolean; mode?: 'official' | 'custom'; cloudUrl?: string; registrationToken?: string; name?: string } = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (body.mode !== undefined) {
      if (body.mode !== 'official' && body.mode !== 'custom') return reply.code(400).send({ error: '云平台类型必须为 official 或 custom。' });
      patch.mode = body.mode;
    }
    if (typeof body.cloudUrl === 'string') patch.cloudUrl = body.cloudUrl.trim();
    if (typeof body.registrationToken === 'string') patch.registrationToken = body.registrationToken.trim();
    if (typeof body.name === 'string') patch.name = body.name.trim();

    if (patch.cloudUrl) {
      try {
        normalizeCloudUrl(patch.cloudUrl);
      } catch {
        return reply.code(400).send({ error: INVALID_PLATFORM_URL });
      }
    }
    try {
      const config = await agent.configure(patch);
      return { ...config, status: agent.status() };
    } catch {
      return reply.code(500).send({ error: '无法保存云平台注册配置，请检查配置目录权限后重试。' });
    }
  });
}
