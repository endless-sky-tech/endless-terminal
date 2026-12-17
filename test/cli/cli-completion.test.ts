import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completionScript } from '../../src/cli/completion.js';

const hasBash = process.platform !== 'win32';

describe('CLI shell 补全', () => {
  let dir: string;
  let script: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'endlesst-completion-'));
    script = join(dir, 'completion.bash');
    await writeFile(script, completionScript('bash'));
  });

  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  /** 在真实 bash 中模拟按下 Tab：words 的最后一项是正在输入的词（可为空串）。 */
  function complete(...words: string[]): string[] {
    const quoted = ['endlesst-cli', ...words].map(word => `'${word}'`).join(' ');
    const output = execFileSync('bash', ['-c', `source "${script}"; COMP_WORDS=(${quoted}); COMP_CWORD=$(( \${#COMP_WORDS[@]} - 1 )); _endlesst_cli; printf '%s\\n' "\${COMPREPLY[@]}"`], { encoding: 'utf8' });
    return output.split('\n').filter(Boolean).sort();
  }

  it.skipIf(!hasBash)('脚本语法合法，并注册到 endlesst-cli', () => {
    execFileSync('bash', ['-n', script]);
    const registered = execFileSync('bash', ['-c', `source "${script}"; complete -p endlesst-cli`], { encoding: 'utf8' });
    expect(registered).toContain('_endlesst_cli');
  });

  it.skipIf(!hasBash)('补全命令与子命令，包括多级嵌套', () => {
    expect(complete('')).toEqual(['access', 'bench', 'cloud', 'completion', 'computer', 'connection', 'desktop', 'device', 'help', 'hid', 'host', 'job', 'matter', 'media', 'power', 'profile', 'schema', 'serial', 'session', 'skill', 'ssh', 'tcp', 'telnet', 'update', 'wechat']);
    expect(complete('schema', 'power', '')).toEqual(['set', 'status']);
    expect(complete('computer', '')).toEqual(['batch', 'capture', 'click', 'drag', 'key', 'list', 'move', 'scroll', 'snapshot', 'type', 'wait']);
    expect(complete('serial', 'ex')).toEqual(['exec']);
    expect(complete('hid', 'mouse', '')).toEqual(['click', 'click-at', 'move', 'move-to']);
    expect(complete('connection', '')).toEqual(['start', 'status', 'stop']);
    expect(complete('completion', '')).toEqual(['bash']);
    expect(complete('wechat', '')).toEqual(['relay']);
    expect(complete('help', 'in')).toEqual(['input']);
  });

  it.skipIf(!hasBash)('补全选项时跳过选项值，只按命令过滤', () => {
    // COM3 是 --port 的值，不能被当成子命令层级。
    expect(complete('serial', 'exec', '--port', 'COM3', '--li')).toEqual(['--line-ending']);
    expect(complete('serial', 'exec', '--no-cl')).toEqual(['--no-clean-output']);
    expect(complete('update', '--')).toEqual(expect.arrayContaining(['--check', '--to']));
    expect(complete('wechat', 'relay', '--orca-')).toEqual(['--orca-bot', '--orca-command', '--orca-home-chat']);
    expect(complete('wechat', 'relay', '--request-')).toEqual([]);
    // 其他命令的专属选项不会混入。
    expect(complete('serial', 'list', '--li')).toEqual([]);
  });

  it.skipIf(!hasBash)('补全枚举取值', () => {
    expect(complete('serial', 'exec', '--line-ending', '')).toEqual(['cr', 'crlf', 'lf', 'none']);
    expect(complete('device', 'connect', '--transport', 'p')).toEqual(['p2p']);
    expect(complete('skill', 'install', '--client', '')).toEqual(['all', 'claude', 'codex']);
    expect(complete('media', 'capture', '--format', '')).toEqual(['jpg', 'png']);
  });

  it('不支持的 shell 或缺少 shell 名称时报参数错误', () => {
    expect(() => completionScript('fish')).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT', exitCode: 2 }));
    expect(() => completionScript(undefined)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});
