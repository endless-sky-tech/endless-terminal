import { constants } from 'node:fs';
import { open, realpath, lstat, rename, link, unlink } from 'node:fs/promises';
import nodePath from 'node:path';
import type { SFTPWrapper } from 'ssh2';
import { DeviceError } from '../../common/device/protocol.js';
import { SshService, type SshTarget } from './ssh-service.js';

export interface FileHandle {
  read(position: number, length: number): Promise<Buffer>;
  write(position: number, data: Buffer): Promise<void>;
  size(): Promise<number>;
  sync(): Promise<void>;
  close(): Promise<void>;
}
export interface FileBackend {
  paths: typeof nodePath;
  realpath(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
  open(path: string, mode: 'read' | 'create' | 'resume'): Promise<FileHandle>;
  commit(from: string, to: string, overwrite: boolean): Promise<void>;
  close(): void;
}
export const hostFiles: FileBackend = {
  paths: nodePath, realpath,
  async exists(path) { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } },
  async open(path, mode) {
    const flags = (mode === 'read' ? constants.O_RDONLY : constants.O_RDWR) | (constants.O_NOFOLLOW ?? 0) | (mode === 'create' ? constants.O_CREAT | constants.O_EXCL : 0);
    const file = await open(path, flags, 0o600);
    try { if (!(await file.stat()).isFile()) throw new DeviceError('INVALID_ARGUMENT', 'Only regular files can be transferred.'); }
    catch (error) { await file.close(); throw error; }
    return {
      async read(position, length) { const buffer = Buffer.allocUnsafe(length); const { bytesRead } = await file.read(buffer, 0, length, position); return buffer.subarray(0, bytesRead); },
      async write(position, data) { let offset = 0; while (offset < data.length) { const { bytesWritten } = await file.write(data, offset, data.length - offset, position + offset); if (!bytesWritten) throw new Error('File write made no progress.'); offset += bytesWritten; } },
      size: async () => (await file.stat()).size, sync: () => file.sync(), close: () => file.close(),
    };
  },
  async commit(from, to, overwrite) { if (overwrite) await rename(from, to); else { await link(from, to); await unlink(from); } },
  close() {},
};

export async function sshFiles(ssh: SshService, target: SshTarget, signal: AbortSignal): Promise<FileBackend> {
  const { client } = await ssh.connect(target, signal);
  const abort = () => client.destroy();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) { client.destroy(); throw new DeviceError('OPERATION_CANCELLED', 'SFTP connection cancelled.'); }
  let sftp: SFTPWrapper;
  const call = <T>(invoke: (callback: (error: Error | undefined | null, result: T) => void) => void) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { client.destroy(); reject(new DeviceError('REQUEST_TIMEOUT', 'SFTP request timed out.')); }, 30000);
    try { invoke((error, result) => { clearTimeout(timer); error ? reject(error) : resolve(result); }); } catch (error) { clearTimeout(timer); reject(error); }
  });
  try { sftp = await call<SFTPWrapper>(done => client.sftp(done)); }
  catch { signal.removeEventListener('abort', abort); client.destroy(); throw new DeviceError('UNAVAILABLE', 'Target does not provide SFTP or did not respond.'); }
  return {
    paths: nodePath.posix,
    realpath: path => call<string>(done => sftp.realpath(path, done)),
    async exists(path) { try { await call(done => sftp.lstat(path, done)); return true; } catch (error) { if ((error as { code?: number }).code === 2) return false; throw error; } },
    async open(path, mode) {
      if (mode !== 'create') { const info = await call<import('ssh2').Stats>(done => sftp.lstat(path, done)); if (!info.isFile() || info.isSymbolicLink()) throw new DeviceError('FORBIDDEN', 'SFTP target must be a regular file, not a link.'); }
      const handle = await call<Buffer>(done => sftp.open(path, mode === 'read' ? 1 : mode === 'create' ? 43 : 3, 0o600, done));
      return {
        async read(position, length) { const buffer = Buffer.allocUnsafe(length); const count = await call<number>(done => sftp.read(handle, buffer, 0, length, position, done)); return buffer.subarray(0, count); },
        write: (position, data) => call<void>(done => sftp.write(handle, data, 0, data.length, position, error => done(error, undefined))),
        size: async () => (await call<import('ssh2').Stats>(done => sftp.fstat(handle, done))).size,
        // SFTP 的 fsync 扩展并非所有设备提供；SHA256 核验仍会完整回读。
        async sync() {},
        close: () => call<void>(done => sftp.close(handle, error => done(error, undefined))),
      };
    },
    async commit(this: FileBackend, from, to, overwrite) {
      if (overwrite) await call<void>(done => sftp.ext_openssh_rename(from, to, error => done(error, undefined)));
      else { if (await this.exists(to)) throw new DeviceError('RESOURCE_BUSY', 'Destination already exists.'); await call<void>(done => sftp.rename(from, to, error => done(error, undefined))); }
    },
    close() { signal.removeEventListener('abort', abort); sftp.end(); client.end(); },
  };
}

/** 目标及其父目录都必须在服务端配置的根目录中；根目录解析后再比较路径边界。 */
export async function checkedPath(backend: FileBackend, roots: string[], requested: string): Promise<string> {
  const paths = backend.paths;
  if (!paths.isAbsolute(requested) || requested.split(/[\\/]/).includes('..')) throw new DeviceError('INVALID_ARGUMENT', 'File path must be absolute and contain no parent traversal.');
  const parent = await backend.realpath(paths.dirname(requested));
  const target = paths.join(parent, paths.basename(requested));
  for (const root of roots) {
    let canonical: string;
    try { canonical = await backend.realpath(root); } catch { continue; }
    const relative = paths.relative(canonical, target);
    if (!relative || relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) continue;
    if (await backend.exists(target)) {
      const actual = await backend.realpath(target);
      if (actual !== target) throw new DeviceError('FORBIDDEN', 'File links are not allowed.');
    }
    return target;
  }
  throw new DeviceError('FORBIDDEN', 'File path is outside configured transfer roots.');
}
