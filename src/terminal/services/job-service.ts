import { mkdir, open, readdir, readFile, writeFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { JobView } from '../../common/device/jobs.js';
import { jobSchema } from '../../common/device/jobs.js';
import { DeviceError } from '../../common/device/protocol.js';
import { ReliableStreams } from './reliable-streams.js';
import { hostProcess, sshProcess, type ExecProcess, type HostExecution } from './exec-process.js';
import type { SshService, SshTarget } from './ssh-service.js';

interface Job { view: JobView; owner: string; local: boolean; digest: string; process?: ExecProcess; done?: Promise<void>; streamId?: string; persist: Promise<void> }
type Input = HostExecution & Partial<SshTarget> & { operationId: string; stdin?: boolean; runTimeoutMs?: number; maxOutputBytes?: number };

/** 任务记录先落盘再启动；日志保留原始字节，重启只标记中断，绝不重放命令。 */
export class JobService {
  private readonly jobs = new Map<string, Job>();
  private readonly ready: Promise<void>;
  constructor(private readonly directory: string, private readonly streams: ReliableStreams, private readonly ssh: SshService) { this.ready = this.restore(); }
  private async restore() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      try {
        const saved = JSON.parse(await readFile(join(this.directory, name), 'utf8'));
        const job: Job = { view: jobSchema.parse(saved.view), owner: String(saved.owner), local: saved.local === true, digest: String(saved.digest), persist: Promise.resolve() };
        if (job.view.operationId + '.json' !== name) continue;
        for (const field of ['stdout', 'stderr'] as const) { const info = await stat(this.path(job, field)).catch(() => undefined); if (info) job.view[field === 'stdout' ? 'stdoutBytes' : 'stderrBytes'] = info.size; }
        if (job.view.state === 'running') { job.view.state = 'interrupted'; job.view.finishedAt = new Date().toISOString(); job.view.error = 'Terminal restarted; process outcome is unknown.'; await this.save(job); }
        this.jobs.set(job.view.operationId, job);
      } catch { /* 损坏记录不影响其他任务；保留文件供诊断。 */ }
    }
  }
  private path(job: Job, suffix: string) { return join(this.directory, `${job.view.operationId}.${suffix}`); }
  private save(job: Job) {
    const data = JSON.stringify({ view: job.view, owner: job.owner, local: job.local, digest: job.digest });
    job.persist = job.persist.catch(() => {}).then(async () => { await writeFile(this.path(job, 'tmp'), data, { mode: 0o600 }); await rename(this.path(job, 'tmp'), this.path(job, 'json')); });
    return job.persist;
  }
  async start(kind: 'host' | 'ssh', input: Input, owner: string, local: boolean, signal: AbortSignal) {
    await this.ready;
    const digest = createHash('sha256').update(JSON.stringify({ kind, input })).digest('hex');
    const existing = this.jobs.get(input.operationId);
    if (existing) { if (existing.owner !== owner || existing.digest !== digest) throw new DeviceError('IDEMPOTENCY_CONFLICT', 'Operation ID is already used.'); return { ...existing.view }; }
    if ([...this.jobs.values()].filter(job => job.view.state === 'running').length >= 16) throw new DeviceError('RESOURCE_BUSY', 'Job concurrency limit reached (16).');
    const job: Job = { owner, local, digest, persist: Promise.resolve(), view: { operationId: input.operationId, kind, state: 'running', startedAt: new Date().toISOString(), exitCode: null, signal: null, stdoutBytes: 0, stderrBytes: 0, outputEncoding: 'utf8' } };
    this.jobs.set(input.operationId, job);
    if (this.jobs.size > 500) {
      const oldest = [...this.jobs.values()].filter(job => job.view.finishedAt).sort((a, b) => a.view.startedAt.localeCompare(b.view.startedAt))[0];
      if (!oldest) throw new DeviceError('RESOURCE_BUSY', 'Job retention limit reached.');
      this.jobs.delete(oldest.view.operationId);
      await oldest.done;
      for (const suffix of ['json', 'stdout', 'stderr']) await unlink(this.path(oldest, suffix)).catch(() => {});
    }
    let stdout: Awaited<ReturnType<typeof open>> | undefined, stderr: typeof stdout;
    try {
      await this.save(job);
      stdout = await open(this.path(job, 'stdout'), 'wx', 0o600); stderr = await open(this.path(job, 'stderr'), 'wx', 0o600);
      if (signal.aborted) throw new Error('Execution cancelled before process start.');
      const process = job.process = kind === 'host' ? await hostProcess(input, signal) : await sshProcess(this.ssh, input as SshTarget & { command: string }, signal);
      if (signal.aborted || job.view.state !== 'running') { process.kill(); throw new DeviceError('OPERATION_CANCELLED', 'Execution cancelled during process start.'); }
      job.view.outputEncoding = process.encoding;
      await this.save(job);
      let stream: { streamId: string; chunkBytes: number; window: number } | undefined;
      if (input.stdin) {
        stream = this.streams.open({ kind: 'exec', capability: kind, owner, local,
          write: data => new Promise((resolve, reject) => process.stdin.write(data, error => error ? reject(error) : resolve())),
          end: () => new Promise((resolve, reject) => { process.stdin.end((error?: Error) => error ? reject(error) : resolve()); }),
          close() { process.stdin.end(); },
        }); job.streamId = stream.streamId;
      } else process.stdin.end();
      const timer = setTimeout(() => { job.view.state = 'timed_out'; job.view.error = 'Execution deadline exceeded.'; process.kill(); }, input.runTimeoutMs ?? 600_000); timer.unref();
      const collect = async (source: AsyncIterable<Buffer>, file: NonNullable<typeof stdout>, field: 'stdoutBytes' | 'stderrBytes') => {
        for await (const chunk of source) {
          if (job.view.stdoutBytes + job.view.stderrBytes + chunk.length > (input.maxOutputBytes ?? 64 * 1024 * 1024)) throw new Error('Job output limit exceeded.');
          let offset = 0;
          while (offset < chunk.length) { const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset); if (!bytesWritten) throw new Error('Log write made no progress.'); offset += bytesWritten; }
          job.view[field] += chunk.length;
        }
      };
      const logs = Promise.all([collect(process.stdout, stdout, 'stdoutBytes'), collect(process.stderr, stderr, 'stderrBytes')]);
      job.done = (async () => {
        try { const [result] = await Promise.all([process.result, logs]); Object.assign(job.view, result); if (job.view.state === 'running') job.view.state = result.exitCode === 0 ? 'succeeded' : 'failed'; }
        catch (error) { process.kill(); if (job.view.state === 'running') job.view.state = 'failed'; job.view.error = error instanceof Error ? error.message : String(error); await Promise.allSettled([process.result, logs]); }
        finally { clearTimeout(timer); await stdout!.close(); await stderr!.close(); job.process = undefined; job.view.finishedAt = new Date().toISOString(); await this.save(job); }
      })(); job.done.catch(() => {});
      return { ...job.view, ...(stream ?? {}) };
    } catch (error) {
      job.process?.kill(); await stdout?.close().catch(() => {}); await stderr?.close().catch(() => {});
      if (job.view.state === 'running') job.view.state = signal.aborted ? 'cancelled' : 'failed'; job.view.error = error instanceof Error ? error.message : String(error); job.view.finishedAt = new Date().toISOString(); await this.save(job); throw error;
    }
  }
  private async require(id: string, owner: string) { await this.ready; const job = this.jobs.get(id); if (!job) throw new DeviceError('INVALID_ARGUMENT', 'Unknown operation ID.'); if (job.owner !== owner) throw new DeviceError('FORBIDDEN', 'Job belongs to another client.'); return job; }
  async get(id: string, owner: string) { return { ...(await this.require(id, owner)).view }; }
  async logs(id: string, owner: string, stdoutOffset = 0, stderrOffset = 0) {
    const job = await this.require(id, owner);
    const read = async (suffix: 'stdout' | 'stderr', offset: number) => {
      const size = job.view[suffix === 'stdout' ? 'stdoutBytes' : 'stderrBytes'];
      if (offset > size) throw new DeviceError('INVALID_ARGUMENT', 'Log offset exceeds output size.');
      if (offset === size) return { data: '', offset };
      const file = await open(this.path(job, suffix), 'r'); try { const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset)); const { bytesRead } = await file.read(buffer, 0, buffer.length, offset); return { data: buffer.subarray(0, bytesRead).toString('base64'), offset: offset + bytesRead }; } finally { await file.close(); }
    };
    const [stdout, stderr] = await Promise.all([read('stdout', stdoutOffset), read('stderr', stderrOffset)]);
    return { operationId: id, encoding: 'base64' as const, stdout: stdout.data, stderr: stderr.data, stdoutOffset: stdout.offset, stderrOffset: stderr.offset };
  }
  async cancel(id: string, owner: string) {
    const job = await this.require(id, owner), cancelled = job.view.state === 'running';
    if (cancelled) { job.view.state = 'cancelled'; job.process?.kill(); await job.done; }
    return { operationId: id, cancelled };
  }
  closeMatching(predicate: (job: { local: boolean; owner: string; view: JobView }) => boolean) { for (const job of this.jobs.values()) if (job.view.state === 'running' && predicate(job)) { job.view.state = 'cancelled'; job.process?.kill(); } }
  async drained() { await this.ready; await Promise.allSettled([...this.jobs.values()].map(job => job.done)); }
}
