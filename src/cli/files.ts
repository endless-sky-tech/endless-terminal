import { open, rename, link, unlink, readFile, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { DeviceClient, CliError } from './client.js';
import { RemoteStream, type StreamHandle } from './streams.js';

interface OpenedFile extends StreamHandle { transferId: string; path: string; offset: number; size: number; sha256: string; prefixSha256: string }
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
async function hash(path: string, limit?: number): Promise<string> {
  const file = await open(path, 'r');
  try {
    const digest = createHash('sha256'), size = limit ?? (await file.stat()).size, buffer = Buffer.allocUnsafe(64 * 1024);
    for (let offset = 0; offset < size;) { const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset); if (!bytesRead) throw new Error('Local file changed during hashing.'); digest.update(buffer.subarray(0, bytesRead)); offset += bytesRead; }
    return digest.digest('hex');
  } finally { await file.close(); }
}
export async function transferFile(client: DeviceClient, kind: 'host' | 'ssh', mode: 'put' | 'get', input: Record<string, unknown>, progress?: (value: Record<string, unknown>) => void) {
  const { source, destination, resume, overwrite, maxRelayBytes, ...target } = input;
  if (typeof source !== 'string' || typeof destination !== 'string') throw new CliError('INVALID_ARGUMENT', 'File transfer requires --source and --destination.', 2);
  client.setRelayBudget(maxRelayBytes as number | undefined);
  const before = { ...client.traffic }, started = performance.now();
  const local = mode === 'put' ? source : destination, remote = mode === 'put' ? destination : source;
  let stream: RemoteStream | undefined;
  let opened: OpenedFile | undefined;
  let payloadBytes = 0;
  const timer = progress ? setInterval(() => progress({ transport: client.transport, transferredBytes: payloadBytes, totalBytes: opened?.size, resumedBytes: opened?.offset,
    rpcBytesSent: client.traffic.sentBytes - before.sentBytes, rpcBytesReceived: client.traffic.receivedBytes - before.receivedBytes }), 1000) : undefined;
  timer?.unref();
  try {
    if (mode === 'put') {
      const file = await open(local, 'r');
      try {
        const stat = await file.stat(); if (!stat.isFile()) throw new CliError('INVALID_ARGUMENT', 'Source must be a regular file.', 2);
        const sha256 = await hash(local);
        opened = await client.call<OpenedFile>(`${kind}.file.open`, { ...target, path: remote, mode, resume, overwrite, size: stat.size, sha256 }, 120000);
        if (await hash(local, opened.offset) !== opened.prefixSha256) throw new CliError('IDEMPOTENCY_CONFLICT', 'Remote partial file does not match the source prefix.', 1);
        stream = new RemoteStream(client, opened, 30_000, false);
        stream.on('error', () => {});
        const buffer = Buffer.allocUnsafe(opened.chunkBytes);
        for (let offset = opened.offset; offset < stat.size;) {
          const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
          if (!bytesRead) throw new Error('Source file was truncated.');
          if (!stream.write(Buffer.from(buffer.subarray(0, bytesRead)))) await once(stream, 'drain');
          offset += bytesRead; payloadBytes += bytesRead;
        }
        stream.end(); await finished(stream, { readable: false });
        await client.call(`${kind}.file.finish`, { transferId: opened.transferId }, 120000);
      } finally { await file.close(); }
    } else {
      if (!overwrite && await exists(local)) throw new CliError('INVALID_ARGUMENT', 'Destination exists; use --overwrite explicitly.', 2);
      const temporary = `${local}.endlesst.part`, metadata = `${temporary}.json`;
      let offset = 0, expected: string | undefined;
      const sourceIdentity = JSON.stringify([client.expectedDeviceId ?? client.url, kind, target.host, target.port ?? 22, target.username, target.hostKeySha256, remote]);
      const reuse = !!resume && await exists(temporary);
      if (reuse) {
        const info = await lstat(temporary); if (!info.isFile() || info.isSymbolicLink()) throw new CliError('INVALID_ARGUMENT', 'Partial download must be a regular file.', 2);
        const saved = JSON.parse(await readFile(metadata, 'utf8')) as { source: string; sha256: string };
        if (saved.source !== sourceIdentity) throw new CliError('INVALID_ARGUMENT', 'Partial download belongs to another source.', 2);
        offset = (await lstat(temporary)).size; expected = saved.sha256;
      }
      opened = await client.call<OpenedFile>(`${kind}.file.open`, { ...target, path: remote, mode, offset, ...(expected ? { sha256: expected } : {}) }, 120000);
      if (offset && await hash(temporary, offset) !== opened.prefixSha256) throw new CliError('IDEMPOTENCY_CONFLICT', 'Local partial file does not match the source prefix.', 1);
      const file = await open(temporary, (reuse ? constants.O_RDWR : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL) | (constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        const meta = await open(metadata, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
        try { await meta.writeFile(JSON.stringify({ source: sourceIdentity, sha256: opened.sha256 })); } finally { await meta.close(); }
        stream = new RemoteStream(client, opened);
        for await (const chunk of stream) {
          const data = Buffer.from(chunk); let written = 0;
          while (written < data.length) { const result = await file.write(data, written, data.length - written, offset + written); if (!result.bytesWritten) throw new Error('Local write made no progress.'); written += result.bytesWritten; }
          offset += data.length; payloadBytes += data.length;
        }
        await file.sync();
      } finally { await file.close(); }
      if (offset !== opened.size || await hash(temporary) !== opened.sha256) throw new CliError('DEVICE_ERROR', 'Downloaded SHA256 or size does not match; destination was not changed.', 1);
      if (overwrite) await rename(temporary, local); else { await link(temporary, local); await unlink(temporary); }
      await unlink(metadata);
    }
    const elapsedMs = Math.round(performance.now() - started);
    return { source, destination, size: opened!.size, resumedBytes: opened!.offset, sha256: opened!.sha256, verified: true,
      transport: client.transport, payloadBytes, elapsedMs, bytesPerSecond: Math.round(payloadBytes * 1000 / Math.max(1, elapsedMs)),
      rpcBytesSent: client.traffic.sentBytes - before.sentBytes, rpcBytesReceived: client.traffic.receivedBytes - before.receivedBytes,
      relayUsage: client.connectionDiagnostics?.().relayUsage ?? null };
  } finally {
    clearInterval(timer);
    client.setRelayBudget();
    stream?.destroy();
    if (opened) await client.call('stream.close', { streamId: opened.streamId }, 2000).catch(() => {});
  }
}
