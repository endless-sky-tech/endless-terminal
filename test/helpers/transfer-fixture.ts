import Fastify from 'fastify';
import type { AddressInfo } from 'node:net';
import { createGatewayHarness } from './gateway-harness.js';
import { setupDeviceRpc } from '../../src/terminal/api/device-rpc.js';
import { DeviceClient } from '../../src/cli/client.js';

export async function transferFixture() {
  const harness = await createGatewayHarness();
  // sshRoots 与 SFTP 目标都是 POSIX 路径：Windows 下把盘符临时目录映射成 /C:/...，两端 realpath 后指向同一目录。
  const toSftpPath = (local: string) => local.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:');
  await harness.config.writeFilePolicy({ hostRoots: [harness.dir], sshRoots: [toSftpPath(harness.dir)] });
  const app = Fastify({ forceCloseConnections: true });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const rpc = setupDeviceRpc(app.server, harness.gateway, undefined);
  const client = new DeviceClient(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`);
  return { ...harness, client, app, sftpPath: toSftpPath, async close() { await client.dispose(); await rpc.close(); await app.close(); await harness.close(); } };
}
