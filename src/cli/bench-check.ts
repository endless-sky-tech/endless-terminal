import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { collectRun, readRun, saveRun, type BenchRun } from './bench.js';
import { CliError } from './client.js';
import { resolveClient } from './servers.js';

// 只检查本轮新增 RX。缺失游标或会话变化时，已有输出可能来自另一次启动。
export function checkEvidence(previous: BenchRun, run: BenchRun, expected: string, forbidden: string, requireFrame: boolean) {
  if (run.binding !== previous.binding || run.targetId !== previous.targetId || run.previous !== previous.id ||
      !previous.serial || !run.serial || previous.serial.sessionId !== run.serial.sessionId ||
      run.serial.gap || previous.serial.gap || !run.serial.data.length)
    return { status: 'inconclusive', reason: 'serial-incomplete' } as const;
  if (run.serial.data.includes(forbidden)) return { status: 'failed', reason: 'fault-observed' } as const;
  if (!run.serial.data.includes(expected)) return { status: 'failed', reason: 'expected-not-found' } as const;
  if (requireFrame && !run.frame) return { status: 'inconclusive', reason: 'frame-missing' } as const;
  return { status: 'passed', reason: 'criteria-met' } as const;
}

type Alert = Exclude<ReturnType<typeof checkEvidence>, { status: 'passed' }> |
  { status: 'error'; reason: 'check-error' };

// 固定回环地址、单次发送、不跟随重定向。通知只含固定枚举与此次检查的随机编号。
async function notify(port: number | undefined, checkId: string, alert: Alert) {
  if (!port) return 'disabled';
  const body = JSON.stringify({ event: 'endlesst.bench.check', checkId, status: alert.status, reason: alert.reason });
  return new Promise<'delivered' | 'failed'>(resolve => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/regression', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(3000) }, res => {
      res.destroy();
      resolve(res.statusCode && res.statusCode >= 200 && res.statusCode < 300 ? 'delivered' : 'failed');
    });
    req.on('error', () => resolve('failed'));
    req.end(body);
  });
}

export async function checkBench(values: Record<string, unknown>) {
  const port = values['notify-port'] === undefined ? undefined : Number(values['notify-port']);
  if (port !== undefined && (!/^\d+$/.test(String(values['notify-port'])) || port < 1 || port > 65535))
    throw new CliError('INVALID_ARGUMENT', '--notify-port 必须是 1 至 65535 的整数。', 2);
  const expected = String(values.expect), forbidden = String(values.pattern);
  if (!expected.trim() || !forbidden.trim() || expected.includes(forbidden))
    throw new CliError('INVALID_ARGUMENT', '请提供非空的成功与故障标记，成功标记不能包含故障标记。', 2);
  const checkId = randomUUID();
  try {
    const previous = await readRun(String(values.input));
    const client = await resolveClient(values);
    let run: BenchRun;
    try { run = await collectRun(client, String(values.id), previous); }
    finally { await client.dispose(); }
    const saved = await saveRun(String(values.output), run);
    const verdict = checkEvidence(previous, run, expected, forbidden, values['require-frame'] === true);
    const notification = verdict.status === 'passed' ? 'not-needed' : await notify(port, checkId, verdict);
    return { checkId, ...verdict, notification, ...saved };
  } catch (error) {
    const notification = await notify(port, checkId, { status: 'error', reason: 'check-error' });
    const cause = error instanceof CliError ? error : new CliError('LOCAL_ERROR', '请检查采集文件及输出目录。', 1);
    throw new CliError(cause.code, cause.message, cause.exitCode, { checkId, notification });
  }
}
