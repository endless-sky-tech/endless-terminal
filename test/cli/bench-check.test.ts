import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { checkBench, checkEvidence } from '../../src/cli/bench-check.js';
import { type BenchRun } from '../../src/cli/bench.js';
import { describePath } from '../../src/cli/schema.js';

const at = new Date().toISOString();
const serial = { sessionId: randomUUID(), nextCursor: '2', oldestCursor: '1', data: 'ok [1]', at };
const before: BenchRun = { format: 'endlesst.run/1', id: randomUUID(), at, targetId: randomUUID(), board: 'board',
  firmware: 'a', binding: '0'.repeat(64), serial, missing: ['video'] };
const after: BenchRun = { ...before, id: randomUUID(), previous: before.id, firmware: 'b' };
const check = (changes: Partial<BenchRun> = {}, frame = false) =>
  checkEvidence(before, { ...after, ...changes }, 'ok [1]', 'fail.*', frame);

it('原文判定不执行正则，故障优先于成功，画面要求独立于串口', () => {
  expect(check().status).toBe('passed');
  expect(check({ serial: { ...serial, data: 'ok 1' } }).reason).toBe('expected-not-found');
  expect(check({ serial: { ...serial, data: 'ok [1] fail.*' } }).reason).toBe('fault-observed');
  expect(check({}, true)).toEqual({ status: 'inconclusive', reason: 'frame-missing' });
});

it('旧样本、换板、无新串口数据和游标断档都不能通过', () => {
  for (const changes of [{ previous: randomUUID() }, { binding: '1'.repeat(64) }, { targetId: randomUUID() },
    { serial: undefined }, { serial: { ...serial, data: '' } }, { serial: { ...serial, sessionId: randomUUID() } }])
    expect(check(changes).status).toBe('inconclusive');
  for (const gap of ['overflow', 'session-changed', 'cursor-reset'] as const)
    expect(check({ serial: { ...serial, gap } }).status).toBe('inconclusive');
});

it('明确要求设备和两种标记，非法通知地址在读取凭据前拒绝', async () => {
  const schema = describePath('bench check');
  if (!schema || !('options' in schema)) throw new Error('缺失 bench check 的选项定义');
  const required = schema.options.filter(o => o.required).map(o => o.flag);
  expect(required).toEqual(['--device', '--id', '--input', '--output', '--expect', '--pattern']);
  for (const port of ['0', '65536', '1e2', '80/path', 'http://127.0.0.1']) {
    await expect(checkBench({ 'notify-port': port, expect: 'ready', pattern: 'fail' })).rejects.toMatchObject({ exitCode: 2 });
  }
  await expect(checkBench({ expect: 'failed', pattern: 'fail' })).rejects.toMatchObject({ exitCode: 2 });
});

it('读取失败时只通知一次，不跟随重定向，也不发送输入参数、路径和异常正文', async () => {
  const received: string[] = [];
  const inbox = createServer(async (request, response) => {
    let message = '';
    for await (const chunk of request) message += chunk;
    received.push(message);
    response.writeHead(307, { Location: '/unexpected' }).end();
  });
  await new Promise<void>((resolve, reject) => inbox.once('error', reject).listen(0, '127.0.0.1', resolve));
  onTestFinished(() => { inbox.close(); });
  const port = (inbox.address() as { port: number }).port;
  const result = checkBench({ input: join(tmpdir(), randomUUID()), expect: 'private', pattern: 'secret', 'notify-port': port });
  await expect(result).rejects.toMatchObject({ exitCode: 1, data: { notification: 'failed' } });
  expect(received.map(value => JSON.parse(value))).toEqual([
    { event: 'endlesst.bench.check', status: 'error', reason: 'check-error', checkId: expect.any(String) },
  ]);
});
