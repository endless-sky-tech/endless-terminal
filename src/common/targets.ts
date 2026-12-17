import { z } from 'zod';

const port = z.string().max(1024);
const baud = z.number().int().min(1).max(4000000);
const identity = { serialNumber: z.string().max(256).optional(), vendorId: z.string().max(32).optional(), productId: z.string().max(32).optional() };
const hid = z.object({ port, baudRate: baud, ...identity, driver: z.literal('ch9329').optional(), absoluteWidth: z.number().int().positive().max(4096).optional(), absoluteHeight: z.number().int().positive().max(4096).optional() }).strict();
/** 档案保存连接参数和常用操作引用；SSH 密码、私钥内容与账号凭据不属于档案。 */
export const targetSchema = z.object({
  id: z.string().uuid(), name: z.string().min(1).max(80).regex(/^\S(?:.*\S)?$/),
  boardId: z.string().trim().min(1).max(128).optional(),
  firmware: z.string().trim().min(1).max(128).optional(),
  power: z.object({ host: z.string().min(1).max(253), port: z.number().int().min(1).max(65535) }).strict().optional(),
  commandIds: z.array(z.string().min(1).max(256)).max(100).optional(),
  serial: z.object({ port, baudRate: baud, ...identity }).strict().optional(),
  video: z.object({ deviceId: z.string().max(1024), name: z.string().max(256).optional(),
    activeArea: z.strictObject({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
      width: z.number().int().positive(), height: z.number().int().positive() }).optional() }).strict().optional(),
  telnet: z.object({ host: z.string().min(1).max(253).regex(/^[^\s\x00-\x1f\x7f]+$/), port: z.number().int().min(1).max(65535) }).strict().optional(),
  hid: z.object({ keyboard: hid, mouse: hid }).strict().optional(),
  ssh: z.object({ host: z.string().max(256), port: z.number().int().min(1).max(65535), username: z.string().max(256),
    hostKeySha256: z.string().regex(/^(?:SHA256:[A-Za-z0-9+/]{43}=?)?$/), authMode: z.enum(['password', 'privateKeyPath', 'agent']),
    privateKeyPath: z.string().max(4096).optional() }).strict().optional(),
}).strict();
export type TargetProfile = z.infer<typeof targetSchema>;
