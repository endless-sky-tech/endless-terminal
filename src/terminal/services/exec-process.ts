import { spawn, execFile } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import iconv from 'iconv-lite';
import type { ClientChannel } from 'ssh2';
import { DeviceError } from '../../common/device/protocol.js';
import type { SshService, SshTarget } from './ssh-service.js';

export interface ExecProcess {
  stdin: Writable; stdout: Readable; stderr: Readable; encoding: string;
  result: Promise<{ exitCode: number | null; signal: string | null }>;
  kill(): void;
}
export interface HostExecution { command?: string; shell?: 'cmd' | 'powershell' | 'sh' | 'none'; program?: string; args?: string[]; cwd?: string; env?: Record<string, string> }
export async function collectProcess(process: ExecProcess, signal: AbortSignal, limit: number) {
  const abort = () => process.kill(); signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  let bytes = 0;
  const collect = async (source: Readable) => { const chunks: Buffer[] = []; for await (const data of source) { bytes += data.length; if (bytes > limit) throw new DeviceError('PAYLOAD_TOO_LARGE', 'Execution output exceeds limit.'); chunks.push(Buffer.from(data)); } return iconv.decode(Buffer.concat(chunks), process.encoding); };
  process.stdin.end();
  const output = Promise.all([collect(process.stdout), collect(process.stderr)]);
  try { const [result, [stdout, stderr]] = await Promise.all([process.result, output]); if (signal.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Execution cancelled.'); return { ...result, stdout, stderr }; }
  catch (error) { process.kill(); await Promise.allSettled([process.result, output]); if (signal.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Execution cancelled.'); throw error; }
  finally { signal.removeEventListener('abort', abort); }
}
let codePage: Promise<string> | undefined;
function windowsCodePage(): Promise<string> {
  return codePage ??= new Promise(resolve => execFile(process.env.COMSPEC ?? 'cmd.exe', ['/d', '/c', 'chcp'], { windowsHide: true }, (error, output) => {
    const page = !error && /\b(\d{3,5})\b/.exec(output)?.[1]; resolve(page === '65001' ? 'utf8' : page ? `cp${page}` : 'cp936');
  }));
}
export async function hostProcess(input: HostExecution, signal?: AbortSignal): Promise<ExecProcess> {
  if (signal?.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Host execution cancelled before start.');
  if ([input.command, input.program, input.cwd, ...(input.args ?? []), ...Object.values(input.env ?? {})].some(value => value?.includes('\0'))) throw new DeviceError('INVALID_ARGUMENT', 'Host input contains NUL.');
  const shell = input.shell ?? (process.platform === 'win32' ? 'cmd' : 'sh');
  if (shell === 'none' ? !input.program || input.command !== undefined : !input.command || input.program !== undefined || input.args !== undefined) throw new DeviceError('INVALID_ARGUMENT', 'Use command with a shell, or program and args with shell=none.');
  if (process.platform !== 'win32' && ['cmd', 'powershell'].includes(shell)) throw new DeviceError('INVALID_ARGUMENT', 'This shell requires a Windows Terminal.');
  const executable = shell === 'none' ? input.program! : shell === 'cmd' ? process.env.COMSPEC ?? 'cmd.exe' : shell === 'powershell' ? 'powershell.exe' : '/bin/sh';
  const args = shell === 'none' ? input.args ?? [] : shell === 'cmd' ? ['/d', '/s', '/c', input.command!] : shell === 'powershell' ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', input.command!] : ['-c', input.command!];
  const encoding = process.platform === 'win32' ? await windowsCodePage() : 'utf8';
  if (signal?.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Host execution cancelled before start.');
  const child = spawn(executable, shell === 'cmd' ? ['/d', '/s', '/c', `"${input.command!}"`] : args, { cwd: input.cwd, env: { ...process.env, ...input.env }, detached: process.platform !== 'win32', windowsHide: true, windowsVerbatimArguments: shell === 'cmd', stdio: 'pipe' });
  const kill = () => {
    if (!child.pid) return;
    if (process.platform === 'win32') { const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); killer.on('error', () => child.kill()); }
    else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 进程组已经退出。 */ } }
  };
  const result = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject); child.once('exit', () => { if (process.platform !== 'win32') kill(); });
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
  });
  result.catch(() => {}); child.stdin.on('error', () => {});
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, result, kill, encoding };
}
export async function sshProcess(service: SshService, input: SshTarget & { command: string }, signal: AbortSignal): Promise<ExecProcess> {
  const { client } = await service.connect(input, signal);
  try {
    // 退出证据必须在 exec 回调内同步注册监听：ssh2 会在同一轮同步派发 exit 与 close，
    // 等 await 之后再挂监听会漏事件，把 exitCode 变成不确定的 null。
    const established = await new Promise<{ channel: ClientChannel; result: Promise<{ exitCode: number | null; signal: string | null }> }>((resolve, reject) => {
      const abort = () => { client.destroy(); reject(new DeviceError('OPERATION_CANCELLED', 'SSH execution cancelled.')); };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      client.exec(input.command, (error, channel) => {
        signal.removeEventListener('abort', abort);
        if (error) { reject(error); return; }
        let exitCode: number | null = null, exitSignal: string | null = null, ended = false;
        // ssh2 只在首个 exit-status 到达时发 exit；close 事件会重复携带同一份退出证据。
        const record = (code: number | null | undefined, name?: string | null) => {
          exitCode = typeof code === 'number' ? code : exitCode;
          if (typeof name === 'string') exitSignal = name;
        };
        const result = new Promise<{ exitCode: number | null; signal: string | null }>((settle, fail) => {
          channel.on('exit', (code: number | null, name?: string) => record(code, name));
          channel.stderr.on('error', () => {});
          channel.once('error', fail);
          channel.once('close', (code: number | null, name?: string) => { record(code, name); ended = true; settle({ exitCode, signal: exitSignal }); client.end(); });
          client.once('close', () => { if (!ended) fail(new Error('SSH connection closed before execution result.')); });
        });
        resolve({ channel, result });
      });
    });
    const { channel, result } = established;
    result.catch(() => {});
    return { stdin: channel, stdout: channel, stderr: channel.stderr, encoding: 'utf8', result, kill() { try { channel.signal('TERM'); } catch { /* 服务端可能不支持信号。 */ } channel.close(); client.end(); const timer = setTimeout(() => client.destroy(), 500); timer.unref(); } };
  } catch (error) { client.end(); throw error; }
}
