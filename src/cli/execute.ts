import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import iconv from 'iconv-lite';
import type { JobView } from '../common/device/jobs.js';
import { DeviceClient, CliError } from './client.js';
import { RemoteStream, type StreamHandle } from './streams.js';

export async function execute(client: DeviceClient, kind: 'host' | 'ssh', input: Record<string, unknown>, requestTimeoutMs = 30000) {
  const { stdinFile, background, raw, outputEncoding = 'auto', ...params } = input;
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 2147000000) throw new CliError('INVALID_ARGUMENT', 'Request timeout must be a positive integer.', 2);
  if (stdinFile !== undefined && (typeof stdinFile !== 'string' || !stdinFile)) throw new CliError('INVALID_ARGUMENT', 'stdin-file must be a file path or -.', 2);
  if ((background !== undefined && typeof background !== 'boolean') || (raw !== undefined && typeof raw !== 'boolean') || (raw && background)) throw new CliError('INVALID_ARGUMENT', 'background/raw must be booleans; raw requires foreground execution.', 2);
  if (typeof outputEncoding !== 'string' || !['auto', 'base64'].includes(outputEncoding) && !iconv.encodingExists(outputEncoding)) throw new CliError('INVALID_ARGUMENT', 'Unknown output encoding.', 2);
  const operationId = params.operationId ?? randomUUID();
  let stream: RemoteStream | undefined;
  let source: Readable | undefined;
  if (stdinFile !== undefined) {
    if (stdinFile === '-') source = process.stdin;
    else {
      try {
        const file = await open(String(stdinFile), 'r');
        try {
          if (!(await file.stat()).isFile()) throw new Error('stdin-file must be a regular file.');
          source = file.createReadStream(); source.on('error', () => {});
        } catch (error) { await file.close(); throw error; }
      } catch (error) { throw new CliError('INVALID_INPUT', `Cannot open stdin file: ${(error as Error).message}`, 2); }
    }
  }
  let interrupted = false;
  const stop = () => { interrupted = true; void client.call('operation.cancel', { operationId }).catch(() => {}); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    const started = await client.call<JobView & Partial<StreamHandle>>(`${kind}.exec.start`, { ...params, operationId, stdin: stdinFile !== undefined }, requestTimeoutMs);
    if (stdinFile !== undefined) {
      if (!started.streamId) throw new Error('Task already exists; stdin cannot be replayed.');
      stream = new RemoteStream(client, started as StreamHandle, requestTimeoutMs, false); stream.on('error', () => {});
      for await (const data of source!) { if (!stream.write(data)) await once(stream, 'drain'); } stream.end(); await finished(stream, { readable: false });
    }
    if (background) return { ...await client.call<JobView>('operation.get', { operationId }), transport: client.transport };
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let stdoutOffset = 0, stderrOffset = 0;
    while (true) {
      const state = await client.call<JobView>('operation.get', { operationId }, requestTimeoutMs);
      const logs = await client.call<{ stdout: string; stderr: string; stdoutOffset: number; stderrOffset: number }>('operation.logs', { operationId, stdoutOffset, stderrOffset }, requestTimeoutMs);
      const out = Buffer.from(logs.stdout, 'base64'), err = Buffer.from(logs.stderr, 'base64');
      if (raw) { if (out.length && !process.stdout.write(out)) await once(process.stdout, 'drain'); if (err.length && !process.stderr.write(err)) await once(process.stderr, 'drain'); }
      else { stdout.push(out); stderr.push(err); }
      stdoutOffset = logs.stdoutOffset; stderrOffset = logs.stderrOffset;
      if (state.finishedAt && stdoutOffset >= state.stdoutBytes && stderrOffset >= state.stderrBytes) {
        const encoding = outputEncoding === 'auto' ? state.outputEncoding : outputEncoding;
        if (encoding !== 'base64' && !iconv.encodingExists(encoding)) throw new Error(`Unsupported Terminal encoding ${encoding}; read operation logs as base64.`);
        const decode = (parts: Buffer[]) => encoding === 'base64' ? Buffer.concat(parts).toString('base64') : iconv.decode(Buffer.concat(parts), encoding);
        return { ...state, outputEncoding: encoding, stdout: decode(stdout), stderr: decode(stderr), transport: client.transport };
      }
      if (interrupted) throw new Error('Execution interrupted; query operation status for the final outcome.');
      if (!out.length && !err.length) await new Promise(resolve => setTimeout(resolve, 100));
    }
  } catch (error) {
    throw new CliError(error instanceof CliError ? error.code : 'EXECUTION_FAILED', `${error instanceof Error ? error.message : String(error)} Operation ID: ${operationId}. Query operation status before retrying.`, error instanceof CliError ? error.exitCode : 1, { operationId });
  } finally { if (source !== process.stdin) source?.destroy(); stream?.destroy(); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}
