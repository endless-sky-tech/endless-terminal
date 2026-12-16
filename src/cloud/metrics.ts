import { relayPeriod } from '../common/cloud/guest.js';
import type { CloudStore } from './store.js';
import type { CloudRelayLimits } from './config.js';

const FAILURES = new Set(['INVITE_INVALID', 'INVITE_USED', 'INVITE_EXPIRED', 'ACCESS_DENIED', 'ACCESS_NOT_FOUND', 'ACCESS_REVOKED', 'ACCESS_EXPIRED', 'ACCESS_UNAVAILABLE', 'OWNER_UNAVAILABLE', 'IDENTITY_UNAVAILABLE', 'RATE_LIMITED', 'INCOMPATIBLE_SERVER', 'AUTH_FAILED', 'DEVICE_NOT_OWNED', 'RELAY_ACCOUNT_REQUIRED', 'RELAY_QUOTA_EXCEEDED', 'CLOUD_RELAY_QUOTA_EXCEEDED', 'GUEST_NOT_REGISTERED', 'DEVICE_GUEST_DISABLED', 'MEMBERSHIP_UNAVAILABLE', 'DEVICE_AUTH_TIMEOUT', 'AGENT_TIMEOUT', 'DEVICE_OFFLINE', 'DEVICE_BANNED', 'AGENT_UNAVAILABLE', 'TURN_UNAVAILABLE']);

/** 聚合统计只保存月份、计数、时长与字节，不保存 IP、凭据、SDP 或 RPC 内容。 */
export class CloudMetrics {
  private readonly recent = new Map<number, number>();
  constructor(private readonly store: CloudStore, private readonly limits: CloudRelayLimits) {}

  count(metric: string, amount = 1, period = relayPeriod()): void { this.store.recordCloudMetric(metric, amount, period); }
  reject(code: string): void { this.count('rejected.' + (FAILURES.has(code) ? code : 'AGENT_UNAVAILABLE')); }
  relay(bytes: number, direction: 'upload' | 'download'): void {
    if (!Number.isSafeInteger(bytes) || bytes < 1) return;
    this.count('relay.' + direction + 'Bytes', bytes);
    const second = Math.floor(Date.now() / 1000);
    this.recent.set(second, (this.recent.get(second) ?? 0) + bytes);
    this.pruneRecent(second);
  }
  private pruneRecent(second: number): void { for (const key of this.recent.keys()) if (key <= second - 30) this.recent.delete(key); }

  /** 按 UTC 月份拆分连接时长，关闭与当前快照使用同一口径。 */
  duration(transport: 'relay' | 'p2p' | 'turn', start: number, end = Date.now()): void {
    while (start < end) {
      const date = new Date(start), boundary = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      const next = Math.min(end, boundary);
      this.count(transport + '.durationMs', next - start, relayPeriod(date)); start = next;
    }
  }

  snapshot(active: { relay: number; p2p: number; turn: number; relayMs: number; p2pMs: number; turnMs: number }) {
    const period = relayPeriod(), values = this.store.cloudMetrics(period);
    const uploadBytes = values['relay.uploadBytes'] ?? 0, downloadBytes = values['relay.downloadBytes'] ?? 0;
    const usedBytes = Math.min(Number.MAX_SAFE_INTEGER, uploadBytes + downloadBytes), limitBytes = this.limits.monthlyBytes;
    const relayConnected = values['relay.connected'] ?? 0, p2pConnected = values['p2p.connected'] ?? 0;
    this.pruneRecent(Math.floor(Date.now() / 1000));
    const failures = Object.fromEntries(Object.entries(values).filter(([key]) => key.startsWith('rejected.')).map(([key, value]) => [key.slice(9), value]));
    return {
      period,
      connections: { relay: relayConnected, p2p: p2pConnected, p2pFailed: values['p2p.failed'] ?? 0,
        turn: values['turn.connected'] ?? 0, turnFailed: values['turn.failed'] ?? 0,
        turnDurationMs: (values['turn.durationMs'] ?? 0) + active.turnMs, activeTurn: active.turn,
        p2pSuccessRate: p2pConnected + (values['p2p.failed'] ?? 0) ? p2pConnected / (p2pConnected + (values['p2p.failed'] ?? 0)) : null,
        relayDurationMs: (values['relay.durationMs'] ?? 0) + active.relayMs, p2pDurationMs: (values['p2p.durationMs'] ?? 0) + active.p2pMs,
        activeRelay: active.relay, activeP2p: active.p2p, rejected: Object.values(failures).reduce((sum, value) => sum + value, 0), failureReasons: failures },
      relay: { uploadBytes, downloadBytes, usedBytes, limitBytes, bytesPerSecond: this.limits.bytesPerSecond,
        recentBytesPerSecond: [...this.recent.values()].reduce((sum, value) => sum + value, 0) / 30,
        alert: limitBytes === null ? 'unconfigured' : usedBytes >= limitBytes ? 'exceeded' : usedBytes >= limitBytes * 0.8 ? 'warning' : 'normal' },
    };
  }
}
