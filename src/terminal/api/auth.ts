import type { FastifyRequest, FastifyReply } from 'fastify';

export type TokenSource = string | undefined | (() => string | undefined);
export function currentToken(source: TokenSource): string | undefined { return typeof source === 'function' ? source() : source; }

export function createAuthHook(source: TokenSource) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const token = currentToken(source);
    if (!token) return;
    const remoteAddr = req.ip;
    if (isLocalAddress(remoteAddr)) return;

    if (!hasBearerToken(req.headers.authorization, token)) {
      reply.code(401).send({ error: 'Unauthorized' });
    }
  };
}

export function isLocalAddress(remoteAddr: string): boolean {
  // 注意：127.0.0.2 是 agent 网关的源地址，刻意不视为本机，以强制 token 校验。
  return remoteAddr === '127.0.0.1' ||
    remoteAddr === '::1' ||
    remoteAddr === '::ffff:127.0.0.1';
}

/** 已配置 token 时，远程连接必须使用 `Authorization: Bearer <token>`；token 不进入 URL。 */
export function hasBearerToken(authHeader: string | undefined, token: string): boolean {
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  return bearer === token;
}
