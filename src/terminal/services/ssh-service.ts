import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import ssh2, { type Client as SshClient, type ClientChannel, type ConnectConfig } from 'ssh2';
import { DeviceError, type DeviceDataFrame } from '../../common/device/protocol.js';
import { sshProcess, collectProcess } from './exec-process.js';
import { SessionBroker } from './session-broker.js';

const MAX_PRIVATE_KEY_BYTES = 256 * 1024;
const DETACHED_SHELL_TTL_MS = 60_000;

export interface SshTarget {
  host: string;
  port?: number;
  username: string;
  hostKeySha256: string;
  auth: {
    password?: string;
    privateKey?: string;
    privateKeyPath?: string;
    passphrase?: string;
    agent?: boolean;
  };
}

interface ShellRecord {
  streamId: string;
  owner: string;
  isLocal: boolean;
  client: SshClient;
  channel: ClientChannel;
  lastInputSequence: number;
  detachedTimer?: NodeJS.Timeout;
}

function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

function cancelled(): DeviceError {
  return new DeviceError('OPERATION_CANCELLED', 'SSH 操作已取消。', 499);
}

function connectionError(error: unknown): DeviceError {
  if (error instanceof DeviceError) return error;
  return new DeviceError('UNAVAILABLE', `SSH 连接失败：${error instanceof Error ? error.message : String(error)}`, 503);
}

export class SshService {
  private readonly shells = new Map<string, ShellRecord>();

  constructor(private readonly broker: SessionBroker) {}

  async scanHostKey(host: string, port = 22, signal?: AbortSignal): Promise<{ host: string; port: number; hostKeySha256: string }> {
    const client = new ssh2.Client();
    return new Promise((resolve, reject) => {
      let found: string | undefined;
      let settled = false;
      const finish = (error?: DeviceError) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        client.end();
        if (error) reject(error);
        else if (found) resolve({ host, port, hostKeySha256: found });
        else reject(new DeviceError('UNAVAILABLE', '未能读取 SSH 主机密钥。', 503));
      };
      const onAbort = () => finish(cancelled());
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      client.on('error', error => finish(found ? undefined : connectionError(error)));
      client.on('close', () => finish());
      client.connect({
        host,
        port,
        username: 'hostkey-scan',
        readyTimeout: 10_000,
        hostVerifier: (key: Buffer) => {
          found = fingerprint(key);
          return false;
        },
      });
    });
  }

  async exec(input: SshTarget & { command: string }, signal: AbortSignal): Promise<{
    host: string; port: number; username: string; hostKeySha256: string;
    stdout: string; stderr: string; exitCode: number | null; signal: string | null;
  }> {
    const result = await collectProcess(await sshProcess(this, input, signal), signal, 4 * 1024 * 1024);
    return { host: input.host, port: input.port ?? 22, username: input.username, hostKeySha256: input.hostKeySha256, ...result };
  }

  async openShell(input: SshTarget & { rows?: number; cols?: number }, actor: string, isLocal: boolean, signal: AbortSignal): Promise<{
    streamId: string; host: string; port: number; username: string; hostKeySha256: string; rows: number; cols: number;
  }> {
    const { client, hostKeySha256 } = await this.connect(input, signal);
    const rows = input.rows ?? 24;
    const cols = input.cols ?? 80;
    let channel: ClientChannel;
    try {
      channel = await new Promise<ClientChannel>((resolve, reject) => {
        const onAbort = () => { client.end(); reject(cancelled()); };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        client.shell({ rows, cols, term: 'xterm-256color' }, (error, stream) => {
          signal.removeEventListener('abort', onAbort);
          if (error) reject(connectionError(error));
          else resolve(stream);
        });
      });
    } catch (error) {
      client.end();
      throw error;
    }
    const stream = this.broker.openShellStream(actor, 'ssh', `${input.username}@${input.host}:${input.port ?? 22}`);
    const record: ShellRecord = { streamId: stream.streamId, owner: actor, isLocal, client, channel, lastInputSequence: 0 };
    this.shells.set(record.streamId, record);
    this.broker.setStreamDetach(record.streamId, () => this.destroyShell(record.streamId));
    channel.on('data', (data: Buffer) => this.broker.deliverShellFrame(record.streamId, Buffer.from(data)));
    channel.stderr.on('data', data => this.broker.deliverShellFrame(record.streamId, Buffer.from(data)));
    channel.on('close', () => this.closeShellIfPresent(record.streamId));
    channel.on('error', () => this.closeShellIfPresent(record.streamId));
    client.on('close', () => this.closeShellIfPresent(record.streamId));
    return { streamId: record.streamId, host: input.host, port: input.port ?? 22, username: input.username, hostKeySha256, rows, cols };
  }

  attachShell(streamId: string, actor: string): { streamId: string; status: 'attached' } {
    const shell = this.requireShell(streamId, actor);
    if (this.broker.stream(streamId)?.sink) throw new DeviceError('RESOURCE_BUSY', 'SSH shell 已连接到其他 WebSocket。', 409);
    if (shell.detachedTimer) clearTimeout(shell.detachedTimer);
    shell.detachedTimer = undefined;
    return { streamId, status: 'attached' };
  }

  resizeShell(streamId: string, actor: string, rows: number, cols: number): { streamId: string; rows: number; cols: number } {
    const shell = this.requireShell(streamId, actor);
    shell.channel.setWindow(rows, cols, 0, 0);
    return { streamId, rows, cols };
  }

  closeShell(streamId: string, actor: string): { streamId: string; status: 'closed' } {
    this.requireShell(streamId, actor);
    this.broker.closeStream(streamId, actor);
    return { streamId, status: 'closed' };
  }

  async writeFrame(frame: DeviceDataFrame, actor: string): Promise<number> {
    const shell = this.requireShell(frame.streamId, actor);
    if (frame.direction !== 'tx') throw new DeviceError('INVALID_FRAME', 'SSH 输入帧方向必须为 tx。');
    if (frame.sequence !== shell.lastInputSequence + 1) throw new DeviceError('INVALID_FRAME', 'SSH 输入帧序号不连续。', 409);
    shell.lastInputSequence = frame.sequence;
    return new Promise((resolve, reject) => {
      shell.channel.write(Buffer.from(frame.payload), error => {
        if (error) reject(new DeviceError('SESSION_DISCONNECTED', 'SSH shell 写入失败。', 409));
        else resolve(frame.payload.length);
      });
    });
  }

  markAttached(streamId: string): void {
    const shell = this.shells.get(streamId);
    if (shell?.detachedTimer) clearTimeout(shell.detachedTimer);
    if (shell) shell.detachedTimer = undefined;
  }

  markDetached(streamId: string): void {
    const shell = this.shells.get(streamId);
    if (!shell) return;
    if (shell.detachedTimer) clearTimeout(shell.detachedTimer);
    shell.detachedTimer = setTimeout(() => { if (this.shells.has(streamId)) this.closeShell(streamId, shell.owner); }, DETACHED_SHELL_TTL_MS);
    shell.detachedTimer.unref?.();
  }

  closeForOwner(actor: string): void {
    for (const shell of Array.from(this.shells.values())) if (shell.owner === actor) this.closeShell(shell.streamId, actor);
  }

  closeRemote(): void {
    for (const shell of Array.from(this.shells.values())) {
      if (!shell.isLocal) this.closeShellIfPresent(shell.streamId);
    }
  }

  close(): void {
    for (const shell of Array.from(this.shells.values())) this.closeShellIfPresent(shell.streamId);
  }

  private closeShellIfPresent(streamId: string): void {
    const shell = this.shells.get(streamId);
    if (shell) this.broker.terminateShellStream(streamId);
  }

  private requireShell(streamId: string, actor: string): ShellRecord {
    const shell = this.shells.get(streamId);
    if (!shell) throw new DeviceError('STREAM_NOT_FOUND', `SSH shell ${streamId} 不存在或已关闭。`, 404);
    if (shell.owner !== actor) throw new DeviceError('FORBIDDEN', '只有 SSH shell owner 可以操作。', 403);
    return shell;
  }

  private destroyShell(streamId: string): void {
    const shell = this.shells.get(streamId);
    if (!shell) return;
    this.shells.delete(streamId);
    if (shell.detachedTimer) clearTimeout(shell.detachedTimer);
    shell.channel.close();
    shell.client.end();
  }

  async connect(input: SshTarget, signal: AbortSignal): Promise<{ client: SshClient; hostKeySha256: string }> {
    const client = new ssh2.Client();
    let actualFingerprint = '';
    let mismatch: DeviceError | undefined;
    const config: ConnectConfig = {
      host: input.host,
      port: input.port ?? 22,
      username: input.username,
      readyTimeout: 20_000,
      keepaliveInterval: 15_000,
      hostVerifier: (key: Buffer) => {
        actualFingerprint = fingerprint(key);
        if (actualFingerprint === input.hostKeySha256) return true;
        mismatch = new DeviceError('FORBIDDEN', 'SSH 主机密钥与指定指纹不一致。', 403, {
          expected: input.hostKeySha256,
          actual: actualFingerprint,
        });
        return false;
      },
    };
    if (input.auth.password) config.password = input.auth.password;
    if (input.auth.privateKey) config.privateKey = input.auth.privateKey;
    if (input.auth.privateKeyPath) {
      let key: Buffer;
      try { key = await readFile(input.auth.privateKeyPath); }
      catch { throw new DeviceError('INVALID_ARGUMENT', '无法读取 Terminal 宿主机上的 SSH 私钥文件。'); }
      if (key.length > MAX_PRIVATE_KEY_BYTES) throw new DeviceError('PAYLOAD_TOO_LARGE', 'SSH 私钥文件过大。', 413);
      config.privateKey = key;
    }
    if (input.auth.passphrase) config.passphrase = input.auth.passphrase;
    if (input.auth.agent) {
      const socket = process.env.SSH_AUTH_SOCK;
      if (!socket) throw new DeviceError('UNAVAILABLE', 'Terminal 宿主机没有可用的 SSH agent。', 503);
      config.agent = socket;
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error: DeviceError) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        client.end();
        reject(error);
      };
      const onAbort = () => fail(cancelled());
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      client.on('error', error => fail(mismatch ?? connectionError(error)));
      client.on('close', () => fail(mismatch ?? new DeviceError('SESSION_DISCONNECTED', 'SSH 连接已断开。', 409)));
      client.once('ready', () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ client, hostKeySha256: actualFingerprint });
      });
      client.connect(config);
    });
  }
}
