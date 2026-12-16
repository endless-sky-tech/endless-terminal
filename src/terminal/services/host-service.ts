import { hostProcess, collectProcess } from './exec-process.js';
import type { IPty } from 'node-pty';
import { DeviceError, type DeviceDataFrame } from '../../common/device/protocol.js';
import type { SessionBroker } from './session-broker.js';

interface HostInput { command: string; cwd?: string; env?: Record<string, string> }
interface HostShell { streamId: string; owner: string; local: boolean; pty: IPty; sequence: number; timer?: NodeJS.Timeout }

/** 宿主机执行与 PTY；权限与请求期限由统一 gateway 管理。 */
export class HostService {
  private readonly shells = new Map<string, HostShell>();
  constructor(private readonly broker: SessionBroker) {}

  async exec(input: HostInput, signal: AbortSignal): Promise<{ stdout: string; stderr: string; exitCode: number | null; signal: string | null }> {
    return collectProcess(await hostProcess(input, signal), signal, 2 * 1024 * 1024);
  }

  async openShell(input: { cwd?: string; rows?: number; cols?: number }, owner: string, local: boolean, signal: AbortSignal): Promise<{ streamId: string; rows: number; cols: number }> {
    const { spawn: spawnPty } = await import('node-pty');
    if (signal.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Host operation cancelled.');
    const rows = input.rows ?? 24, cols = input.cols ?? 80;
    const executable = process.platform === 'win32' ? process.env.COMSPEC ?? 'cmd.exe' : '/bin/sh';
    const { streamId } = this.broker.openShellStream(owner, 'host', 'Local Shell');
    let pty: IPty;
    try {
      pty = spawnPty(executable, process.platform === 'win32' ? [] : ['-i'], { name: 'xterm-256color', cols, rows, cwd: input.cwd ?? process.cwd(), env: process.env as Record<string, string>, encoding: null });
    } catch (error) {
      this.broker.closeStream(streamId, owner);
      throw new DeviceError('UNAVAILABLE', error instanceof Error ? error.message : 'Cannot start host shell.');
    }
    const record: HostShell = { streamId, owner, local, pty, sequence: 0 };
    this.shells.set(streamId, record);
    this.broker.setStreamDetach(streamId, () => {
      this.shells.delete(streamId);
      clearTimeout(record.timer);
      if (process.platform !== 'win32') { try { process.kill(-pty.pid, 'SIGKILL'); } catch { /* 进程组已退出。 */ } }
      try { pty.kill(); } catch { /* PTY 已关闭。 */ }
    });
    pty.onData(data => this.broker.deliverShellFrame(streamId, Buffer.from(data)));
    pty.onExit(() => { if (this.shells.has(streamId)) this.broker.terminateShellStream(streamId); });
    return { streamId, rows, cols };
  }

  private require(streamId: string, owner: string): HostShell {
    const shell = this.shells.get(streamId);
    if (!shell) throw new DeviceError('STREAM_NOT_FOUND', 'Host shell not found.');
    if (shell.owner !== owner) throw new DeviceError('FORBIDDEN', 'Host shell belongs to another client.');
    return shell;
  }
  attachShell(streamId: string, owner: string) {
    this.require(streamId, owner);
    if (this.broker.stream(streamId)?.sink) throw new DeviceError('RESOURCE_BUSY', 'Host shell is already attached.');
    this.markAttached(streamId);
    return { streamId, status: 'attached' as const };
  }
  resizeShell(streamId: string, owner: string, rows: number, cols: number) {
    this.require(streamId, owner).pty.resize(cols, rows);
    return { streamId, rows, cols };
  }
  closeShell(streamId: string, owner: string) {
    this.require(streamId, owner);
    this.broker.closeStream(streamId, owner);
    return { streamId, status: 'closed' as const };
  }
  async writeFrame(frame: DeviceDataFrame, owner: string): Promise<number> {
    const shell = this.require(frame.streamId, owner);
    if (frame.direction !== 'tx' || frame.sequence !== shell.sequence + 1) throw new DeviceError('INVALID_FRAME', 'Invalid host shell input sequence or direction.');
    shell.pty.write(Buffer.from(frame.payload));
    shell.sequence = frame.sequence;
    return frame.payload.length;
  }
  markAttached(streamId: string) { const shell = this.shells.get(streamId); if (shell) { clearTimeout(shell.timer); shell.timer = undefined; } }
  markDetached(streamId: string) {
    const shell = this.shells.get(streamId);
    if (shell) { clearTimeout(shell.timer); shell.timer = setTimeout(() => this.closeShell(streamId, shell.owner), 60_000); shell.timer.unref(); }
  }
  closeForOwner(owner: string) { for (const shell of [...this.shells.values()]) if (shell.owner === owner) this.closeShell(shell.streamId, owner); }
  closeRemote() { for (const shell of [...this.shells.values()]) if (!shell.local) this.closeShell(shell.streamId, shell.owner); }
  close() { for (const shell of [...this.shells.values()]) this.broker.terminateShellStream(shell.streamId); }
}
