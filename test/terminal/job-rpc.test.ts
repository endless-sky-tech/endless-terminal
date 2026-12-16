import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { transferFixture } from '../helpers/transfer-fixture.js';
import { DeviceClient } from '../../src/cli/client.js';
import { execute } from '../../src/cli/execute.js';
import type { JobView } from '../../src/common/device/jobs.js';
let fixture: Awaited<ReturnType<typeof transferFixture>> | undefined;
afterEach(async () => { if (fixture) { fixture.gateway.jobs.closeMatching(() => true); await fixture.gateway.jobs.drained(); await fixture.close(); fixture = undefined; } });
describe('持久执行任务', () => {
  it('stdin 文件缺失或不是普通文件时拒绝提交任务', async () => {
    fixture = await transferFixture();
    for (const source of [join(fixture.dir, 'missing.bin'), fixture.dir]) {
      const operationId = randomUUID();
      await expect(execute(fixture.client, 'host', { operationId, shell: 'none', program: process.execPath, args: ['-e', 'process.exit(0)'], stdinFile: source })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(await readdir(join(fixture.dir, 'jobs'))).not.toContain(`${operationId}.json`);
    }
  });
  it('不经 shell 转义传递参数，并把 2 MiB stdin 送到进程后发送 EOF', async () => {
    fixture = await transferFixture();
    const data = randomBytes(2 * 1024 * 1024), source = join(fixture.dir, 'input.bin'); await writeFile(source, data);
    // auto 在 Windows 上按控制台代码页解码；node 写管道时输出 UTF-8，这里显式声明编码。
    const result = await execute(fixture.client, 'host', { shell: 'none', program: process.execPath, outputEncoding: 'utf8', args: ['-e', "const c=require('crypto').createHash('sha256');process.stdin.on('data',x=>c.update(x));process.stdin.on('end',()=>console.log(c.digest('hex')+process.argv[1]));", 'a b;$`中文'], stdinFile: source });
    expect(result).toMatchObject({ state: 'succeeded', stdout: createHash('sha256').update(data).digest('hex') + 'a b;$`中文\n', exitCode: 0 });
  });
  it('后台任务可在断连后查询，取消和执行期限留下确定状态', async () => {
    fixture = await transferFixture(); const operationId = randomUUID();
    await fixture.client.call('host.exec.start', { operationId, shell: 'none', program: process.execPath, args: ['-e', "console.log('ready');setInterval(()=>{},1000)"] });
    await fixture.client.dispose();
    const recovered = new DeviceClient(fixture.client.url.toString()); recovered.clientId = fixture.client.clientId;
    try {
    await expect.poll(async () => (await recovered.call<JobView>('operation.get', { operationId })).stdoutBytes).toBeGreaterThan(0);
    await recovered.call('operation.cancel', { operationId });
    expect(await recovered.call('operation.get', { operationId })).toMatchObject({ state: 'cancelled' });
    const timed = await execute(recovered, 'host', { shell: 'none', program: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], runTimeoutMs: 100 });
    expect(timed).toMatchObject({ state: 'timed_out' });
    const saved = JSON.parse(await readFile(join(fixture.dir, 'jobs', `${operationId}.json`), 'utf8'));
    expect(saved.view.state).toBe('cancelled'); expect(saved.command).toBeUndefined();
    } finally { await recovered.dispose(); }
  });
  it('GBK 输出可显式解码，原始日志保持 base64', async () => {
    fixture = await transferFixture();
    const result = await execute(fixture.client, 'host', { shell: 'none', program: process.execPath, args: ['-e', "process.stdout.write(Buffer.from('d6d0cec4','hex'))"], outputEncoding: 'gbk' });
    expect(result).toMatchObject({ stdout: '中文' });
    expect(await fixture.client.call('operation.logs', { operationId: result.operationId })).toMatchObject({ stdout: Buffer.from('d6d0cec4','hex').toString('base64'), encoding: 'base64' });
    await expect(fixture.gateway.invoke('operation.get', { operationId: result.operationId }, { actor: 'another' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
