import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createGatewayHarness, createStreamSink, type GatewayHarness } from '../helpers/gateway-harness.js';

let harness: GatewayHarness | undefined;
afterEach(async () => { await harness?.close(); harness = undefined; });

describe('宿主机执行 RPC', () => {
  it('返回 stdout、stderr 与退出状态，使用调用者指定的环境', async () => {
    harness = await createGatewayHarness();
    const command = process.platform === 'win32' ? 'echo %TERMINAL_TEST_VALUE% & echo warning 1>&2 & exit /b 7' : 'printf "$TERMINAL_TEST_VALUE"; printf warning >&2; exit 7';
    const result = await harness.gateway.invoke('host.exec', { command, env: { TERMINAL_TEST_VALUE: 'host-ok' } }, { actor: 'local:test' }) as { stdout: string; stderr: string; exitCode: number; signal: unknown };
    expect(result.stdout.trim()).toBe('host-ok'); expect(result.stderr.trim()).toBe('warning');
    expect(result.exitCode).toBe(7); expect(result.signal).toBeNull();
  });

  it('请求期限终止宿主机进程', async () => {
    harness = await createGatewayHarness();
    const command = `"${process.execPath}" -e "setInterval(()=>{},1000)"`;
    await expect(harness.gateway.invoke('host.exec', { command }, { actor: 'local:test', deadlineMs: 100 })).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
  });

  it('PTY 使用统一二进制流并执行权限开关', async () => {
    harness = await createGatewayHarness();
    const g = harness.gateway;
    const opened = await g.invoke('host.shell.open', { rows: 30, cols: 100 }, { actor: 'local:test', isLocal: true }) as { streamId: string };
    const sink = createStreamSink(); g.attachStream(opened.streamId, 'local:test', sink.sink);
    await g.writeStreamFrame({ streamId: opened.streamId, payloadId: randomUUID(), sequence: 1, direction: 'tx', payload: Buffer.from('echo host-shell-ok\r') }, 'local:test');
    await expect.poll(() => sink.frames.map(f => f.payload.toString()).join('')).toContain('host-shell-ok');
    await expect(g.invoke('host.shell.close', { streamId: opened.streamId }, { actor: 'local:other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const permissions = await harness.config.readPermissions();
    await g.invoke('config.permissions.set', { permissions: { ...permissions, host: false } }, { actor: 'local:test', isLocal: true });
    expect(g.getStream(opened.streamId)).toBeUndefined();
    await expect(g.invoke('host.exec', { command: 'echo denied' }, { actor: 'local:test' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
