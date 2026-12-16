import { z } from 'zod';

export const powerTarget = z.object({
  host: z.string().min(1).max(253).regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/),
  port: z.number().int().min(1).max(65535).optional(),
}).strict();
export const relayState = z.enum(['on', 'off']);
export const powerReadings = {
  voltage: z.number().optional(), current: z.number().optional(),
  power: z.number().optional(), energy: z.number().optional(),
};
export const powerStatus = z.object({ state: relayState, ...powerReadings }).strict();
export type PowerTarget = z.infer<typeof powerTarget>;
export type PowerStatus = z.infer<typeof powerStatus>;
