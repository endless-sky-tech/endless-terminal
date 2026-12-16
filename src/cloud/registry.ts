import type { CloudStore } from './store.js';

export interface DeviceRecord {
  deviceId: string;
  name: string;
  version: string;
  capabilities: string[];
  /** agent 侧 node-datachannel 是否可用（决定能否协商 P2P）。 */
  p2p: boolean;
  firstSeen: string;
  lastSeen: string;
  lastHeartbeat?: string;
  online: boolean;
}

function now(): string {
  return new Date().toISOString();
}

/**
 * 设备唯一 ID 目录：内存为准（online 由连接状态决定），
 * cloud.db devices 表持久化历史设备（offline 仍可查询 firstSeen/lastSeen）。
 * 注册同步落库（失败抛错 → PERSIST_FAILED）；心跳进 dirty 集合由 store 合批落库。
 */
export class DeviceRegistry {
  private readonly devices = new Map<string, DeviceRecord>();

  constructor(private readonly store: CloudStore) {}

  async load(): Promise<void> {
    for (const item of this.store.listDevices()) {
      this.devices.set(item.deviceId, { ...item, online: false });
    }
  }

  upsert(info: { deviceId: string; name: string; version: string; capabilities: string[]; p2p: boolean }): DeviceRecord {
    const existing = this.devices.get(info.deviceId);
    const record: DeviceRecord = {
      deviceId: info.deviceId,
      name: info.name,
      version: info.version,
      capabilities: info.capabilities,
      p2p: info.p2p,
      firstSeen: existing?.firstSeen ?? now(),
      lastSeen: now(),
      ...(existing?.lastHeartbeat ? { lastHeartbeat: existing.lastHeartbeat } : {}),
      online: true,
    };
    this.store.upsertDevice(record);
    this.devices.set(info.deviceId, record);
    return record;
  }

  touch(deviceId: string): void {
    const record = this.devices.get(deviceId);
    if (!record) return;
    record.lastSeen = now();
    record.lastHeartbeat = record.lastSeen;
    this.store.markHeartbeat(deviceId, record.lastSeen);
  }

  setOnline(deviceId: string, online: boolean): void {
    const record = this.devices.get(deviceId);
    if (record && record.online !== online) {
      record.online = online;
      if (!online) {
        record.lastSeen = now();
        record.lastHeartbeat = record.lastSeen;
        this.store.markHeartbeat(deviceId, record.lastSeen);
      }
    }
  }

  get(deviceId: string): DeviceRecord | undefined {
    return this.devices.get(deviceId);
  }

  list(): DeviceRecord[] {
    return [...this.devices.values()].sort((a, b) => (a.online === b.online ? (a.lastSeen < b.lastSeen ? 1 : -1) : a.online ? -1 : 1));
  }

  async close(): Promise<void> {
    this.store.flushDirty();
  }
}
