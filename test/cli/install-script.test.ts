import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
const exec = promisify(execFile), script = resolve('scripts/install.sh');
const body = Buffer.from('#!/bin/sh\nif [ "$1" = --version ]; then echo 3.1.21; else echo fixture; fi\n');
const digest = createHash('sha256').update(body).digest('hex');
describe.skipIf(process.platform !== 'linux')('独立 CLI 安装脚本', () => {
  let dir: string, tools: string, prefix: string, home: string, base: string, tamper: boolean, unavailable: boolean;
  let server: ReturnType<typeof createServer>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'endlesst-installer-')); tools = join(dir, 'tools'); prefix = join(dir, 'prefix with spaces'); home = join(dir, 'home');
    await mkdir(tools); await mkdir(home); tamper = false; unavailable = false;
    for (const tool of ['sh', 'uname', 'cat', 'grep', 'mkdir', 'chmod', 'mktemp', 'rm', 'cp', 'mv', 'curl', 'sha256sum']) {
      const path = (await exec('/bin/sh', ['-c', `command -v ${tool}`])).stdout.trim(); await symlink(path, join(tools, tool));
    }
    server = createServer((request, response) => {
      if (unavailable) { response.statusCode = 500; response.end(); }
      else response.end(request.url!.endsWith('.sha256') ? `${tamper ? 'a'.repeat(64) : digest}  cli\n` : body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  async function run(args: string[], extra = {}) {
    try { const result = await exec('/bin/sh', [script, '--prefix', prefix, ...args], { env: { PATH: tools, HOME: home, ENDLESST_RELEASE_BASE: base, ...extra }, timeout: 10000 }); return { code: 0, out: result.stdout, err: result.stderr }; }
    catch (e) { const result = e as { code: number; stdout: string; stderr: string }; return { code: result.code, out: result.stdout, err: result.stderr }; }
  }
  const target = () => join(prefix, 'bin/endlesst-cli');
  it('无 Node/npm 的 PATH 中校验并安装，提示正确目录，清理临时文件', async () => {
    expect((await run([])).code).toBe(0);
    expect(await readFile(target())).toEqual(body);
    expect(await readdir(join(prefix, 'bin'))).toEqual(['endlesst-cli']);
    const output = await run(['--version', '3.1.21']); expect(output.out).toContain(prefix); expect(output.out).toContain('PATH');
  });
  it('摘要失败与下载失败保持已有程序', async () => {
    await run([]); tamper = true;
    expect((await run([])).err).toContain('SHA-256 mismatch'); expect(await readFile(target())).toEqual(body);
    tamper = false; unavailable = true; expect((await run([])).code).not.toBe(0); expect(await readFile(target())).toEqual(body);
  });
  it('真实候选版本与指定版本不符时保留原安装', async () => {
    await run([]); const failure = await run(['--version', '3.1.20']);
    expect(failure.code).not.toBe(0); expect(failure.err).toContain('version mismatch'); expect(await readFile(target())).toEqual(body);
  });
  it('离线安装只需要本地程序与摘要，不需要 curl', async () => {
    const file = join(dir, 'offline executable'); await writeFile(file, body); await chmod(file, 0o755); await writeFile(file + '.sha256', `${digest}  cli\n`);
    await rm(join(tools, 'curl'));
    expect((await run(['--package', file, '--version', '3.1.21'])).code).toBe(0); expect(await readFile(target())).toEqual(body);
  });
  it('help 和 dry-run 不安装不联网，非法参数与明文公网渠道失败', async () => {
    expect((await run(['--help'])).out).toContain('--uninstall');
    expect((await run(['--dry-run'])).out).toContain('latest/download/endlesst-cli-linux-x64');
    for (const args of [['--version', 'x'], ['--version', '3.1.21; touch /tmp/x'], ['--version'], ['--bogus']]) expect((await run(args)).code).not.toBe(0);
    expect((await run([], { ENDLESST_RELEASE_BASE: 'http://127.0.0.1.evil.example' })).code).not.toBe(0);
    expect((await run(['--dry-run'], { ENDLESST_RELEASE_BASE: 'http://localhost:80@evil.example' })).code).not.toBe(0);
  });
  it('卸载保留配置与用户文件', async () => {
    await run([]); const file = join(home, 'config.json'); await writeFile(file, 'preserved');
    expect((await run(['--uninstall'])).code).toBe(0); await expect(readFile(target())).rejects.toThrow(); expect(await readFile(file, 'utf8')).toBe('preserved');
  });
});
