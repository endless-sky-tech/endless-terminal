import net from 'node:net';
import { DeviceError } from '../../common/device/protocol.js';
import { ReliableStreams, chunkReader } from './reliable-streams.js';

export class NetworkService {
  constructor(private readonly streams: ReliableStreams) {}
  async open(input: { host: string; port: number; connectTimeoutMs?: number }, owner: string, local: boolean, signal: AbortSignal) {
    const socket = new net.Socket({ allowHalfOpen: true });
    const abort = () => socket.destroy(new DeviceError('OPERATION_CANCELLED', 'TCP connect cancelled.'));
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => socket.destroy(new DeviceError('REQUEST_TIMEOUT', 'TCP connect timeout.')), input.connectTimeoutMs ?? 10_000);
        const finish = (error?: Error) => { clearTimeout(timer); signal.removeEventListener('abort', abort); socket.removeListener('error', failed); error ? reject(error) : resolve(); };
        const failed = (error: Error) => finish(new DeviceError('UNAVAILABLE', `TCP connection failed: ${error.message}`));
        socket.once('error', failed); socket.once('connect', () => finish());
        signal.addEventListener('abort', abort, { once: true });
        socket.connect(input.port, input.host);
        if (signal.aborted) abort();
      });
      if (signal.aborted) throw new DeviceError('OPERATION_CANCELLED', 'TCP connect cancelled.');
      socket.setNoDelay(true);
      const opened = this.streams.open({ kind: 'tcp', capability: 'network', owner, local, read: chunkReader(socket),
        write: data => new Promise((resolve, reject) => socket.write(data, error => error ? reject(error) : resolve())),
        end: () => new Promise((resolve, reject) => { if (socket.destroyed) { reject(new DeviceError('SESSION_DISCONNECTED', 'TCP socket is closed.')); return; } socket.end(resolve); }),
        close: () => socket.destroy() });
      socket.on('error', error => this.streams.close(opened.streamId, { code: 'SESSION_DISCONNECTED', message: error.message }));
      return opened;
    } catch (error) { socket.destroy(); throw error; }
  }
}
