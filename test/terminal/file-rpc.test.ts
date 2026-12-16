import { writeFile, readFile, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { finished } from 'node:stream/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { transferFixture } from '../helpers/transfer-fixture.js';
import { transferFile } from '../../src/cli/files.js';
import { RemoteStream, type StreamHandle } from '../../src/cli/streams.js';
let fixture: Awaited<ReturnType<typeof transferFixture>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });
describe('文件流与校验提交', () => {
  it('22 MiB 任意二进制双向传输，摘要一致且目标在完整校验后出现', async () => {
    fixture = await transferFixture();
    const source = join(fixture.dir, 'source.bin'), remote = join(fixture.dir, 'remote.bin'), destination = join(fixture.dir, 'download.bin');
    const data = randomBytes(22 * 1024 * 1024); await writeFile(source, data);
    const uploaded = await transferFile(fixture.client, 'host', 'put', { source, destination: remote });
    const downloaded = await transferFile(fixture.client, 'host', 'get', { source: remote, destination });
    expect(uploaded.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    expect(downloaded.sha256).toBe(uploaded.sha256); expect(createHash('sha256').update(await readFile(destination)).digest('hex')).toBe(uploaded.sha256);
    expect((await readdir(fixture.dir)).filter(name => name.endsWith('.part'))).toEqual([]);
  }, 20000);
  it('中断上传按实际偏移续传，并拒绝越界路径与错误摘要', async () => {
    fixture = await transferFixture();
    const data = randomBytes(1024 * 1024), source = join(fixture.dir, 'source.bin'), remote = join(fixture.dir, 'remote.bin');
    await writeFile(source, data);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const opened = await fixture.client.call<StreamHandle & { transferId: string }>('host.file.open', { path: remote, mode: 'put', size: data.length, sha256 });
    const stream = new RemoteStream(fixture.client, opened, 30000, false); stream.on('error', () => {});
    stream.end(data.subarray(0, 128 * 1024)); await finished(stream, { readable: false });
    await fixture.client.call('stream.close', { streamId: opened.streamId }); stream.destroy();
    await expect.poll(async () => { try { return await transferFile(fixture!.client, 'host', 'put', { source, destination: remote, resume: true }); } catch (error) { if ((error as { code?: string }).code === 'RESOURCE_BUSY') return null; throw error; } }).toMatchObject({ resumedBytes: 128 * 1024, verified: true });
    await expect(fixture.client.call('host.file.open', { path: join(fixture.dir, '../escape.bin'), mode: 'get' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const bad = await fixture.client.call<StreamHandle & { transferId: string }>('host.file.open', { path: join(fixture.dir, 'bad.bin'), mode: 'put', size: 1, sha256: '0'.repeat(64) });
    const badStream = new RemoteStream(fixture.client, bad, 30000, false); badStream.on('error', () => {}); badStream.end(Buffer.from('x')); await finished(badStream, { readable: false });
    await expect(fixture.client.call('host.file.finish', { transferId: bad.transferId })).rejects.toThrow('SHA256'); badStream.destroy();
    await expect(readFile(join(fixture.dir, 'bad.bin'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('拒绝符号链接、越权修改目录，并在关闭 host 权限后拒绝上传', async () => {
    fixture = await transferFixture();
    const original = join(fixture.dir, 'original'); await writeFile(original, 'keep');
    await symlink(original, join(fixture.dir, 'link'));
    await expect(fixture.client.call('host.file.open', { path: join(fixture.dir, 'link'), mode: 'get' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(fixture.gateway.invoke('config.files.set', { files: { hostRoots: ['/'], sshRoots: ['/'] } }, { actor: 'remote', isLocal: false })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const permissions = await fixture.config.readPermissions();
    await fixture.gateway.invoke('config.permissions.set', { permissions: { ...permissions, host: false } }, { actor: 'local:test', isLocal: true });
    await expect(fixture.client.call('host.file.open', { path: original, mode: 'get' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('下载从零字节或部分文件续传，并拒绝已变更的源文件', async () => {
    fixture = await transferFixture();
    const data = randomBytes(256 * 1024), source = join(fixture.dir, 'source'), destination = join(fixture.dir, 'download'); await writeFile(source, data);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const metadata = { source: JSON.stringify([fixture.client.expectedDeviceId ?? fixture.client.url, 'host', undefined, 22, undefined, undefined, source]), sha256 };
    for (const offset of [0, 65536]) {
      const target = `${destination}-${offset}`;
      await writeFile(`${target}.endlesst.part`, data.subarray(0, offset)); await writeFile(`${target}.endlesst.part.json`, JSON.stringify(metadata));
      expect(await transferFile(fixture.client, 'host', 'get', { source, destination: target, resume: true })).toMatchObject({ resumedBytes: offset, verified: true, sha256 });
    }
    await writeFile(`${destination}.endlesst.part`, data.subarray(0, 65536)); await writeFile(`${destination}.endlesst.part.json`, JSON.stringify(metadata));
    await writeFile(source, Buffer.alloc(data.length, 42));
    await expect(transferFile(fixture.client, 'host', 'get', { source, destination, resume: true })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
