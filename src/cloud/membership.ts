import { createHash } from 'node:crypto';
import { CasdoorClient, type MemberIdentity, type Subscription } from './casdoor.js';
import type { Entitlements, MembershipConfig } from './membership-config.js';

export interface MemberAccess extends MemberIdentity {
  planId: string; planLabel: string; entitlements: Entitlements; subscriptionEndsAt: string | null;
}
/** 短缓存只缓存可信上游查询；到期按当前时间判断，失败不能延用旧的付费权益。 */
export class MembershipService {
  readonly casdoor: CasdoorClient;
  private readonly cache = new Map<string, { member: MemberIdentity; subscriptions: Subscription[]; until: number }>();
  private readonly pending = new Map<string, Promise<{ member: MemberIdentity; subscriptions: Subscription[]; until: number }>>();
  constructor(readonly config: MembershipConfig) { this.casdoor = new CasdoorClient(config); }
  async owner(userId: string): Promise<MemberAccess> {
    const key = `owner:${userId}`;
    let record = this.cache.get(key);
    if (!record || record.until <= Date.now()) {
      let query = this.pending.get(key);
      if (!query) {
        query = this.casdoor.owner(userId).then(value => {
          const result = { ...value, until: Date.now() + 30_000 };
          for (const [id, cached] of this.cache) if (cached.until <= Date.now()) this.cache.delete(id);
          if (this.cache.size >= 4096) this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(key, result); return result;
        });
        this.pending.set(key, query);
      }
      try { record = await query; } finally { this.pending.delete(key); }
    }
    return this.select(record);
  }
  async access(token: string, fresh = false): Promise<MemberAccess> {
    const key = createHash('sha256').update(token).digest('hex');
    let record = this.cache.get(key);
    if (fresh || !record || record.until <= Date.now() || record.member.expiresAt <= Date.now()) {
      let query = this.pending.get(key);
      if (!query) {
        query = (async () => {
          const member = await this.casdoor.identify(token);
          const subscriptions = await this.casdoor.subscriptions(token, member);
          const result = { member, subscriptions, until: Math.min(Date.now() + 30_000, member.expiresAt) };
          for (const [id, value] of this.cache) if (value.until <= Date.now()) this.cache.delete(id);
          if (this.cache.size >= 4096) this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(key, result);
          return result;
        })();
        this.pending.set(key, query);
      }
      try { record = await query; }
      finally { this.pending.delete(key); }
    }
    return this.select(record);
  }
  private select(record: { member: MemberIdentity; subscriptions: Subscription[] }): MemberAccess {
    const now = Date.now();
    const active = record.subscriptions.filter(sub => sub.state === 'Active'
      && Date.parse(sub.startTime) <= now && Date.parse(sub.endTime) > now);
    const offers = this.config.plans.flatMap(plan => active.filter(sub => sub.plan === plan.casdoorPlan).map(sub => ({ plan, sub })));
    offers.sort((a, b) => b.plan.priority - a.plan.priority || Date.parse(b.sub.endTime) - Date.parse(a.sub.endTime));
    const selected = offers[0];
    return { ...record.member, planId: selected?.plan.id ?? 'free', planLabel: selected?.plan.label ?? 'Free',
      entitlements: selected ? { relayMonthlyBytes: selected.plan.relayMonthlyBytes } : this.config.free,
      subscriptionEndsAt: selected?.sub.endTime ?? null };
  }
}
