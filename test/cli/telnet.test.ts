import { createServer, type Socket } from 'node:net';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { setupDeviceRpc } from '../../src/terminal/api/device-rpc.js';
import { createGatewayHarness } from '../helpers/gateway-harness.js';
import { startCloudDeviceFixture, FIXTURE_DEVICE_ID } from '../helpers/cloud-device-fixture.js';

it('真实 Telnet CLI 经 Cloud 和 deviceId 连接，处理协商、发送输入并在远端退出后结束', async () => {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.write(Buffer.from([255, 251, 1])); socket.write('cli-telnet-ready>');
    socket.on('data', bytes => { if (bytes.includes(Buffer.from('ping'))) socket.end('cli-telnet-pong\r\n'); });
  });
  const harness = await createGatewayHarness();
  const app = Fastify({ forceCloseConnections: true });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const transport = setupDeviceRpc(app.server, harness.gateway, undefined);
  const bridge = await startCloudDeviceFixture(join(harness.dir, 'cloud'), `http://127.0.0.1:${(app.server.address() as { port: number }).port}`);
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const config = join(harness.dir, 'cli.json'); await writeFile(config, JSON.stringify(bridge.config));
    child = spawn(process.execPath, [resolve('dist/cli/index.js'), 'telnet', 'shell', '--device', FIXTURE_DEVICE_ID,
      '--host', '127.0.0.1', '--port', String((server.address() as { port: number }).port)],
    { env: { ...process.env, ENDLESS_TERMINAL_CLIENT_CONFIG: config }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', sent = false;
    child.stdout!.on('data', bytes => {
      stdout += bytes.toString();
      if (!sent && stdout.includes('cli-telnet-ready>')) { sent = true; child!.stdin!.write('ping\r'); }
    });
    child.stderr!.on('data', bytes => { stderr += bytes.toString(); });
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { child!.kill(); reject(new Error('Telnet CLI timed out')); }, 8000);
      child!.once('exit', code => { clearTimeout(timer); resolve(code); });
    });
    expect(code).toBe(0); expect(stdout).toContain('cli-telnet-pong'); expect(stderr).toBe('');
    expect(stdout).not.toContain('\ufffd');
  } finally {
    child?.kill(); await bridge.close(); await transport.close(); await app.close(); await harness.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 15000);
