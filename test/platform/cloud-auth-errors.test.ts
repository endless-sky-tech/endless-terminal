import { afterEach, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { GuestAuthenticator } from '../../src/cloud/guest.js';
import { DeviceAccessAuthenticator } from '../../src/cloud/device-access.js';

afterEach(() => vi.useRealTimers());
function socket() {
  return { readyState: 1, OPEN: 1, send: vi.fn() } as unknown as WebSocket;
}

it('设备密钥挑战超时与明确的密钥证明错误分别返回原因', async () => {
  vi.useFakeTimers();
  const auth = new GuestAuthenticator(), cli = socket(), agent = socket();
  const timedOut = auth.authenticate(cli, agent, 'dev-0000000000000042');
  await vi.advanceTimersByTimeAsync(8000);
  expect(await timedOut).toBe('DEVICE_AUTH_TIMEOUT');
  const denied = auth.authenticate(cli, agent, 'dev-0000000000000042');
  const challenge = JSON.parse(vi.mocked(cli.send).mock.calls.at(-1)![0] as string);
  auth.prove(cli, challenge.requestId, 'invalid-proof');
  auth.verified(agent, challenge.requestId, false);
  expect(await denied).toBe('AUTH_FAILED');
});

it('独立设备授权挑战超时不误报授权被撤销，设备明确拒绝时保留原原因', async () => {
  vi.useFakeTimers();
  const auth = new DeviceAccessAuthenticator(), cli = socket(), agent = socket();
  const access = { kind: 'grant' as const, id: 'a'.repeat(32), clientId: 'b'.repeat(32) };
  const timedOut = auth.authenticate(cli, agent, 'dev-0000000000000042', access).catch(error => error);
  await vi.advanceTimersByTimeAsync(8000);
  expect(await timedOut).toMatchObject({ code: 'DEVICE_AUTH_TIMEOUT' });
  const denied = auth.authenticate(cli, agent, 'dev-0000000000000042', access).catch(error => error);
  const challenge = JSON.parse(vi.mocked(cli.send).mock.calls.at(-1)![0] as string);
  auth.prove(cli, challenge.requestId, 'c'.repeat(64));
  auth.verified(agent, challenge.requestId, undefined, 'ACCESS_REVOKED');
  expect(await denied).toMatchObject({ code: 'ACCESS_REVOKED' });
});
