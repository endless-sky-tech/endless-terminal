import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';
import { startPowerPlug } from '../helpers/power-plug.js';

vi.mock('serialport', () => ({ SerialPort: class {} }));
let gateway: GatewayHarness;
let plug: Awaited<ReturnType<typeof startPowerPlug>>;
beforeEach(async () => { gateway = await createGatewayHarness(); plug = await startPowerPlug(); });
afterEach(async () => { await gateway.close(); await plug.close(); });
const status = () => gateway.gateway.invoke('power.status', plug.target);
const set = (state: string) => gateway.gateway.invoke('power.set', { ...plug.target, state });

it('回执丢失时回读实际供电情况，且不会重发控制指令', async () => {
  plug.device.dropReceipt = true;
  await expect(set('on')).rejects.toMatchObject({ code: 'UNAVAILABLE', data: { state: 'on', power: 0 } });
  expect(plug.requests.map(req => req.type)).toEqual(['event', 'statistic']);
  expect(new Set(plug.requests.map(req => req.messageId)).size).toBe(2);
});

it('拒绝其他请求的回执并识别已应答但没有动作的继电器', async () => {
  plug.device.wrongId = true;
  await expect(status()).rejects.toMatchObject({ code: 'DEVICE_ERROR' });
  await expect(set('off')).rejects.toMatchObject({ code: 'DEVICE_ERROR' });
  plug.device.wrongId = false;
  plug.device.stuckRelay = true;
  await expect(set('on')).rejects.toMatchObject({ code: 'DEVICE_ERROR', data: { state: 'off' } });
});

it('关闭权限后读写都在发包前拒绝，旧客户端更新权限时保留该设置', async () => {
  const { power, ...legacy } = await gateway.config.readPermissions();
  expect(power).toBe(true);
  const write = (permissions: unknown) => gateway.gateway.invoke('config.permissions.set', { permissions }, { actor: 'local:admin' });
  await write({ ...legacy, power: false });
  await write(legacy);
  for (const action of [status, () => set('off')]) {
    await expect(action()).rejects.toMatchObject({ code: 'FORBIDDEN', data: { capability: 'power' } });
  }
  expect(plug.requests).toHaveLength(0);
  await write({ ...legacy, power: true });
  await expect(status()).resolves.toEqual({ state: 'off', voltage: 228, power: 0, energy: 0 });
});

it('继电器状态晚于回执更新时只重查状态', async () => {
  plug.device.staleNextRead = true;
  await expect(set('on')).resolves.toMatchObject({ state: 'on' });
  expect(plug.requests.map(req => req.type)).toEqual(['event', 'statistic', 'statistic']);
});

it('无效的主机、端口和目标状态均不会触发控制', async () => {
  for (const invalid of [{ host: 'http://example.org/other' }, { port: 65536 }, { state: 'toggle' }]) {
    await expect(gateway.gateway.invoke('power.set', { ...plug.target, state: 'on', ...invalid }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  }
  expect(plug.requests).toHaveLength(0);
});
