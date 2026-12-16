import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { MatterJsDriver } from '../../src/terminal/matter/driver.js';
import { loadMatterSdk } from '../../src/terminal/matter/sdk.js';

describe('真实 Matter SDK 适配', () => {
  // 单独给真实 SDK 冷加载准备预算，生命周期断言保留原超时。
  beforeAll(async () => { await loadMatterSdk('unused-preload-test'); }, 60000);
  it('启动、关闭、重新启动保持同一个 Fabric，且不接管进程信号', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'matter-sdk-'));
    const originalListeners = process.listenerCount('SIGINT');
    const driver = new MatterJsDriver();
    const restored = new MatterJsDriver();
    try {
      await driver.start(dir, () => {});
      expect(driver.devices()).toEqual([]);
      expect(process.listenerCount('SIGINT')).toBe(originalListeners);
      await driver.close();
      const walk = async (directory: string): Promise<Array<[string, string]>> => {
        const values: Array<[string, string]> = [];
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) values.push(...await walk(path));
          else if (entry.name === 'fabrics.fabrics') {
            const fabrics = JSON.parse(await readFile(path, 'utf8'));
            const identity = fabrics.map((fabric: Record<string, unknown>) => Object.fromEntries(
              ['fabricId', 'nodeId', 'rootNodeId', 'globalId', 'rootPublicKey', 'rootCert', 'identityProtectionKey', 'operationalId']
                .map(key => [key, fabric[key]])));
            values.push([path, createHash('sha256').update(JSON.stringify(identity)).digest('hex')]);
          }
        }
        return values;
      };
      const identity = await walk(dir);
      expect(identity.length).toBeGreaterThan(0);
      await restored.start(dir, () => {});
      await restored.close();
      expect(await walk(dir)).toEqual(identity);
    } finally { await driver.close(); await restored.close(); await rm(dir, { recursive: true, force: true }); }
  }, 20000);

  it('实际 SDK 功能模型验证 OnOff 命令、只读属性和未知命令', async () => {
    const sdk = await loadMatterSdk('unused-in-this-test');
    const { ClusterClient } = await import('@project-chip/matter.js/cluster');
    let value = false, calls = 0;
    const definition = sdk.types.ClusterType(sdk.main.Matter.clusters(6)!) as any;
    const interaction = {
      isGroupAddress: false,
      getAttribute: async () => value,
      getStoredAttribute: () => value,
      invoke: async ({ command }: any) => { value = command.id === 1; calls++; return undefined; },
    };
    const cluster = ClusterClient(definition, sdk.types.EndpointNumber(7), interaction as any,
      { attributeList: [0, 62000, 65528, 65529, 65530, 65531, 65532, 65533], acceptedCommandList: [0, 1] });
    const driver = new MatterJsDriver();
    Object.assign(driver as any, { sdk, nodes: new Map([['18446744073709551614', {
      isConnected: true, getDeviceById: (id: number) => id === 7 ? { getClusterClientById: () => cluster } : undefined,
      getInteractionClient: () => interaction,
    }]]) });
    const path = { nodeId: '18446744073709551614', endpointId: 7, clusterId: 6 };
    expect(await driver.invoke({ ...path, commandId: 1 })).toBeNull();
    expect(await driver.read({ ...path, attributeId: 0 })).toBe(true);
    await expect(driver.write({ ...path, attributeId: 0 }, false)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(driver.write({ ...path, attributeId: 62000 }, true)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(driver.invoke({ ...path, commandId: 2 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(driver.invoke({ ...path, commandId: 0, payload: { unexpected: true } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toBe(1);
    interaction.getAttribute = async () => false;
    await expect(driver.invoke({ ...path, commandId: 1 })).rejects.toMatchObject({ code: 'DEVICE_ERROR' });
  });
});
