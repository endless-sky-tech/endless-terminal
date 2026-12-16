import { z } from 'zod';

const path = z.string().min(1).max(4096).refine(value => !value.includes('\0'), 'Path contains NUL');
export const filePolicySchema = z.object({ hostRoots: z.array(path.regex(/^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\])/)).max(32), sshRoots: z.array(path.regex(/^\//)).max(32) }).strict();
export type FilePolicy = z.infer<typeof filePolicySchema>;
export const fileInputSchema = z.object({ path, mode: z.enum(['put', 'get']), size: z.number().int().nonnegative().safe().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(), offset: z.number().int().nonnegative().safe().optional(), resume: z.boolean().optional(), overwrite: z.boolean().optional() }).strict();
export type FileInput = z.infer<typeof fileInputSchema>;
export const fileOpenedSchema = z.object({ transferId: z.string().uuid(), streamId: z.string().uuid(), chunkBytes: z.number().int().positive(), window: z.number().int().positive(),
  path: z.string(), size: z.number().int().nonnegative().safe(), offset: z.number().int().nonnegative().safe(), sha256: z.string(), prefixSha256: z.string() }).strict();
