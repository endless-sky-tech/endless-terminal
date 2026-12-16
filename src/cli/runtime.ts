import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getAsset, isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';
import { getDefaultConfigDir } from '../common/runtime.js';

export const standalone = isSea();

export function cliVersion(): string {
  return standalone
    ? JSON.parse(getAsset('metadata', 'utf8')).version
    : createRequire(import.meta.url)('../../package.json').version;
}

/** 源码入口由 Node 启动，发行版直接重新启动自身；daemon 不依赖外部 Node。 */
export function cliProcessArgs(args: string[]): string[] {
  return standalone ? args : [...process.execArgv, process.argv[1], ...args];
}

export function skillContent(name: string): string {
  return standalone ? getAsset(`skill/${name}`, 'utf8')
    : readFileSync(fileURLToPath(new URL(`../../skills/endlesst-cli/${name}`, import.meta.url)), 'utf8');
}

export function mediaAsset(name: string): string {
  return standalone ? getAsset(`media/${name}`, 'utf8')
    : readFileSync(fileURLToPath(new URL(`./media/${name}`, import.meta.url)), 'utf8');
}

/** 系统加载器需要真实文件；按摘要缓存内置原生模块，升级和并发调用互不覆盖。 */
export function loadEmbeddedNative(): typeof import('node-datachannel') {
  const bytes = Buffer.from(getAsset('node_datachannel.node'));
  const sha = createHash('sha256').update(bytes).digest('hex');
  const cache = join(getDefaultConfigDir(), 'runtime', sha);
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const path = join(cache, 'node_datachannel.node');
  let valid = false;
  try { valid = createHash('sha256').update(readFileSync(path)).digest('hex') === sha; } catch { /* 首次运行 */ }
  if (!valid) {
    const temporary = join(cache, `${process.pid}-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
      try { renameSync(temporary, path); } catch (error) {
        // Windows 上另一调用可能刚加载同摘要文件，不能覆盖已映射的原生模块。
        if (createHash('sha256').update(readFileSync(path)).digest('hex') !== sha) throw error;
      }
    } finally { rmSync(temporary, { force: true }); }
  }
  return createRequire(join(dirname(process.execPath), 'endlesst-cli.cjs'))(path);
}
