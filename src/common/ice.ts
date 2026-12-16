import { z } from 'zod';

/** 两端共用的 ICE 配置；当前原生后端只启用 STUN/TURN UDP。 */
export const iceUrlSchema = z.string().regex(/^(?:stun|turn):(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::[0-9]{1,5})?(?:\?transport=udp)?$/).max(512)
  .refine(value => {
    const port = /:(\d+)(?:\?|$)/.exec(value)?.[1];
    return !port || (Number(port) >= 1 && Number(port) <= 65535);
  });
export const iceServerSchema = z.object({
  urls: z.array(iceUrlSchema).min(1).max(4),
  username: z.string().max(256).optional(), credential: z.string().max(1024).optional(),
}).strict().refine(server => !server.urls.some(url => url.startsWith('turn:')) || Boolean(server.username && server.credential));
export type IceServerConfig = z.infer<typeof iceServerSchema>;
export const iceCandidatePairSchema = z.object({
  local: z.enum(['host', 'srflx', 'prflx', 'relay']),
  remote: z.enum(['host', 'srflx', 'prflx', 'relay']),
});

export function stunUrl(addr: string, port: number): string {
  return `stun:${addr.includes(':') && !addr.startsWith('[') ? `[${addr}]` : addr}:${port}`;
}
