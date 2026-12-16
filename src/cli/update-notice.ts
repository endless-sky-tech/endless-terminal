import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { compareVersions, latestCliForPlatform } from './update.js';

const hour = 60 * 60 * 1000;
const day = 24 * hour;
const cacheSchema = z.object({
  nextCheck: z.number().finite(), latest: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/).optional(),
  remindedAt: z.number().finite().optional(),
});
type Cache = z.infer<typeof cacheSchema>;

export async function cliUpdateNotice(current: string, base: string, directory: string, json: boolean,
  lookup = latestCliForPlatform, now = Date.now()) {
  const key = createHash('sha256').update(JSON.stringify([base, current, process.platform, process.arch])).digest('hex').slice(0, 24);
  const file = join(directory, `cli-update-${key}.json`);
  const lock = file + '.lock';
  const temp = file + '.' + randomUUID() + '.tmp';
  async function read(): Promise<Cache> {
    try { return cacheSchema.parse(JSON.parse(await readFile(file, 'utf8'))); }
    catch { return { nextCheck: 0 }; }
  }
  const due = (cache: Cache) => cache.nextCheck <= now || cache.nextCheck > now + day;
  function notice(cache: Cache) {
    if (!cache.latest || compareVersions(cache.latest, current) <= 0) return;
    if (!json && cache.remindedAt !== undefined && cache.remindedAt <= now && now - cache.remindedAt < day) return;
    return { event: 'cli.update.available', current, latest: cache.latest, command: 'endlesst-cli update' };
  }

  let cache = await read();
  const cached = notice(cache);
  if (!due(cache) && (json || !cached)) return cached;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // 并行的 Agent 命令共用一次检查，异常退出的锁在一分钟后可回收。
  try {
    const info = await stat(lock);
    if (now - info.mtimeMs < 60_000 && info.mtimeMs < now + 60_000) return json ? notice(cache) : undefined;
    await rm(lock, { force: true });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try { await writeFile(lock, '', { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return json ? notice(cache) : undefined;
    throw error;
  }
  try {
    cache = await read();
    if (due(cache)) {
      try {
        const latest = await lookup(current, base);
        cache = { latest, nextCheck: now + day, remindedAt: latest === cache.latest ? cache.remindedAt : undefined };
      } catch { cache = { nextCheck: now + hour }; }
    }
    const result = notice(cache);
    if (result && !json) cache.remindedAt = now;
    await writeFile(temp, JSON.stringify(cache), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
    return result;
  } finally {
    await rm(temp, { force: true });
    await rm(lock, { force: true });
  }
}
