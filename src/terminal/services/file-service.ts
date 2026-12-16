import { createHash, randomUUID } from 'node:crypto';
import { DeviceError } from '../../common/device/protocol.js';
import type { FileInput } from '../../common/device/files.js';
import type { AppConfigStore } from '../config/store.js';
import { ReliableStreams, TRANSFER_CHUNK_BYTES } from './reliable-streams.js';
import { checkedPath, hostFiles, sshFiles, type FileBackend, type FileHandle } from './file-backend.js';
import { SshService, type SshTarget } from './ssh-service.js';

export async function hashFile(file: FileHandle, size: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for (let offset = 0; offset < size;) {
    if (signal?.aborted) throw new DeviceError('OPERATION_CANCELLED', 'File verification cancelled.');
    const data = await file.read(offset, Math.min(TRANSFER_CHUNK_BYTES, size - offset));
    if (!data.length) throw new DeviceError('DEVICE_ERROR', 'File changed while being read.');
    hash.update(data); offset += data.length;
  }
  return hash.digest('hex');
}
interface Transfer {
  id: string; owner: string; path: string; temporary: string; streamId: string; size: number; offset: number; sha256: string;
  backend: FileBackend; file: FileHandle; roots: string[]; mode: 'put' | 'get'; overwrite: boolean; closing?: Promise<void>;
}
export class FileService {
  private readonly transfers = new Map<string, Transfer>();
  private readonly locks = new Set<string>();
  constructor(private readonly streams: ReliableStreams, private readonly config: AppConfigStore, private readonly ssh: SshService) {}
  async open(input: FileInput & Partial<SshTarget>, kind: 'host' | 'ssh', owner: string, local: boolean, signal: AbortSignal) {
    if (input.mode === 'put' && (input.size === undefined || !input.sha256)) throw new DeviceError('INVALID_ARGUMENT', 'Upload requires size and SHA256.');
    const policy = (await this.config.read()).files;
    const backend = kind === 'host' ? hostFiles : await sshFiles(this.ssh, input as SshTarget, signal);
    const roots = kind === 'host' ? policy.hostRoots : policy.sshRoots;
    let file: FileHandle | undefined, key = '', locked = false;
    try {
      const path = await checkedPath(backend, roots, input.path);
      key = `${kind}:${kind === 'ssh' ? `${input.host}:${input.port ?? 22}:${input.username}:${input.hostKeySha256}:` : ''}${path}`;
      if (this.locks.has(key)) throw new DeviceError('RESOURCE_BUSY', 'File already has an active transfer.');
      this.locks.add(key); locked = true;
      const id = randomUUID();
      const temporary = input.mode === 'put' ? backend.paths.join(backend.paths.dirname(path), `.endlesst-${createHash('sha256').update(`${owner}:${key}:${input.size}:${input.sha256}`).digest('hex').slice(0, 32)}.part`) : path;
      if (input.mode === 'put' && !input.overwrite && await backend.exists(path)) throw new DeviceError('RESOURCE_BUSY', 'Destination already exists; use overwrite explicitly.');
      file = await backend.open(temporary, input.mode === 'get' ? 'read' : input.resume && await backend.exists(temporary) ? 'resume' : 'create');
      const existingSize = await file.size(), size = input.mode === 'put' ? input.size! : existingSize;
      const offset = input.mode === 'put' ? existingSize : input.offset ?? 0;
      if (offset > size) throw new DeviceError('INVALID_ARGUMENT', 'Resume offset exceeds file size.');
      const sha256 = input.mode === 'put' ? input.sha256! : await hashFile(file, size, signal);
      if (input.mode === 'get' && input.sha256 && input.sha256 !== sha256) throw new DeviceError('IDEMPOTENCY_CONFLICT', 'Download source has changed.');
      const prefixSha256 = await hashFile(file, offset, signal);
      const current = await this.config.read();
      if (signal.aborted || !current.permissions[kind] || JSON.stringify(current.files[kind === 'host' ? 'hostRoots' : 'sshRoots']) !== JSON.stringify(roots)) throw new DeviceError('FORBIDDEN', 'Transfer permission or root policy changed while opening.');
      const transfer: Transfer = { id, owner, path, temporary, size, offset, sha256, backend, file, roots, mode: input.mode, overwrite: input.overwrite === true, streamId: '' };
      const opened = this.streams.open({ kind: 'file', capability: kind, owner, local,
        ...(input.mode === 'get' ? { read: async () => {
          if (transfer.offset === size) return null;
          const data = await transfer.file.read(transfer.offset, Math.min(TRANSFER_CHUNK_BYTES, size - transfer.offset));
          if (!data.length) throw new DeviceError('DEVICE_ERROR', 'Download source was truncated.');
          transfer.offset += data.length; return data;
        } } : { write: async (data: Buffer) => {
          if (transfer.offset + data.length > size) throw new DeviceError('PAYLOAD_TOO_LARGE', 'Upload exceeds declared size.');
          await transfer.file.write(transfer.offset, data); transfer.offset += data.length;
        }, end: async () => { await transfer.file.sync(); } }),
        close: () => {
          transfer.closing ??= transfer.file.close().catch(() => {}).then(() => { backend.close(); this.transfers.delete(id); this.locks.delete(key); });
        },
      });
      transfer.streamId = opened.streamId; this.transfers.set(id, transfer);
      return { ...opened, transferId: id, path, size, offset, sha256, prefixSha256 };
    } catch (error) { await file?.close().catch(() => {}); backend.close(); if (locked) this.locks.delete(key); throw error; }
  }
  async finish(id: string, owner: string, signal: AbortSignal) {
    const transfer = this.transfers.get(id);
    if (!transfer) throw new DeviceError('STREAM_NOT_FOUND', 'Transfer is no longer active.');
    if (transfer.owner !== owner) throw new DeviceError('FORBIDDEN', 'Transfer belongs to another client.');
    const stream = this.streams.require(transfer.streamId, owner);
    if (transfer.mode !== 'put' || !stream.writeEnded || transfer.offset !== transfer.size) throw new DeviceError('INVALID_ARGUMENT', 'Upload must reach EOF and declared size before commit.');
    if (await transfer.file.size() !== transfer.size || await hashFile(transfer.file, transfer.size, signal) !== transfer.sha256) throw new DeviceError('DEVICE_ERROR', 'SHA256 verification failed; destination was not changed.');
    await checkedPath(transfer.backend, transfer.roots, transfer.path);
    await transfer.file.sync();
    await transfer.file.close();
    this.streams.require(transfer.streamId, owner);
    if (signal.aborted) throw new DeviceError('OPERATION_CANCELLED', 'File commit cancelled.');
    await transfer.backend.commit(transfer.temporary, transfer.path, transfer.overwrite);
    this.streams.close(transfer.streamId);
    await transfer.closing;
    return { path: transfer.path, size: transfer.size, sha256: transfer.sha256, verified: true };
  }
}
