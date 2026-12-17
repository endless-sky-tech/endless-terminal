import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { report, stats } from '../regression/measure.js';

it('按最近秩计算分位，错误样本和超预算都要阻止回归通过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bench-metrics-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  expect(stats(Array.from({ length: 20 }, (_, i) => 20 - i))).toEqual({ count: 20, p50: 10, p95: 19, max: 20 });
  for (const sample of [[], [NaN], [-1], [Infinity]]) expect(() => stats(sample)).toThrow();
  await expect(report(dir, 'sample', { captureMs: [99999] })).rejects.toThrow('captureMs');
  const result = JSON.parse(await readFile(join(dir, 'sample.json'), 'utf8'));
  expect(result.exceeded).toEqual(['captureMs']);
});
