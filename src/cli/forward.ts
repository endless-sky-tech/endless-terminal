import net from 'node:net';
import { DeviceClient, CliError } from './client.js';
import { RemoteStream, type StreamHandle } from './streams.js';

export function targetAddress(value: string): { host: string; port: number } {
  const match = /^(?:\[([^\]]+)\]|([^:\s]+)):(\d+)$/.exec(value);
  if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535) throw new CliError('INVALID_ARGUMENT', 'Target must be host:port or [IPv6]:port.', 2);
  return { host: match[1] ?? match[2], port: Number(match[3]) };
}
export async function startForward(client: DeviceClient, input: { local: number; targetAddress: string; listenHost?: string; maxConnections?: number }) {
  const target = targetAddress(input.targetAddress);
  const sockets = new Set<net.Socket>(), streams = new Set<RemoteStream>();
  let closed = false, bytesRead = 0, bytesWritten = 0;
  const before = { ...client.traffic };
  let finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const stop = () => { if (closed) return; closed = true; for (const socket of sockets) socket.destroy(); for (const stream of streams) stream.destroy(); server.close(() => finished()); };
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    if (closed || sockets.size >= (input.maxConnections ?? 32)) { socket.destroy(); return; }
    sockets.add(socket); socket.pause(); socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    void client.call<StreamHandle>('network.tcp.open', target, 15_000).then(handle => {
      if (closed || socket.destroyed) { void client.call('stream.close', { streamId: handle.streamId }).catch(() => {}); return; }
      const stream = new RemoteStream(client, handle); streams.add(stream);
      stream.on('error', error => { socket.destroy(); if (error instanceof CliError && error.code === 'RELAY_BUDGET_EXCEEDED') { console.error(error.message); stop(); } }); socket.on('error', () => stream.destroy());
      socket.on('close', () => stream.destroy());
      stream.on('close', () => { bytesRead += stream.bytesRead; bytesWritten += stream.bytesWritten; streams.delete(stream); socket.destroy(); });
      socket.pipe(stream).pipe(socket);
    }).catch(error => { console.error(`Forward connection failed: ${error.message}`); socket.destroy(); if (error instanceof CliError && error.code === 'RELAY_BUDGET_EXCEEDED') stop(); });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(input.local, input.listenHost ?? '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); });
  return { address: server.address(), transport: client.transport, done,
    stats: () => ({ bytesRead: bytesRead + [...streams].reduce((n, s) => n + s.bytesRead, 0), bytesWritten: bytesWritten + [...streams].reduce((n, s) => n + s.bytesWritten, 0), connections: sockets.size,
      transport: client.transport, rpcBytesSent: client.traffic.sentBytes - before.sentBytes, rpcBytesReceived: client.traffic.receivedBytes - before.receivedBytes, relayUsage: client.connectionDiagnostics?.().relayUsage ?? null }),
    async close() { stop(); await done; } };
}
