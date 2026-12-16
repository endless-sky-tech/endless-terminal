import { z } from 'zod';

export const WECHAT_INBOX_PORT = 17346;
export const WECHAT_INBOX_PATH = '/wechat';
export const WECHAT_TOKEN_ENV = 'ENDLESST_WECHAT_RELAY_TOKEN';
export function validWeChatToken(token: string | undefined): token is string {
  return Boolean(token && token.length <= 1024 && /^[A-Za-z0-9._~+/-]+=*$/.test(token));
}

export const wechatDeliveryId = z.string().regex(/^[\w.:-]{1,128}$/);
const wechatEventFields = {
  deliveryId: wechatDeliveryId,
  app: z.string().min(1).max(256),
  createdAt: z.iso.datetime({ offset: true }),
};
export const wechatNotificationSchema = z.object({
  ...wechatEventFields,
  eventType: z.enum(['notification.added', 'notification.changed']),
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(512).optional(),
  body: z.string().min(1).max(4096).optional(),
}).strict();
export const wechatEventSchema = z.object({
  ...wechatEventFields,
  event: z.literal('wechat.notification'),
  notificationId: wechatNotificationSchema.shape.id,
  conversation: wechatNotificationSchema.shape.title,
  summary: wechatNotificationSchema.shape.body,
}).strict();
export type WeChatEvent = z.infer<typeof wechatEventSchema>;
