import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getDefaultConfigDir } from '../common/runtime.js';

/** 超长结果落盘到用户配置目录，避免在任意工作目录留下未跟踪文件。 */
export function artifactPath(extension: string): string {
  return resolve(getDefaultConfigDir(), 'output', 'endlesst-terminal', `${Date.now()}-${randomUUID()}.${extension}`);
}

export async function saveFile(path: string, data: string | Buffer): Promise<string> {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data, { flag: 'wx' });
  return target;
}

const debugFields = new Set(['rawData', 'cleanData', 'rawOutput', 'sentBytesHex', 'lineEndingBytesHex', 'packet', 'packets', 'trajectory']);

export async function presentResult(value: unknown, full: boolean): Promise<unknown> {
  const original = typeof value === 'string' ? { data: value } : value;
  if (full) return original;
  let truncated = false;
  const compact = (item: unknown): unknown => {
    if (typeof item === 'string' && item.length > 8000) { truncated = true; return item.slice(-8000); }
    if (Array.isArray(item)) return item.map(compact);
    if (item && typeof item === 'object') {
      const source = item as Record<string, unknown>;
      return Object.fromEntries(Object.entries(source)
        .filter(([key]) => !debugFields.has(key) && !(key === 'data' && typeof source.output === 'string'))
        .map(([key, child]) => [key, compact(child)]));
    }
    return item;
  };
  const result = compact(original);
  if (!truncated) return result;
  const path = await saveFile(artifactPath('json'), JSON.stringify(original, null, 2));
  // 统一信封：字段保持顶层可见，截断信息作为兄弟字段附加，下游脚本不再需要按大小切换取值路径。
  return { ...result as Record<string, unknown>, truncated: true, artifactPath: path };
}

export function operationFailed(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return result.ok === false || result.matched === false || result.hit === false || result.status === 'failed'
    || (typeof result.exitCode === 'number' && result.exitCode !== 0);
}
