import type { IceServer } from 'node-datachannel';
import type { IceServerConfig } from './ice.js';

/** 标准 ICE 对象转换为 node-datachannel 的原生参数，不把密码拼入 URL。 */
export function nodeIceServers(servers: IceServerConfig[]): Array<string | IceServer> {
  return servers.flatMap(server => server.urls.map(url => {
    if (url.startsWith('stun:')) return url;
    const parsed = new URL(url.replace(/^turn:/, 'turn://'));
    return { hostname: parsed.hostname.replace(/^\[|\]$/g, ''), port: Number(parsed.port || 3478),
      username: server.username, password: server.credential, relayType: 'TurnUdp' } as IceServer;
  }));
}
