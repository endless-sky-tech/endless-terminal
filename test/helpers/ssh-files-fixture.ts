import ssh2 from 'ssh2';
import { generateKeyPairSync } from 'node:crypto';
import { open, lstat, realpath, rename } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';

/** 真实 SSH/SFTP 编解码，文件由调用方隔离目录提供；无需宿主机 sshd。 */
export async function sshFilesFixture() {
  // 与 Windows OpenSSH 一致：SFTP 路径是 POSIX 形式，盘符写作 /C:/...，宿主机 fs 需要 C:/...
  const hostPath = (path: string) => process.platform === 'win32' ? path.replace(/^\/([A-Za-z]:)/, '$1') : path;
  const sftpPath = (path: string) => path.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:');
  const key = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const peers = new Set<import('ssh2').Connection>();
  const server = new ssh2.Server({ hostKeys: [key] }, peer => {
    peers.add(peer); peer.on('close', () => peers.delete(peer)); peer.on('error', () => {});
    peer.on('authentication', auth => auth.method === 'password' && auth.username === 'tester' && auth.password === 'fixture' ? auth.accept() : auth.reject());
    peer.on('ready', () => peer.on('session', accept => {
      const session = accept();
      session.on('exec', accept => {
        const channel = accept();
        // 等到 stdin EOF 后才结束，验证二进制输入和半关闭。
        channel.on('data', data => channel.write(data));
        channel.on('end', () => { channel.exit(0); channel.end(); });
      });
      session.on('sftp', accept => {
        const sftp = accept(), handles = new Map<string, FileHandle>(); let next = 0;
        const run = (id: number, fn: () => Promise<void>) => { void fn().catch((error: NodeJS.ErrnoException) => sftp.status(id, error.code === 'ENOENT' ? 2 : 4)); };
        const attrs = (info: Awaited<ReturnType<typeof lstat>>) => ({ mode: Number(info.mode), size: Number(info.size), uid: Number(info.uid), gid: Number(info.gid), atime: Math.floor(Number(info.atimeMs) / 1000), mtime: Math.floor(Number(info.mtimeMs) / 1000) });
        // 收到的 SFTP 路径先落回宿主机路径，回给客户端的路径统一是 POSIX 形式。
        sftp.on('REALPATH', (id, path) => run(id, async () => { const name = sftpPath(await realpath(hostPath(path))); sftp.name(id, [{ filename: name, longname: name, attrs: attrs(await lstat(hostPath(name))) }]); }));
        sftp.on('LSTAT', (id, path) => run(id, async () => { sftp.attrs(id, attrs(await lstat(hostPath(path)))); }));
        sftp.on('STAT', (id, path) => run(id, async () => { sftp.attrs(id, attrs(await lstat(hostPath(path)))); }));
        sftp.on('OPEN', (id, path, flags) => run(id, async () => { const file = await open(hostPath(path), (flags & 2 ? constants.O_RDWR : constants.O_RDONLY) | (flags & 8 ? constants.O_CREAT : 0) | (flags & 32 ? constants.O_EXCL : 0), 0o600); const handle = String(++next); handles.set(handle, file); sftp.handle(id, Buffer.from(handle)); }));
        sftp.on('FSTAT', (id, handle) => run(id, async () => { sftp.attrs(id, attrs(await handles.get(handle.toString())!.stat())); }));
        sftp.on('READ', (id, handle, offset, length) => run(id, async () => { const buffer = Buffer.alloc(Math.min(length, 65536)); const { bytesRead } = await handles.get(handle.toString())!.read(buffer, 0, buffer.length, offset); if (bytesRead) sftp.data(id, buffer.subarray(0, bytesRead)); else sftp.status(id, 1); }));
        sftp.on('WRITE', (id, handle, offset, data) => run(id, async () => { let done = 0; while (done < data.length) { const result = await handles.get(handle.toString())!.write(data, done, data.length - done, offset + done); done += result.bytesWritten; } sftp.status(id, 0); }));
        sftp.on('CLOSE', (id, handle) => run(id, async () => { await handles.get(handle.toString())!.close(); handles.delete(handle.toString()); sftp.status(id, 0); }));
        sftp.on('RENAME', (id, from, to) => run(id, async () => { await rename(hostPath(from), hostPath(to)); sftp.status(id, 0); }));
        sftp.on('close', () => { for (const handle of handles.values()) void handle.close().catch(() => {}); });
      });
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { host: '127.0.0.1', port: (server.address() as { port: number }).port, username: 'tester', auth: { password: 'fixture' }, async close() { for (const peer of peers) peer.end(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
