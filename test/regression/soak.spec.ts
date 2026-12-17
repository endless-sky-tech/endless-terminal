import { setTimeout as delay } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, vi } from 'vitest';
import { collectRun } from '../../src/cli/bench.js';
import { resolveClient } from '../../src/cli/servers.js';
import { target } from '../helpers/direct-bench.js';
import { lab, output } from './lab.js';
import { measure, report } from './measure.js';

const seconds = Number(process.env.ENDLESST_SOAK_SECONDS ?? '60');
if (!Number.isSafeInteger(seconds) || seconds < 5 || seconds > 86400) throw new Error('ENDLESST_SOAK_SECONDS 需为 5 至 86400 的整数');

it('持续按游标核对串口序号、帧和断线续读，限制内存增长', { timeout: seconds * 1000 + 45_000 }, async () => {
  const { server, feed, pair } = await lab();
  await pair('observer');
  let client = await resolveClient({ device: 'lab' });
  const captureMs: number[] = [], reconnectMs: number[] = [];
  let rounds = 0, bytes = 0, peakRssGrowthMiB = 0;
  const started = performance.now();
  const progress = () => ({ elapsedMs: performance.now() - started, rounds, bytes, reconnects: reconnectMs.length, peakRssGrowthMiB });
  let checkpoint = 0;
  try {
    await feed('start\n');
    let previous = await collectRun(client, target.id);
    if (!previous.frame || previous.serial?.data !== 'start\n') throw new Error('持续测试缺少初始样本');
    const initial = process.memoryUsage.rss();
    do {
      const line = String(rounds).padStart(10, '0') + 'x'.repeat(1013) + '\n';
      await feed(line);
      if (rounds % 50 === 10) {
        await client.dispose();
        client = await measure(reconnectMs, () => resolveClient({ device: 'lab' }));
      }
      const run = await measure(captureMs, () => collectRun(client, target.id, previous));
      if (!run.frame || run.frame.data !== previous.frame?.data || run.serial?.gap || run.serial?.data !== line)
        throw new Error('第 ' + rounds + ' 轮丢帧、丢字节或重复读取');
      previous = run;
      bytes += Buffer.byteLength(line);
      rounds++;
      vi.mocked(server.videoManager.captureFrame).mockClear();
      peakRssGrowthMiB = Math.max(peakRssGrowthMiB, (process.memoryUsage.rss() - initial) / 1048576);
      if (performance.now() >= checkpoint) {
        await writeFile(join(output, 'soak-progress.json'), JSON.stringify(progress()) + '\n');
        checkpoint = performance.now() + 30_000;
      }
      await delay(50);
    } while (performance.now() - started < seconds * 1000);
    await report(output, 'soak', { captureMs, reconnectMs, peakRssGrowthMiB: [peakRssGrowthMiB] }, progress());
    if (rounds < seconds * 5) throw new Error('持续采集低于每秒 5 轮');
  } finally {
    await client.dispose();
    await writeFile(join(output, 'soak-progress.json'), JSON.stringify(progress()) + '\n');
  }
});
