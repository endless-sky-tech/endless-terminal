import { Socket } from 'node:net';
import { DeviceError, type DeviceDataFrame } from '../../common/device/protocol.js';
import { SessionBroker } from './session-broker.js';
import { TelnetCodec } from './telnet-codec.js';

interface TelnetTarget { host: string; port?: number; rows?: number; cols?: number }
interface ShellRecord {
  streamId: string; owner: string; isLocal: boolean; socket: Socket; codec: TelnetCodec;
  sequence: number; detachedTimer?: NodeJS.Timeout;
}
const cancelled = () => new DeviceError('OPERATION_CANCELLED', 'Telnet operation cancelled', 499);

/** TCP 连接始终由 Terminal 建立，CLI 和界面仅使用 gateway 与二进制 stream。 */
export class TelnetService {
  private readonly shells = new Map<string, ShellRecord>();
  constructor(private readonly broker: SessionBroker) {}

  private async connect(input: TelnetTarget, signal: AbortSignal): Promise<Socket> {
    const socket = new Socket();
    socket.setNoDelay(true); socket.setKeepAlive(true, 15000); socket.pause();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: DeviceError) => {
        if (settled) return; settled = true;
        clearTimeout(timer); signal.removeEventListener('abort', abort);
        if (error) { socket.destroy(); reject(error); } else resolve(socket);
      };
      const abort = () => finish(cancelled());
      const timer = setTimeout(() => finish(new DeviceError('UNAVAILABLE', 'Telnet connection timed out', 503)), 10000);
      socket.on('error', () => finish(new DeviceError('UNAVAILABLE', 'Telnet connection failed', 503)));
      socket.once('close', () => finish(new DeviceError('SESSION_DISCONNECTED', 'Telnet connection closed', 409)));
      if (signal.aborted) { abort(); return; }
      signal.addEventListener('abort', abort, { once: true });
      socket.connect(input.port ?? 23, input.host, () => finish());
    });
  }

  async openShell(input: TelnetTarget, actor: string, isLocal: boolean, signal: AbortSignal) {
    const socket = await this.connect(input, signal);
    if (signal.aborted) { socket.destroy(); throw cancelled(); }
    let stream;
    try { stream = this.broker.openShellStream(actor, 'telnet', `${input.host}:${input.port ?? 23}`); }
    catch (error) { socket.destroy(); throw error; }
    const rows = input.rows ?? 24, cols = input.cols ?? 80;
    const record: ShellRecord = { streamId: stream.streamId, owner: actor, isLocal, socket, sequence: 0,
      codec: new TelnetCodec(rows, cols, data => {
        if (socket.writableLength + data.length > 1024 * 1024) this.closeIfPresent(stream.streamId);
        else socket.write(data);
      }) };
    this.shells.set(record.streamId, record);
    this.broker.setStreamDetach(record.streamId, () => this.destroy(record));
    socket.on('data', data => {
      try { const output = record.codec.receive(data); if (output.length) this.broker.deliverShellFrame(record.streamId, output); }
      catch { this.closeIfPresent(record.streamId); }
    });
    socket.on('close', () => this.closeIfPresent(record.streamId));
    socket.on('error', () => this.closeIfPresent(record.streamId));
    socket.resume();
    return { streamId: record.streamId, host: input.host, port: input.port ?? 23, rows, cols };
  }

  attachShell(streamId: string, actor: string) {
    this.require(streamId, actor);
    if (this.broker.stream(streamId)?.sink) throw new DeviceError('RESOURCE_BUSY', 'Telnet session is already attached', 409);
    this.markAttached(streamId); return { streamId, status: 'attached' as const };
  }
  resizeShell(streamId: string, actor: string, rows: number, cols: number) {
    this.require(streamId, actor).codec.resize(rows, cols); return { streamId, rows, cols };
  }
  closeShell(streamId: string, actor: string) {
    this.require(streamId, actor); this.broker.closeStream(streamId, actor); return { streamId, status: 'closed' as const };
  }
  async writeFrame(frame: DeviceDataFrame, actor: string): Promise<number> {
    const record = this.require(frame.streamId, actor);
    if (frame.direction !== 'tx' || frame.sequence !== record.sequence + 1) throw new DeviceError('INVALID_FRAME', 'Invalid Telnet input direction or sequence', 409);
    let bytes: Buffer;
    try { bytes = record.codec.encode(frame.payload, 1024 * 1024 - record.socket.writableLength); }
    catch { throw new DeviceError('RESOURCE_BUSY', 'Telnet input queue is full', 409); }
    record.sequence = frame.sequence;
    return new Promise((resolve, reject) => record.socket.write(bytes, error => {
      if (error) reject(new DeviceError('SESSION_DISCONNECTED', 'Telnet write failed', 409));
      else {
        if (!record.codec.remoteEcho) this.broker.deliverShellFrame(record.streamId, Buffer.from(frame.payload));
        resolve(frame.payload.length);
      }
    }));
  }
  markAttached(streamId: string): void { const record = this.shells.get(streamId); if (record) { clearTimeout(record.detachedTimer); record.detachedTimer = undefined; } }
  markDetached(streamId: string): void {
    const record = this.shells.get(streamId); if (!record) return;
    clearTimeout(record.detachedTimer); record.detachedTimer = setTimeout(() => { if (this.shells.has(streamId)) this.closeShell(streamId, record.owner); }, 60000); record.detachedTimer.unref();
  }
  closeForOwner(actor: string): void { for (const record of [...this.shells.values()]) if (record.owner === actor) this.closeShell(record.streamId, actor); }
  closeRemote(): void { for (const record of [...this.shells.values()]) if (!record.isLocal) this.closeIfPresent(record.streamId); }
  close(): void { for (const record of [...this.shells.values()]) this.closeIfPresent(record.streamId); }
  private require(streamId: string, actor: string): ShellRecord {
    const record = this.shells.get(streamId);
    if (!record) throw new DeviceError('STREAM_NOT_FOUND', 'Telnet session is closed', 404);
    if (record.owner !== actor) throw new DeviceError('FORBIDDEN', 'Only the session owner can access Telnet', 403);
    return record;
  }
  private closeIfPresent(streamId: string): void { const record = this.shells.get(streamId); if (record) this.broker.terminateShellStream(streamId); }
  private destroy(record: ShellRecord): void { this.shells.delete(record.streamId); clearTimeout(record.detachedTimer); record.socket.destroy(); }
}
