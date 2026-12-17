// 与冷启动测量使用同一 CLI 客户端，保持直连，测到每帧全部到达并通过摘要核对。
import { createHash } from 'node:crypto';
import { resolveClient } from '../../dist/cli/servers.js';
import { RemoteStream } from '../../dist/cli/streams.js';

const client = await resolveClient({ device: 'lab' });
try {
  const { computers } = await client.call('computer.list');
  if (client.transport !== 'direct' || computers.length !== 1 || computers[0].kind !== 'dut') throw Error('测试台身份不匹配');
  const target = computers[0].target;
  const samples = [];
  let last;
  for (let i = 0; i <= 100; i++) {
    const start = performance.now();
    const response = last ? await client.call('computer.click', { target, frameId: last.captureId, x: 360, y: 280, afterCapture: true })
      : await client.call('computer.capture', { target });
    const { capture } = response;
    if (capture.width !== 1920 || capture.height !== 1080 || (last && (last.sha256 === capture.sha256 || !response.applied)))
      throw Error('未收到更新的 1080p 回帧');
    const stream = new RemoteStream(client, response);
    const hash = createHash('sha256');
    try {
      for await (const chunk of stream) hash.update(chunk);
      if (stream.bytesRead !== capture.size || hash.digest('hex') !== capture.sha256) throw Error('回帧不完整');
    } finally { stream.destroy(); }
    if (i) samples.push(performance.now() - start);
    last = capture;
  }
  process.stdout.write(JSON.stringify(samples));
} finally { await client.dispose(); }
