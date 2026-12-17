import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import limits from './budgets.json';

type Metric = keyof typeof limits;

export async function measure<T>(samples: number[], task: () => Promise<T>) {
  const since = performance.now();
  const result = await task();
  samples.push(performance.now() - since);
  return result;
}

export function stats(samples: number[]) {
  if (!samples.length || samples.some(value => !Number.isFinite(value) || value < 0)) throw new Error('性能样本缺失或无效');
  const sorted = [...samples].sort((a, b) => a - b);
  const quantile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return { count: sorted.length, p50: quantile(0.5), p95: quantile(0.95), max: quantile(1) };
}

// 先写实测值再判定，超预算也保留诊断证据。内存使用峰值增量，耗时使用 P95。
export async function report(dir: string, name: string, measurements: Partial<Record<Metric, number[]>>, details = {}) {
  const exceeded: Metric[] = [];
  const results = {};
  for (const key of Object.keys(measurements) as Metric[]) {
    const metrics = stats(measurements[key]!);
    const value = key === 'peakRssGrowthMiB' ? metrics.max : metrics.p95;
    if (!(value <= limits[key])) exceeded.push(key);
    Object.assign(results, { [key]: { ...metrics, limit: limits[key] } });
  }
  const result = { at: new Date().toISOString(), platform: process.platform, node: process.version, ...details, results, exceeded };
  await writeFile(join(dir, name + '.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
  if (exceeded.length) throw new Error('超过性能预算 ' + exceeded.join(', '));
}
