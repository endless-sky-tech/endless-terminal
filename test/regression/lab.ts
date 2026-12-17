import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { startTestBench, target } from '../helpers/direct-bench.js';

export const output = resolve('output/regression');
export const board = ['--device', 'lab', '--id', target.id];

export async function lab(clientNamespace?: string) {
  await mkdir(output, { recursive: true });
  const dir = await mkdtemp(join(tmpdir(), 'endlesst-regression-'));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  vi.stubEnv('ENDLESS_TERMINAL_CONFIG_DIR', join(dir, 'observer'));
  vi.stubEnv('ENDLESS_TERMINAL_CLIENT_CONFIG', undefined);
  vi.stubEnv('ENDLESS_TERMINAL_TOKEN', undefined);
  const bench = await startTestBench(dir, resolve('packages/terminal/dist/terminal/web'), clientNamespace ? '192.168.93.1' : '127.0.0.1');
  onTestFinished(async () => { await bench.admin.dispose(); await bench.server.close(); });

  // 每个 Agent 使用独立身份。失败信息不回显邀请、命令参数或原始输出。
  function cli(agent: string, args: string[], input = '', expectedExit = 0) {
    const config = join(dir, agent);
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: config, USERPROFILE: config,
      ENDLESS_TERMINAL_CONFIG_DIR: config, ENDLESS_TERMINAL_AUTO_REGISTER: '0', ENDLESST_NO_UPDATE_CHECK: '1' };
    return new Promise<Record<string, any>>((done, reject) => {
      const argv = [process.execPath, resolve('dist/cli/index.js'), ...args, '--json'];
      if (clientNamespace) argv.unshift('nsenter', '-t', clientNamespace, '-n');
      const child = execFile(argv[0], argv.slice(1),
        { env, cwd: dir, timeout: 15000, windowsHide: true }, (error, stdout) => {
          const label = args.slice(0, 2).join(' ');
          let result;
          try { result = JSON.parse(stdout); }
          catch { reject(new Error(label + ' 未返回 JSON，请先运行 npm run build')); return; }
          if ((error ? error.code : 0) !== expectedExit) {
            reject(new Error(label + ' 退出码异常 ' + (error ? error.code : 0) + ' / ' + (result.error?.code ?? result.status)));
          } else done(result);
        });
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
  }
  async function pair(agent: string, write = false, invitation?: string) {
    if (!invitation) {
      const created = await bench.admin.call<{ invitation: string }>('access.invite.create', {
        mode: 'session', direct: true, policy: { targetId: target.id, durationMs: 2 * 86400000,
          actions: [write ? 'serial.write' : 'serial.read', 'video.capture'] },
      });
      invitation = created.invitation;
    }
    return cli(agent, ['device', 'connect', '--invite-stdin', '--as', 'lab'], invitation);
  }
  return { ...bench, dir, cli, pair };
}
