import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import ssh2, { type Server as SshServer } from 'ssh2';
import { WebSocket } from 'ws';
import { DeviceClient } from '../../src/cli/client.js';
import { DEVICE_PROTOCOL, decodeDeviceDataFrame, encodeDeviceDataFrame, rpcRequest } from '../../src/common/device/protocol.js';
import { setupDeviceRpc } from '../../src/terminal/api/device-rpc.js';
import { startCloudDeviceFixture, FIXTURE_DEVICE_ID } from '../helpers/cloud-device-fixture.js';
import { createGatewayHarness, createStreamSink, type GatewayHarness } from '../helpers/gateway-harness.js';

// fixture 使用 Node 的 PEM 编码，避免第三方随机 OpenSSH 编码偶发生成无法解析的密钥。
const fixtureKey = () => generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const hostKey = fixtureKey().privateKey;
const userKey = { private: fixtureKey().privateKey };
const execFileAsync = promisify(execFile);

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待 SSH 测试事件超时。');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('Terminal 内置 SSH RPC', () => {
  let server: SshServer;
  let port: number;
  let harness: GatewayHarness;

  beforeEach(async () => {
    server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
      client.on('error', () => { /* 主机密钥扫描会主动中止握手。 */ });
      client.on('authentication', context => {
        if (context.method === 'password' && context.username === 'tester' && context.password === 'secret') context.accept();
        else if (context.method === 'publickey' && context.username === 'tester') context.accept();
        else context.reject();
      });
      client.on('ready', () => {
        client.on('session', accept => {
          const session = accept();
          session.on('exec', (acceptExec, _reject, info) => {
            const channel = acceptExec();
            if (info.command === 'hang') return;
            channel.write(`ran:${info.command}\n`);
            channel.stderr.write('warning\n');
            channel.exit(info.command === 'fail' ? 7 : 0);
            channel.end();
          });
          session.on('pty', acceptPty => acceptPty());
          session.on('shell', acceptShell => {
            const channel = acceptShell();
            channel.write('ready>');
            channel.on('data', data => {
              channel.write(data);
              if (Buffer.from(data).toString('utf8').includes('exit')) channel.end();
            });
          });
        });
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    harness = await createGatewayHarness();
  });

  afterEach(async () => {
    await harness.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function target() {
    const scanned = await harness.gateway.invoke('ssh.hostkey.scan', { host: '127.0.0.1', port }, { actor: 'local:test' }) as { hostKeySha256: string };
    return { host: '127.0.0.1', port, username: 'tester', hostKeySha256: scanned.hostKeySha256, auth: { password: 'secret' } };
  }

  it('检查主机密钥、执行命令并返回退出证据', async () => {
    const connection = await target();
    expect(connection.hostKeySha256).toMatch(/^SHA256:/);
    const result = await harness.gateway.invoke('ssh.exec', { ...connection, command: 'fail' }, { actor: 'local:test' }) as {
      stdout: string; stderr: string; exitCode: number; signal: string | null;
    };
    expect(result).toMatchObject({ stdout: 'ran:fail\n', stderr: 'warning\n', exitCode: 7, signal: null });
    await expect(harness.gateway.invoke('ssh.exec', {
      ...connection, hostKeySha256: `SHA256:${'A'.repeat(43)}`, command: 'fail',
    }, { actor: 'local:test' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('取消 SSH 命令会结束远端连接', async () => {
    const connection = await target();
    const pending = harness.gateway.invoke('ssh.exec', { ...connection, command: 'hang' }, {
      actor: 'local:test', requestScope: 'ssh-cancel-scope', requestId: 'ssh-hang',
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    await harness.gateway.invoke('operation.cancel', { requestId: 'ssh-hang' }, {
      actor: 'local:test', requestScope: 'ssh-cancel-scope', requestId: 'cancel-ssh-hang',
    });
    await expect(pending).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
  });

  it('支持 Terminal 本机私钥文件认证', async () => {
    const connection = await target();
    const privateKeyPath = join(harness.dir, 'id_ed25519');
    await writeFile(privateKeyPath, userKey.private);
    const result = await harness.gateway.invoke('ssh.exec', {
      ...connection, auth: { privateKeyPath }, command: 'key-auth',
    }, { actor: 'local:test' }) as { stdout: string; exitCode: number };
    expect(result).toMatchObject({ stdout: 'ran:key-auth\n', exitCode: 0 });
  });

  it('交互 shell 使用统一 stream 收发原始字节并检查 owner', async () => {
    const opened = await harness.gateway.invoke('ssh.shell.open', { ...await target(), rows: 30, cols: 100 }, { actor: 'local:test' }) as { streamId: string };
    const sink = createStreamSink();
    harness.gateway.attachStream(opened.streamId, 'local:test', sink.sink);
    await waitFor(() => sink.frames.some(frame => frame.payload.toString('utf8').includes('ready>')));
    await expect(harness.gateway.writeStreamFrame({
      streamId: opened.streamId, payloadId: randomUUID(), sequence: 1, direction: 'tx', payload: Buffer.from('ping\n'),
    }, 'local:other')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await harness.gateway.writeStreamFrame({
      streamId: opened.streamId, payloadId: randomUUID(), sequence: 1, direction: 'tx', payload: Buffer.from('ping\n'),
    }, 'local:test')).toBe(5);
    await waitFor(() => sink.frames.some(frame => frame.payload.toString('utf8').includes('ping')));
    expect(await harness.gateway.invoke('ssh.shell.resize', { streamId: opened.streamId, rows: 40, cols: 120 }, { actor: 'local:test' }))
      .toMatchObject({ rows: 40, cols: 120 });
    expect(await harness.gateway.invoke('ssh.shell.close', { streamId: opened.streamId }, { actor: 'local:test' }))
      .toMatchObject({ status: 'closed' });
  });

  it('权限默认开启，本机 UI 可关闭 SSH，远程调用不能修改权限', async () => {
    const connection = await target();
    const shell = await harness.gateway.invoke('ssh.shell.open', connection, { actor: 'local:test' }) as { streamId: string };
    const current = await harness.gateway.invoke('config.permissions.get', {}, { actor: 'local:test' }) as {
      permissions: { serial: boolean; hid: boolean; video: boolean; ssh: boolean; host: boolean; network: boolean };
    };
    expect(Object.values(current.permissions).every(Boolean)).toBe(true);
    await expect(harness.gateway.invoke('config.permissions.set', { permissions: { ...current.permissions, ssh: false } }, { actor: 'token:remote', isLocal: false }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(harness.gateway.invoke('config.permissions.set', { permissions: { ...current.permissions, ssh: false } }, { actor: 'local:192.168.1.2', isLocal: false }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await harness.gateway.invoke('config.permissions.set', { permissions: { ...current.permissions, ssh: false } }, { actor: 'local:127.0.0.1' });
    expect(harness.gateway.getStream(shell.streamId)).toBeUndefined();
    await expect(harness.gateway.invoke('ssh.exec', { ...connection, command: 'status' }, { actor: 'local:test' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', data: { capability: 'ssh' } });
  });

  it('设备秘钥轮换只关闭远程 SSH shell', async () => {
    const connection = await target();
    const local = await harness.gateway.invoke('ssh.shell.open', connection, { actor: 'local:127.0.0.1', isLocal: true }) as { streamId: string };
    const remote = await harness.gateway.invoke('ssh.shell.open', connection, { actor: 'token:remote', isLocal: false }) as { streamId: string };
    await harness.gateway.invalidateRemoteSessions();
    expect(harness.gateway.getStream(local.streamId)).toBeDefined();
    expect(harness.gateway.getStream(remote.streamId)).toBeUndefined();
    await harness.gateway.invoke('ssh.shell.close', { streamId: local.streamId }, { actor: 'local:127.0.0.1' });
  });

  it('CLI 与 WebSocket 二进制帧共用 SSH RPC', async () => {
    const app = Fastify({ forceCloseConnections: true });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const rpcTransport = setupDeviceRpc(app.server, harness.gateway, undefined);
    const bridge=await startCloudDeviceFixture(join(harness.dir,'ssh-cloud'),url);
    const cliConfig=join(harness.dir,'ssh-cli.json');
    await writeFile(cliConfig,JSON.stringify(bridge.config));
    try {
      const client = new DeviceClient(url);
      const connection = await target();
      const executed = await client.call<{ stdout: string; exitCode: number }>('ssh.exec', { ...connection, command: 'status' }, 30_000);
      expect(executed).toMatchObject({ stdout: 'ran:status\n', exitCode: 0 });
      await client.dispose();
      const cli = await execFileAsync(process.execPath, [
        resolve('dist/cli/index.js'), 'ssh', 'exec', '--device', FIXTURE_DEVICE_ID,
        '--host', connection.host, '--port', String(connection.port), '--username', connection.username,
        '--host-key-sha256', connection.hostKeySha256, '--ssh-password-env', 'ENDLESST_TEST_SSH_PASSWORD',
        '--command', 'status', '--json',
      ], { env: { ...process.env, ENDLESST_TEST_SSH_PASSWORD: 'secret', ENDLESS_TERMINAL_CLIENT_CONFIG:cliConfig } });
      expect(JSON.parse(cli.stdout)).toMatchObject({ stdout: 'ran:status\n', exitCode: 0 });

      const socket = new WebSocket(`${url.replace('http:', 'ws:')}/ws`, [DEVICE_PROTOCOL]);
      const messages: Array<Record<string, any>> = [];
      const frames: Buffer[] = [];
      socket.on('message', (raw, isBinary) => {
        if (isBinary) frames.push(Buffer.from(raw as Buffer));
        else messages.push(JSON.parse(Buffer.from(raw as Buffer).toString('utf8')));
      });
      await new Promise<void>(resolve => socket.once('open', resolve));
      try {
        socket.send(JSON.stringify(rpcRequest('open', 'ssh.shell.open', connection)));
        await waitFor(() => messages.some(message => message.id === 'open' && message.result?.streamId));
        const streamId = String(messages.find(message => message.id === 'open')!.result.streamId);
        await waitFor(() => frames.some(frame => Buffer.from(decodeDeviceDataFrame(frame).payload).toString().includes('ready>')));
        const payloadId = randomUUID();
        socket.send(encodeDeviceDataFrame({ streamId, payloadId, sequence: 1, direction: 'tx', payload: Buffer.from('echo\n') }));
        await waitFor(() => messages.some(message => message.method === 'stream.ack' && message.params?.payloadId === payloadId));
        expect(messages.find(message => message.method === 'stream.ack' && message.params?.payloadId === payloadId)?.params)
          .toMatchObject({ bytesWritten: 5 });
        await waitFor(() => frames.some(frame => Buffer.from(decodeDeviceDataFrame(frame).payload).toString().includes('echo')));
      } finally { socket.close(); }
    } finally {
      await bridge.close();
      await rpcTransport.close();
      await app.close();
    }
  });

  it('真实 CLI 交互 shell 收发数据并在远端退出后结束', async () => {
    const app = Fastify({ forceCloseConnections: true });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const rpcTransport = setupDeviceRpc(app.server, harness.gateway, undefined);
    const bridge=await startCloudDeviceFixture(join(harness.dir,'ssh-cloud'),url);
    const cliConfig=join(harness.dir,'ssh-cli.json');
    await writeFile(cliConfig,JSON.stringify(bridge.config));
    try {
      const connection = await target();
      const child = spawn(process.execPath, [
        resolve('dist/cli/index.js'), 'ssh', 'shell', '--device', FIXTURE_DEVICE_ID,
        '--host', connection.host, '--port', String(connection.port), '--username', connection.username,
        '--host-key-sha256', connection.hostKeySha256, '--ssh-password-env', 'ENDLESST_TEST_SSH_PASSWORD',
      ], { env: { ...process.env, ENDLESST_TEST_SSH_PASSWORD: 'secret', ENDLESS_TERMINAL_CLIENT_CONFIG:cliConfig }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => {
        stdout += chunk.toString();
        if (stdout.includes('ready>')) child.stdin.write('ping\nexit\n');
      });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error(`SSH CLI shell 超时：${stderr}`)); }, 10_000);
        child.once('exit', code => { clearTimeout(timer); resolve(code); });
      });
      expect(exitCode).toBe(0);
      expect(stdout).toContain('ping');
      expect(stderr).toBe('');
    } finally {
      await bridge.close();
      await rpcTransport.close();
      await app.close();
    }
  });
});
