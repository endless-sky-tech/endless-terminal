import { z } from 'zod';

export const executionOptions = {
  operationId: z.uuid(),
  stdin: z.boolean().optional(),
  runTimeoutMs: z.number().int().min(1).max(86_400_000).optional(),
  maxOutputBytes: z.number().int().min(1).max(64 * 1024 * 1024).optional(),
};
export const hostExecution = {
  command: z.string().min(1).max(65_536).optional(),
  shell: z.enum(['cmd', 'powershell', 'sh', 'none']).optional(),
  program: z.string().min(1).max(4096).optional(),
  args: z.array(z.string().max(131072)).max(256).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(65_536)).optional(),
};
export const jobSchema = z.object({
  operationId: z.uuid(), kind: z.enum(['host', 'ssh']), state: z.enum(['running', 'succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted']),
  startedAt: z.string(), finishedAt: z.string().optional(), exitCode: z.number().int().nullable(), signal: z.string().nullable(),
  stdoutBytes: z.number().int().nonnegative(), stderrBytes: z.number().int().nonnegative(), outputEncoding: z.string(), error: z.string().optional(),
}).strict();
export type JobView = z.infer<typeof jobSchema>;
