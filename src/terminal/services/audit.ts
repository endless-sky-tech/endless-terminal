import { DeviceError } from '../../common/device/protocol.js';

const DEFAULT_LEASE_TTL_MS = 120_000;
const MAX_LEASE_TTL_MS = 2_147_000_000;
const JOURNAL_LIMIT = 500;

export interface OperationJournalEvent {
  phase: 'started' | 'finished' | 'timeout' | 'cancelled';
  requestId: string;
  traceId: string;
  method: string;
  actor?: string;
  resource?: string;
  status?: 'ok' | 'error' | 'timeout' | 'cancelled';
  errorCode?: string;
  errorMessage?: string;
  startedAt: string;
  finishedAt?: string;
  elapsedMs?: number;
  inputKeys?: string[];
}

/**
 * RPC 最近操作仅保存在有界内存中，供 system.history 查询；重启后清空，不写磁盘。
 * 只记录元数据，不保留输入载荷。
 */
export class OperationJournal {
  private readonly events: OperationJournalEvent[] = [];

  record(event: OperationJournalEvent): void {
    this.events.push(event);
    this.trim();
  }

  recent(limit = 100): OperationJournalEvent[] {
    const count = Math.max(1, Math.min(JOURNAL_LIMIT, Math.floor(limit)));
    return this.events.slice(-count);
  }

  private trim(): void {
    if (this.events.length > JOURNAL_LIMIT) this.events.splice(0, this.events.length - JOURNAL_LIMIT);
  }
}

interface LeaseEntry {
  owner: string;
  deadlineAt: number;
}

/** 同一设备资源的写操作互斥；读操作不申请 lease。 */
export class ResourceLeaseManager {
  private readonly leases = new Map<string, LeaseEntry>();

  acquire(resource: string, owner: string, ttlMs = DEFAULT_LEASE_TTL_MS): () => void {
    const now = Date.now();
    const existing = this.leases.get(resource);
    if (existing && existing.owner !== owner) {
      throw new DeviceError('RESOURCE_BUSY', `资源 ${resource} 正在被其他请求使用，请稍后重试。`, 409);
    }

    const deadlineAt = now + Math.max(1_000, Math.min(MAX_LEASE_TTL_MS, ttlMs));
    this.leases.set(resource, { owner, deadlineAt });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.leases.get(resource);
      if (current?.owner === owner) this.leases.delete(resource);
    };
  }

  snapshot(): Array<{ resource: string; deadlineAt: string }> {
    const result: Array<{ resource: string; deadlineAt: string }> = [];
    for (const [resource, lease] of this.leases) {
      result.push({ resource, deadlineAt: new Date(lease.deadlineAt).toISOString() });
    }
    return result;
  }
}

export class RpcRuntime {
  readonly journal = new OperationJournal();
  readonly leases = new ResourceLeaseManager();
}
