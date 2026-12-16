import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';
import { MatterFixtureDriver, MATTER_FIXTURE_NODE } from '../helpers/matter-fixture.js';
import { MatterService } from '../../src/terminal/services/matter-service.js';
import { deviceMethodNamesList } from '../../src/common/device/methods.js';

const actor = 'local:test';
const path = { nodeId: MATTER_FIXTURE_NODE, endpointId: 7, clusterId: 6 };

describe('Matter gateway 与设备生命周期', () => {
  let dir: string, harness: GatewayHarness, driver: MatterFixtureDriver;
  const factory = async () => driver = new MatterFixtureDriver();
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'endlesst-matter-'));
    harness = await createGatewayHarness({ matter: new MatterService(dir, factory) });
  });
  afterEach(async () => { await harness.close(); await rm(dir, { recursive: true, force: true }); });
  const invoke = (method: string, params = {}, context = {}) => harness.gateway.invoke(method, params, { actor, ...context });
  const pair = () => invoke('matter.device.pair', { pairingCode: '12345678901', name: '测试插座' });

  it('只在桌面 capabilities 声明 Matter，拒绝越界参数', async () => {
    expect(deviceMethodNamesList('desktop')).toContain('matter.command.invoke');
    expect(deviceMethodNamesList()).not.toContain('matter.command.invoke');
    await expect(invoke('matter.attribute.read', { ...path, endpointId: 65535, attributeId: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(invoke('matter.device.inspect', { nodeId: '18446744073709551616' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(invoke('matter.device.pair', { pairingCode: 'bad' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('64 位身份保持精度，按真实端点控制，不假定端点 1', async () => {
    const result = await pair() as { device: { nodeId: string; endpoints: { endpointId: number }[] } };
    expect(result.device.nodeId).toBe(MATTER_FIXTURE_NODE);
    expect(result.device.endpoints.map(endpoint => endpoint.endpointId)).toEqual([2, 7]);
    await invoke('matter.command.invoke', { ...path, commandId: 1 });
    expect(await invoke('matter.attribute.read', { ...path, attributeId: 0 })).toEqual({ value: true });
    expect(await invoke('matter.attribute.read', { ...path, endpointId: 2, attributeId: 0 })).toEqual({ value: false });
    await expect(invoke('matter.attribute.write', { ...path, attributeId: 0, value: false })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('配对重试使用 gateway 幂等结果，审计不记录共享码', async () => {
    const params = { pairingCode: '12345678901' };
    await invoke('matter.device.pair', params, { idempotencyKey: 'pair-one' });
    await invoke('matter.device.pair', params, { idempotencyKey: 'pair-one' });
    expect(driver.pairCalls).toBe(1);
    const audit = JSON.stringify(harness.gateway.runtime.journal.recent(100));
    expect(audit).toContain('pairingCode');
    expect(audit).not.toContain(params.pairingCode);
    expect(await readFile(join(dir, 'fixture-devices.json'), 'utf8')).not.toContain(params.pairingCode);
  });

  it('设备实体按键和离线恢复通过观察接口同步', async () => {
    await pair();
    const snapshot = await invoke('matter.device.list') as { revision: number };
    const watched = invoke('matter.device.watch', { revision: snapshot.revision, timeoutMs: 1000 });
    await new Promise(resolve => setTimeout(resolve, 0));
    await driver.pressButton(7, true);
    expect((await watched as any).devices[0].endpoints[1].clusters[0].attributes[0].value).toBe(true);
    await driver.setOnline(false);
    await expect(invoke('matter.command.invoke', { ...path, commandId: 0 })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(invoke('matter.device.remove', { nodeId: path.nodeId })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await driver.setOnline(true);
    await invoke('matter.command.invoke', { ...path, commandId: 0 });
    expect(await invoke('matter.attribute.read', { ...path, attributeId: 0 })).toEqual({ value: false });
  });

  it('重启保留设备和名称，撤销配对后下次启动不恢复', async () => {
    await pair();
    await invoke('matter.device.rename', { nodeId: path.nodeId, name: '台架电源' });
    await harness.close();
    harness = await createGatewayHarness({ matter: new MatterService(dir, factory) });
    await harness.gateway.matter.restore();
    expect((await invoke('matter.device.list') as any).devices[0].name).toBe('台架电源');
    await invoke('matter.device.remove', { nodeId: path.nodeId });
    expect((await invoke('matter.device.list') as any).devices).toEqual([]);
  });

  it('权限只允许本机修改，关闭后停止 SDK 与观察请求，重新启用恢复设备', async () => {
    await pair();
    const permissions = await harness.config.readPermissions();
    const snapshot = await invoke('matter.device.list') as { revision: number };
    const watched = invoke('matter.device.watch', { revision: snapshot.revision, timeoutMs: 1000 });
    const rejection = expect(watched).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await new Promise(resolve => setTimeout(resolve, 0));
    await expect(invoke('config.permissions.set', { permissions: { ...permissions, matter: false } }, { actor: 'remote:test', isLocal: false })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const previous = driver;
    await invoke('config.permissions.set', { permissions: { ...permissions, matter: false } });
    await rejection;
    expect(previous.closeCalls).toBe(1);
    await expect(invoke('matter.device.list')).rejects.toMatchObject({ code: 'FORBIDDEN', data: { capability: 'matter' } });
    await invoke('config.permissions.set', { permissions });
    expect((await invoke('matter.device.list') as any).devices).toHaveLength(1);
  });

  it('取消观察会清理等待，命令超时后继续持锁到真实结束', async () => {
    await pair();
    const snapshot = await invoke('matter.device.list') as { revision: number };
    const watched = invoke('matter.device.watch', { revision: snapshot.revision, timeoutMs: 1000 }, { requestId: 'watch' });
    const rejection = expect(watched).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
    await new Promise(resolve => setTimeout(resolve, 0));
    await invoke('operation.cancel', { requestId: 'watch' });
    await rejection;
    let finish!: () => void;
    driver.beforeInvoke = () => new Promise<void>(resolve => { finish = resolve; });
    await expect(invoke('matter.command.invoke', { ...path, commandId: 1 }, { deadlineMs: 15 })).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    await expect(invoke('matter.command.invoke', { ...path, commandId: 0 })).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
    finish();
    driver.beforeInvoke = undefined;
    // 文件落盘完成后才释放租约，等待真实可执行条件，不以固定延迟推断完成。
    await vi.waitFor(() => invoke('matter.command.invoke', { ...path, commandId: 0 }), { timeout: 3000, interval: 10 });
  });
});
