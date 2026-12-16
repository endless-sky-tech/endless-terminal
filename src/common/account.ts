import { z } from 'zod';

export const accountLoginSchema = z.object({
  username: z.string().trim().min(1).max(128),
  password: z.string().min(1).max(4096),
}).strict();
export const accountSignupSchema = z.object({
  username: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$/),
  password: z.string().min(8).max(128),
  confirmPassword: z.string().min(8).max(128),
}).strict().refine(value => value.password === value.confirmPassword);
export const accountStatusSchema = z.object({
  authenticated: z.boolean(),
  member: z.object({ username: z.string(), displayName: z.string(), planLabel: z.string() }).strict().optional(),
  devices: z.array(z.object({ deviceId: z.string(), name: z.string(), online: z.boolean() }).strict()).optional(),
  currentDevice: z.object({ name: z.string(), bound: z.boolean() }).strict().optional(),
  usage: z.object({ devices: z.number(), relayUsedBytes: z.number(), relayLimitBytes: z.number().nullable() }).strict().optional(),
  bindingError: z.string().optional(),
}).strict();
