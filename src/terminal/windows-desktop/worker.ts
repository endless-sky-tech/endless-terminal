import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DeviceError, deviceErrorCode } from '../../common/device/protocol.js';

const MAX_IMAGE = 4 * 1024 * 1024;
const MAX_HEADER = 512 * 1024;
const BOOTSTRAP = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
  '$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))',
  "$names = @('System.Drawing', 'System.Web.Extensions', 'WindowsBase', 'UIAutomationClient', 'UIAutomationTypes')",
  'Add-Type -AssemblyName $names',
  "$refs = @('System.dll', 'System.Core.dll') + @([AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $names -contains $_.GetName().Name } | ForEach-Object { $_.Location })",
  'Add-Type -TypeDefinition $source -ReferencedAssemblies $refs',
  '[TerminalDesktopWorker]::Run()',
].join('; ');

type Operation = 'windows' | 'capture' | 'inspect' | 'confirm' | 'input';
export interface DesktopWorker {
  invoke(method: Operation, args: object, signal: AbortSignal): Promise<{ value: unknown; image?: Buffer }>;
  close(): void;
}

class WorkerProcess {
  private readonly chunks;
  private pending: Buffer = Buffer.alloc(0);
  readonly started: Promise<void>;

  constructor(private readonly child: ChildProcessWithoutNullStreams, source: string) {
    child.on('error', () => child.stdout.destroy());
    child.stdin.on('error', () => {});
    child.stderr.resume();
    this.chunks = child.stdout.iterator();
    this.started = this.write(source + '\n').then(async () => {
      if (!(await this.header()).ok) throw new Error('Windows desktop startup failed.');
    });
  }

  private write(data: string): Promise<void> {
    return new Promise((resolve, reject) => this.child.stdin.write(data, error => error ? reject(error) : resolve()));
  }

  private async next(): Promise<Buffer> {
    const chunk = await this.chunks.next();
    if (chunk.done) throw new Error('Windows desktop process exited.');
    return chunk.value;
  }

  private async header(): Promise<{ ok?: boolean; value?: unknown; size?: number; code?: string; message?: string }> {
    const chunks: Buffer[] = [];
    let length = 0;
    while (true) {
      const end = this.pending.indexOf(10);
      const part = end < 0 ? this.pending : this.pending.subarray(0, end);
      length += part.length;
      if (length > MAX_HEADER) throw new Error('Windows desktop response is too large.');
      chunks.push(part);
      if (end >= 0) {
        this.pending = this.pending.subarray(end + 1);
        return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
      }
      this.pending = await this.next();
    }
  }

  async invoke(method: Operation, args: object) {
    await this.started;
    await this.write(JSON.stringify({ method, args }) + '\n');
    const header = await this.header();
    if (header.ok !== true) throw new DeviceError(deviceErrorCode(header.code), header.message ?? 'Windows desktop operation failed.');
    const size = header.size ?? 0;
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_IMAGE) throw new Error('Invalid Windows image size.');
    if (!size) return { value: header.value };
    const image = Buffer.allocUnsafe(size);
    let used = 0;
    while (used < size) {
      if (!this.pending.length) this.pending = await this.next();
      const count = Math.min(size - used, this.pending.length);
      this.pending.copy(image, used, 0, count);
      this.pending = this.pending.subarray(count);
      used += count;
    }
    return { value: header.value, image };
  }

  close() {
    this.child.kill();
    this.child.stdin.destroy();
    this.child.stdout.destroy();
  }
}

/** Windows 桌面操作复用同一个交互会话进程，截图经管道传输原始图片字节。 */
export class ResidentDesktopWorker implements DesktopWorker {
  private process?: WorkerProcess;
  private source?: string;
  private active?: AbortController;

  async invoke(method: Operation, args: object, signal: AbortSignal) {
    if (this.active) throw new DeviceError('RESOURCE_BUSY', 'Windows desktop is busy.');
    const cancel = new AbortController();
    this.active = cancel;
    const timeout = AbortSignal.timeout(12_000);
    const lifetime = AbortSignal.any([signal, cancel.signal, timeout]);
    const abort = () => this.stopProcess();
    lifetime.addEventListener('abort', abort, { once: true });
    try {
      lifetime.throwIfAborted();
      if (!this.source) {
        const [worker, capture] = await Promise.all(['worker.cs', 'capture.cs'].map(file => readFile(new URL(file, import.meta.url), 'utf8')));
        this.source = Buffer.from(`${worker}\n${capture}`).toString('base64');
      }
      lifetime.throwIfAborted();
      const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      this.process ??= new WorkerProcess(spawn(powershell, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-MTA', '-Command', BOOTSTRAP,
      ], { windowsHide: true, stdio: 'pipe' }), this.source);
      const result = await this.process.invoke(method, args);
      lifetime.throwIfAborted();
      return result;
    } catch (error) {
      if (timeout.aborted) throw new DeviceError('REQUEST_TIMEOUT', 'Windows desktop did not respond in time.');
      if (lifetime.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Windows desktop operation was cancelled.');
      if (error instanceof DeviceError) throw error;
      this.stopProcess();
      throw new DeviceError('UNAVAILABLE', 'The Windows desktop process is unavailable.');
    } finally {
      lifetime.removeEventListener('abort', abort);
      this.active = undefined;
    }
  }

  close() {
    this.active?.abort();
    this.stopProcess();
  }

  private stopProcess() {
    this.process?.close();
    this.process = undefined;
  }
}
