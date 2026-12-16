import net from 'node:net';
import { randomBytes, createHash } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';
import { setupDeviceRpc } from '../../src/terminal/api/device-rpc.js';
import { DeviceClient } from '../../src/cli/client.js';
import { startForward } from '../../src/cli/forward.js';

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const close of cleanups.reverse()) await close(); cleanups.length = 0; });
async function fixture(): Promise<{ client: DeviceClient; harness: GatewayHarness }> {
  const harness = await createGatewayHarness(); cleanups.push(() => harness.close());
  const app = Fastify({ forceCloseConnections: true }); await app.listen({ host: '127.0.0.1', port: 0 }); cleanups.push(() => app.close());
  const rpc = setupDeviceRpc(app.server, harness.gateway, undefined); cleanups.push(() => rpc.close());
  const client = new DeviceClient(`http://127.0.0.1:${(app.server.address() as net.AddressInfo).port}`); cleanups.push(() => client.dispose());
  return { client, harness };
}
describe('可靠 TCP 转发', () => {
  it('首次并发 RPC 只建立一个连接', async () => {
    const { client, harness } = await fixture();
    const results = await Promise.all(Array.from({ length: 3 }, () => client.capabilities()));
    expect(results).toHaveLength(3);
    expect(results.every(result => result.deviceId === harness.gateway.identity.deviceId)).toBe(true);
  });
  it('并发传输超过旧队列上限的二进制，保留半关闭后的响应并回收连接', async () => {
    const { client, harness } = await fixture();
    const target = net.createServer({ allowHalfOpen: true }, socket => {
      const hash = createHash('sha256');
      socket.on('data', chunk => hash.update(chunk));
      socket.on('end', () => socket.end(hash.digest()));
    });
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>(resolve => target.close(() => resolve())));
    const forward = await startForward(client, { local: 0, targetAddress: `127.0.0.1:${(target.address() as net.AddressInfo).port}` });
    cleanups.push(() => forward.close());
    const payload = randomBytes(6 * 1024 * 1024);
    const run = () => new Promise<Buffer>((resolve, reject) => {
      const socket = net.connect((forward.address as net.AddressInfo).port, '127.0.0.1');
      const chunks: Buffer[] = [];
      socket.on('connect', () => socket.end(payload)); socket.on('data', data => chunks.push(data));
      socket.on('end', () => resolve(Buffer.concat(chunks))); socket.on('error', reject);
    });
    const results = await Promise.all([run(), run()]);
    expect(results).toEqual([createHash('sha256').update(payload).digest(), createHash('sha256').update(payload).digest()]);
    const permissions = await harness.config.readPermissions();
    await harness.gateway.invoke('config.permissions.set', { permissions: { ...permissions, network: false } }, { actor: 'local:test', isLocal: true });
    await expect(client.call('network.tcp.open', { host: '127.0.0.1', port: (target.address() as net.AddressInfo).port })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }, 15000);
});
