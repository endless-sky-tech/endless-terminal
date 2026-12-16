import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { presentResult } from '../../src/cli/output.js';

describe('presentResult 统一信封（issue 2026-09-29 #4/#5）', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'endlesst-output-'));
    process.env.ENDLESS_TERMINAL_CONFIG_DIR = dir;
  });

  afterEach(async () => {
    delete process.env.ENDLESS_TERMINAL_CONFIG_DIR;
    await rm(dir, { recursive: true, force: true });
  });

  it('未超长时字段保持顶层，无截断标记', async () => {
    const result = await presentResult({ nextCursor: 'abc:1', data: 'hello' }, false);
    expect(result).toEqual({ nextCursor: 'abc:1', data: 'hello' });
  });

  it('超长时字段仍在顶层，截断信息作为兄弟字段，完整 JSON 落盘到配置目录', async () => {
    const original = { nextCursor: 'abc:2', data: `${'x'.repeat(9000)}tail` };
    const result = await presentResult(original, false) as Record<string, unknown>;
    // 脚本不再需要按输出大小切换取值路径：nextCursor/data 始终在顶层。
    expect(result.nextCursor).toBe('abc:2');
    expect((result.data as string).length).toBe(8000);
    expect((result.data as string).endsWith('tail')).toBe(true);
    expect(result.truncated).toBe(true);
    // 落盘默认在用户配置目录，不再污染任意工作目录。
    expect(String(result.artifactPath).startsWith(dir)).toBe(true);
    const saved = JSON.parse(await readFile(String(result.artifactPath), 'utf8')) as { data: string };
    expect(saved.data).toBe(original.data);
  });

  it('--full 原样返回且不落盘', async () => {
    const original = { data: 'y'.repeat(9000) };
    const result = await presentResult(original, true);
    expect(result).toBe(original);
  });
});
