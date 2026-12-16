import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { AccessError, directEndpointSchema, directPairSchema, directUrlSchema } from '../../common/device-access.js';
import type { DeviceAccessService } from '../services/device-access.js';
import type { RpcGateway } from '../services/rpc-gateway.js';
import { setupDeviceRpc } from './device-rpc.js';

export interface DirectOptions { url: string; cert: string; key: string }

/** 直连监听器不提供本机管理路由，也不继承本机免鉴权或设备主密钥。 */
export async function startDirect(options: DirectOptions, access: DeviceAccessService, gateway: RpcGateway) {
  const url = new URL(directUrlSchema.parse(options.url));
  const cert = new X509Certificate(await readFile(options.cert));
  if (!cert.checkIP(url.hostname) || !cert.verify(cert.publicKey)) throw new Error('请为直连 IP 创建专用自签名证书。');
  const endpoint = directEndpointSchema.parse({ url: url.origin, certificate: cert.raw.toString('base64') });
  const app = Fastify({ https: { cert: cert.toString(), key: await readFile(options.key), minVersion: 'TLSv1.2' },
    bodyLimit: 8192, requestTimeout: 10000 });
  app.post('/pair', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const data = directPairSchema.safeParse(req.body);
    if (!data.success || req.headers.origin || data.data.request.kind !== 'invite') return reply.code(400).send({});
    const { request, challenge, proof } = data.data;
    try { return await access.verify(request, challenge, proof, true); }
    catch (error) { return reply.code(403).send({ code: error instanceof AccessError ? error.code : 'ACCESS_DENIED' }); }
  });
  const rpc = setupDeviceRpc(app.server, gateway, undefined, undefined, access, true);
  await app.listen({ host: url.hostname, port: Number(url.port || 443) });
  return { endpoint, rpc, async close() { await rpc.close(); await app.close(); } };
}
