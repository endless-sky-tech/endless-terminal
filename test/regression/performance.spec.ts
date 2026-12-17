import { it } from 'vitest';
import { collectRun } from '../../src/cli/bench.js';
import { resolveClient } from '../../src/cli/servers.js';
import { target } from '../helpers/direct-bench.js';
import { lab, output } from './lab.js';
import { measure, report } from './measure.js';

it('记录 CLI 冷启动、直连重建、常驻 RPC 和模拟采集延迟', async () => {
  const { cli, pair, feed } = await lab();
  await pair('observer');
  const coldStatusMs: number[] = [], reconnectMs: number[] = [], warmHealthMs: number[] = [], captureMs: number[] = [];
  for (let i = 0; i < 12; i++) {
    await measure(coldStatusMs, () => cli('observer', ['device', 'status', '--device', 'lab']));
  }
  for (let i = 0; i < 30; i++) {
    const client = await measure(reconnectMs, () => resolveClient({ device: 'lab' }));
    await client.dispose();
  }
  const client = await resolveClient({ device: 'lab' });
  try {
    await feed('serial ready\n');
    for (let i = 0; i < 100; i++) await measure(warmHealthMs, () => client.health());
    for (let i = 0; i < 50; i++) {
      const sample = await measure(captureMs, () => collectRun(client, target.id));
      if (!sample.frame || sample.serial?.data !== 'serial ready\n') throw new Error('性能样本不完整');
    }
    await report(output, 'performance', { coldStatusMs, warmHealthMs, reconnectMs, captureMs });
  } finally { await client.dispose(); }
});
