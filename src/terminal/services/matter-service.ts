import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DeviceError } from '../../common/device/protocol.js';
import { matterDeviceSchema, type MatterDevice, type MatterValue } from '../../common/device/matter.js';

export interface MatterPath { nodeId: string; endpointId: number; clusterId: number }
export interface MatterAttributePath extends MatterPath { attributeId: number }
export interface MatterCommandPath extends MatterPath { commandId: number; payload?: Record<string, MatterValue>; timedRequestTimeoutMs?: number }

/** SDK 适配边界；测试注入模拟设备，生产使用内置 matter.js 控制器。 */
export interface MatterDriver {
  start(directory: string, changed: () => void): Promise<void>;
  devices(): MatterDevice[];
  pair(pairingCode: string): Promise<string>;
  remove(nodeId: string): Promise<void>;
  read(path: MatterAttributePath): Promise<MatterValue>;
  write(path: MatterAttributePath, value: MatterValue): Promise<MatterValue>;
  invoke(path: MatterCommandPath): Promise<MatterValue>;
  close(): Promise<void>;
}

const registrySchema = z.record(z.string(), z.string().min(1).max(128));

export class MatterService {
  private driver?: MatterDriver;
  private starting?: Promise<MatterDriver>;
  private stopping?: Promise<void>;
  private enabled = true;
  private closed = false;
  private revision = 0;
  private names: Record<string, string> = {};
  private readonly listeners = new Set<() => void>();

  constructor(readonly directory: string, private readonly factory: () => Promise<MatterDriver> = async () => {
    const { MatterJsDriver } = await import('../matter/driver.js');
    return new MatterJsDriver();
  }) {}

  private changed = (): void => {
    this.revision++;
    for (const listener of this.listeners) listener();
  };

  /** 已有配置时自动恢复；首次运行不打开 Matter 网络接口。 */
  async restore(): Promise<void> {
    try { await access(this.directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    await this.ready();
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    if (!enabled) await this.stop();
    else await this.restore();
  }

  private assertEnabled(signal?: AbortSignal): void {
    if (!this.enabled) throw new DeviceError('FORBIDDEN', 'Matter capability disabled', 403, { capability: 'matter' });
    if (this.closed) throw new DeviceError('UNAVAILABLE', 'Matter service closed', 503);
    if (signal?.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Matter operation cancelled', 499);
  }

  private async ready(): Promise<MatterDriver> {
    this.assertEnabled();
    await this.stopping;
    this.assertEnabled();
    if (this.driver) return this.driver;
    if (this.starting) return this.starting;
    const starting = (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      try { this.names = registrySchema.parse(JSON.parse(await readFile(join(this.directory, 'names.json'), 'utf8'))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const driver = await this.factory();
      try {
        await driver.start(this.directory, this.changed);
        this.assertEnabled();
        this.driver = driver;
        this.changed();
        return driver;
      } catch (error) { await driver.close().catch(() => {}); throw error; }
    })();
    this.starting = starting;
    try { return await starting; }
    finally { if (this.starting === starting) this.starting = undefined; }
  }

  private snapshot() {
    return { revision: this.revision, devices: (this.driver?.devices() ?? []).map(device =>
      matterDeviceSchema.parse({ ...device, name: this.names[device.nodeId] ?? device.name })) };
  }

  async list(signal?: AbortSignal) {
    await this.ready();
    this.assertEnabled(signal);
    return this.snapshot();
  }

  async inspect(nodeId: string, signal?: AbortSignal): Promise<{ device: MatterDevice }> {
    const { devices } = await this.list(signal);
    const device = devices.find(device => device.nodeId === nodeId);
    if (!device) throw new DeviceError('INVALID_ARGUMENT', 'Matter device not found', 404);
    return { device };
  }

  private async saveNames(): Promise<void> {
    const temporary = join(this.directory, `names.${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify(this.names) + '\n', { mode: 0o600 });
    await rename(temporary, join(this.directory, 'names.json'));
  }

  async pair(pairingCode: string, name: string | undefined, signal: AbortSignal) {
    const driver = await this.ready();
    this.assertEnabled(signal);
    if (driver.devices().length >= 128) throw new DeviceError('RESOURCE_BUSY', 'Matter device limit reached (128)', 409);
    const nodeId = await driver.pair(pairingCode);
    // 配对已经发生时，即使请求期限到达，也保留身份并允许调用者重新列出设备。
    if (name) { this.names[nodeId] = name; await this.saveNames(); }
    this.changed();
    this.assertEnabled(signal);
    return this.inspect(nodeId, signal);
  }

  async rename(nodeId: string, name: string, signal: AbortSignal) {
    await this.inspect(nodeId, signal);
    this.names[nodeId] = name;
    await this.saveNames();
    this.changed();
    return this.inspect(nodeId, signal);
  }

  async remove(nodeId: string, signal: AbortSignal) {
    await this.inspect(nodeId, signal);
    const driver = await this.ready();
    this.assertEnabled(signal);
    // 只有设备确认撤销 Fabric 后才删除本地凭据；离线时保留以便重试。
    await driver.remove(nodeId);
    delete this.names[nodeId];
    await this.saveNames();
    this.changed();
    return { nodeId, removed: true };
  }

  async read(path: MatterAttributePath, signal: AbortSignal) {
    const driver = await this.ready();
    this.assertEnabled(signal);
    const value = await driver.read(path);
    this.assertEnabled(signal);
    return { value };
  }

  async write(path: MatterAttributePath, value: MatterValue, signal: AbortSignal) {
    const driver = await this.ready();
    this.assertEnabled(signal);
    const actual = await driver.write(path, value);
    this.changed();
    this.assertEnabled(signal);
    return { value: actual };
  }

  async invoke(path: MatterCommandPath, signal: AbortSignal) {
    const driver = await this.ready();
    this.assertEnabled(signal);
    const response = await driver.invoke(path);
    this.changed();
    this.assertEnabled(signal);
    return { response };
  }

  /** SDK 持续订阅设备；RPC 长轮询只观察已有状态，不建立第二条控制通道。 */
  async watch(revision: number, timeoutMs: number, signal: AbortSignal) {
    await this.ready();
    this.assertEnabled(signal);
    if (revision !== this.revision || timeoutMs === 0) return this.snapshot();
    if (this.listeners.size >= 128) throw new DeviceError('RESOURCE_BUSY', 'Matter watcher limit reached', 409);
    await new Promise<void>((resolve, reject) => {
      const finish = () => { clearTimeout(timer); this.listeners.delete(finish); signal.removeEventListener('abort', abort); resolve(); };
      const abort = () => { finish(); reject(new DeviceError('OPERATION_CANCELLED', 'Matter watch cancelled', 499)); };
      const timer = setTimeout(finish, timeoutMs);
      this.listeners.add(finish);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    this.assertEnabled(signal);
    return this.snapshot();
  }

  private async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const stopping = (async () => {
      await this.starting?.catch(() => {});
      const driver = this.driver;
      this.driver = undefined;
      this.changed();
      await driver?.close();
    })();
    this.stopping = stopping;
    try { await stopping; }
    finally { if (this.stopping === stopping) this.stopping = undefined; }
  }

  async close(): Promise<void> { this.closed = true; await this.stop(); }
}
