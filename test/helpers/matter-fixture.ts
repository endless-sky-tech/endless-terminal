import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MatterDevice, MatterValue } from '../../src/common/device/matter.js';
import { DeviceError } from '../../src/common/device/protocol.js';
import type { MatterDriver, MatterAttributePath, MatterCommandPath } from '../../src/terminal/services/matter-service.js';

export const MATTER_FIXTURE_NODE = '18446744073709551614';

/** 有持久存储、多个端点和外部按键事件的插座 fixture。 */
export class MatterFixtureDriver implements MatterDriver {
  private directory = '';
  private changed = () => {};
  private values: MatterDevice[] = [];
  pairCalls = 0;
  closeCalls = 0;
  beforeInvoke?: () => Promise<void>;

  async start(directory: string, changed: () => void) {
    this.directory = directory; this.changed = changed;
    try { this.values = JSON.parse(await readFile(join(directory, 'fixture-devices.json'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  devices(): MatterDevice[] { return structuredClone(this.values); }
  private async save() { await writeFile(join(this.directory, 'fixture-devices.json'), JSON.stringify(this.values)); this.changed(); }
  async pair(_code: string) {
    this.pairCalls++;
    if (!this.values.length) this.values.push({ nodeId: MATTER_FIXTURE_NODE, name: 'Fixture plug', status: 'connected', manufacturer: 'Fixture', product: 'Two outlets',
      endpoints: [2, 7].map(endpointId => ({ endpointId, deviceTypes: [{ id: 266, name: 'OnOffPlugInUnit' }], clusters: [{
        id: 6, name: 'OnOff', attributes: [{ id: 0, name: 'onOff', writable: false, value: false }], commands: [{ id: 0, name: 'off' }, { id: 1, name: 'on' }],
      }] })) });
    await this.save(); return MATTER_FIXTURE_NODE;
  }
  async remove(nodeId: string) { this.node(nodeId); this.values = this.values.filter(value => value.nodeId !== nodeId); await this.save(); }
  private node(nodeId: string) {
    const node = this.values.find(value => value.nodeId === nodeId);
    if (!node) throw new DeviceError('INVALID_ARGUMENT', 'Matter device not found');
    if (node.status !== 'connected') throw new DeviceError('UNAVAILABLE', 'Matter device is offline');
    return node;
  }
  private state(path: MatterAttributePath) {
    const attribute = this.node(path.nodeId).endpoints.find(endpoint => endpoint.endpointId === path.endpointId)?.clusters
      .find(cluster => cluster.id === path.clusterId)?.attributes.find(attribute => attribute.id === path.attributeId);
    if (!attribute) throw new DeviceError('INVALID_ARGUMENT', 'Matter attribute not supported');
    return attribute;
  }
  async read(path: MatterAttributePath): Promise<MatterValue> { return this.state(path).value ?? null; }
  async write(path: MatterAttributePath, value: MatterValue): Promise<MatterValue> {
    const attribute = this.state(path);
    if (!attribute.writable) throw new DeviceError('INVALID_ARGUMENT', 'Matter attribute is not writable');
    attribute.value = value; await this.save(); return value;
  }
  async invoke(path: MatterCommandPath): Promise<MatterValue> {
    if (path.clusterId !== 6 || ![0, 1].includes(path.commandId)) throw new DeviceError('INVALID_ARGUMENT', 'Matter command not supported');
    await this.beforeInvoke?.();
    const attribute = this.state({ ...path, attributeId: 0 });
    attribute.value = path.commandId === 1; await this.save(); return null;
  }
  async pressButton(endpointId: number, value: boolean) {
    this.state({ nodeId: MATTER_FIXTURE_NODE, endpointId, clusterId: 6, attributeId: 0 }).value = value; await this.save();
  }
  async setOnline(online: boolean) { this.values[0].status = online ? 'connected' : 'disconnected'; await this.save(); }
  async close() { this.closeCalls++; }
}
