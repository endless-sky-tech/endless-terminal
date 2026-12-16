import { z } from 'zod';

/** 云端商业能力配置；金额、币种、支付渠道与订阅周期由 Casdoor 管理。 */
const origin = z.string().url().refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
    && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
}, '必须是 HTTPS 来源，本机测试可用 HTTP。').transform(value => new URL(value).origin);
const name = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const entitlementSchema = z.object({
  relayMonthlyBytes: z.number().int().nonnegative().safe().nullable().default(null),
}).strict();
export const membershipConfigSchema = z.object({
  origin,
  issuer: origin,
  application: name,
  clientId: z.string().min(1).max(200),
  clientSecretEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  organization: name,
  /** 商户渠道就绪后才开放购买；订阅与设备管理可提前部署。 */
  paymentsEnabled: z.boolean().default(false),
  free: entitlementSchema,
  plans: z.array(z.object({
    id: name,
    label: z.string().min(1).max(100),
    casdoorPlan: name,
    priority: z.number().int().min(1).max(100_000),
    checkoutUrl: z.string().url(),
    ...entitlementSchema.shape,
  }).strict()).min(1).max(100),
}).strict().superRefine((config, ctx) => {
  if (new Set(config.plans.map(plan => plan.id)).size !== config.plans.length
    || new Set(config.plans.map(plan => plan.casdoorPlan)).size !== config.plans.length) {
    ctx.addIssue({ code: 'custom', message: '套餐 ID 与 Casdoor Plan 必须唯一。' });
  }
  for (const plan of config.plans) {
    const url = new URL(plan.checkoutUrl);
    if (url.origin !== config.issuer || url.username || url.password || url.hash) {
      ctx.addIssue({ code: 'custom', message: '购买入口必须属于配置的 Casdoor 来源。' });
    }
  }
});
export type MembershipConfig = z.infer<typeof membershipConfigSchema>;
export type Entitlements = z.infer<typeof entitlementSchema>;
