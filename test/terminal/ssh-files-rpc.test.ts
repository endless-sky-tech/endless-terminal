import { randomBytes, createHash } from 'node:crypto';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { transferFixture } from '../helpers/transfer-fixture.js';
import { sshFilesFixture } from '../helpers/ssh-files-fixture.js';
import { transferFile } from '../../src/cli/files.js';
import { execute } from '../../src/cli/execute.js';

it('内置 SSH 的 SFTP 双向二进制传输和 exec stdin 通过真实协议验证', async () => {
  const fixture = await transferFixture(), server = await sshFilesFixture();
  try {
    const { host, port, username, auth } = server;
    const { hostKeySha256 } = await fixture.client.call<{ hostKeySha256: string }>('ssh.hostkey.scan', { host, port });
    const target = { host, port, username, auth, hostKeySha256 };
    const data = randomBytes(512 * 1024), source = join(fixture.dir, 'input'), remote = fixture.sftpPath(join(fixture.dir, 'remote')), destination = join(fixture.dir, 'download'); await writeFile(source, data);
    const put = await transferFile(fixture.client, 'ssh', 'put', { ...target, source, destination: remote });
    await transferFile(fixture.client, 'ssh', 'get', { ...target, source: remote, destination });
    expect(createHash('sha256').update(await readFile(destination)).digest('hex')).toBe(put.sha256);
    const result = await execute(fixture.client, 'ssh', { ...target, command: 'echo-stdin', stdinFile: source, outputEncoding: 'base64' });
    expect(createHash('sha256').update(Buffer.from(result.stdout!, 'base64')).digest('hex')).toBe(put.sha256);
    expect(result.exitCode).toBe(0);
  } finally { fixture.gateway.jobs.closeMatching(() => true); await fixture.gateway.jobs.drained(); await fixture.close(); await server.close(); }
}, 20000);
