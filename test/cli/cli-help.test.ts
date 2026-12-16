import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { commands, paramSpecs, paramSpec } from '../../src/cli/commands.js';
import { commandDocs, help, helpFor, isCommandGroup, knownCommands, suggestCommands } from '../../src/cli/help.js';
import { describePath } from '../../src/cli/schema.js';
import { startCloudDeviceFixture, FIXTURE_DEVICE_ID } from '../helpers/cloud-device-fixture.js';
import { startRpcFixture, type RpcFixture } from '../helpers/rpc-fixture.js';

describe('CLI 帮助文档', () => {
  it('从机器目录递归发现每条命令一次，输入定义使用 CLI 对外字段', () => {
    function leaves(path = ''): string[] {
      const result = describePath(path)!;
      if (result.commands) return result.commands.flatMap(child => leaves(child.command));
      return [result.command!];
    }
    expect(leaves().sort()).toEqual(knownCommands().sort());
    const input = describePath('serial exec')!.inputSchema!;
    expect(input.required).toEqual(expect.arrayContaining(['port', 'command']));
    expect(input.properties).toHaveProperty('lineEnding');
    expect(input.properties).not.toHaveProperty('sessionId');
    expect(describePath('telnet shell')!.output).toBe('terminal');
    expect(describePath('serial watch')!.output).toBe('ndjson');
    expect(describePath('device list')!.inputSchema).toBeUndefined();
  });
  it('总览列出全部分组、快速开始与专题入口', () => {
    const text = help();
    for (const group of ['device', 'desktop', 'host', 'power', 'serial', 'media', 'ssh', 'cloud', 'schema', 'update', 'skill', 'wechat', 'help']) {
      expect(text).toMatch(new RegExp(`^  ${group}\\s`, 'm'));
    }
    expect(text).toContain('快速开始');
    expect(text).not.toMatch(/^  server\s/m);
    expect(text).toContain('device connect --invite-stdin');
    expect(text).toContain('endlesst-cli help <专题>');
  });

  it('分组帮助只展开一层，旧命令无帮助或执行入口', () => {
    const text = helpFor('serial')!;
    for (const sub of ['list', 'exec', 'profile', 'watch']) expect(text).toMatch(new RegExp(`^  ${sub}\\s`, 'm'));
    expect(text).not.toMatch(/^  get\s/m);
    expect(helpFor('serial profile')).toMatch(/^  get\s/m);
    expect(helpFor('update')).toContain('endlesst-cli update --check');
    for (const retired of ['cloud daemon', 'server list', 'cloud accept', 'doctor', 'hardware serial list', 'network ssh exec', 'device job status', 'permissions', 'tool update']) {
      expect(helpFor(retired)).toBeUndefined();
    }
    expect(isCommandGroup('hid mouse')).toBe(true);
    expect(isCommandGroup('serial exec')).toBe(false);
  });

  it('单命令帮助：必填项来自方法 schema，枚举、示例和通用选项齐全', () => {
    const text = helpFor('serial exec')!;
    expect(text).toContain('endlesst-cli serial exec --port <串口> --command <命令> [选项]');
    expect(text).toMatch(/--port <串口>.*（必填）/);
    expect(text).toMatch(/--command <命令>.*（必填）/);
    expect(text).toMatch(/--expect <正则>(?!.*必填)/);
    expect(text).toContain('none|lf|cr|crlf');
    expect(text).toContain('--binary-file');
    expect(text).toContain('--no-clean-output');
    expect(text).toContain('示例：');
    expect(text).toContain('--request-timeout-ms');
    // ssh 的 port 是数字端口，不能沿用串口名的说明。
    expect(helpFor('ssh exec')).toMatch(/--port <端口>\s+SSH 端口/);
    expect(helpFor('serial read')).not.toMatch(/--cursor <游标>.*（必填）/);
  });

  it('每个 RPC 命令参数都有元数据，帮助与命令表同步', () => {
    for (const spec of commands) {
      const doc = commandDocs().find(item => item.command === spec.command)!;
      expect(doc, spec.command).toBeDefined();
      for (const name of spec.params) {
        expect(paramSpecs[name] ?? paramSpec(spec.command, name), `${spec.command} --${name}`).toBeDefined();
        expect(paramSpec(spec.command, name).hint, `${spec.command} --${name}`).not.toBe('<值>');
      }
    }
    // 每个命令名唯一，且都能被 --help 命中。
    expect(new Set(knownCommands()).size).toBe(knownCommands().length);
    for (const command of knownCommands()) expect(helpFor(command), command).toBeTruthy();
  });

  it('专题帮助存在，未知名称返回 undefined', () => {
    expect(helpFor('input')).toContain('--binary-file');
    expect(helpFor('output')).toContain('退出码');
    expect(helpFor('serial-cursor')).toContain('nextCursor');
    expect(helpFor('env')).toContain('ENDLESS_TERMINAL_CONFIG_DIR');
    expect(helpFor('nosuch')).toBeUndefined();
    expect(helpFor('serial nosuch')).toBeUndefined();
  });

  it('拼写建议：编辑距离内给候选，差太远不乱猜', () => {
    expect(suggestCommands('serial exc')[0]).toBe('serial exec');
    expect(suggestCommands('sreial list')).toContain('serial list');
    expect(suggestCommands('cloud lst')).toContain('cloud list');
    expect(suggestCommands('zzzzzzzz')).toEqual([]);
  });
});

describe('CLI 进程：帮助与布尔开关', () => {
  let dir: string;
  let bridge: Awaited<ReturnType<typeof startCloudDeviceFixture>> | undefined;
  let fixture: RpcFixture | undefined;
  const opened: Array<Record<string, unknown>> = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'endlesst-help-'));
    opened.length = 0;
  });

  afterEach(async () => {
    await bridge?.close(); bridge = undefined;
    await fixture?.close();
    fixture = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  const run = (args: string[], stdin?: string) => new Promise<{ code: number; stdout: string; stderr: string }>(done => {
    const env = { ...process.env, ENDLESS_TERMINAL_CONFIG_DIR: dir, ENDLESS_TERMINAL_CLIENT_CONFIG: join(dir, 'cli-servers.json') };
    delete env.ENDLESS_TERMINAL_URL;
    const child = execFile(process.execPath, ['--import', 'tsx', resolve('src/cli/index.ts'), ...args], { timeout: 20000, windowsHide: true, env },
      (error, stdout, stderr) => done({ code: (error?.code as number) ?? 0, stdout, stderr }));
    if (stdin !== undefined) child.stdin?.end(stdin);
  });

  it('Agent 在管道中离线发现能力、读取 JSON 结果与错误，在连接前收到参数错误', { timeout: 30000 }, async () => {
    const [definition, list, invalid, flag, retired] = await Promise.all([
      run(['schema', 'power', 'set']), run(['device', 'list']),
      run(['power', 'set', '--input', '-'], '{"host":"localhost","state":"typo"}'),
      run(['device', 'remove', '--name', 'bench', '--host', 'ignored']),
      run(['hardware', 'power', 'status']),
    ]);
    expect(definition.code).toBe(0);
    expect(JSON.parse(definition.stdout).inputSchema.properties.state.enum).toEqual(['on', 'off']);
    expect(list.stdout.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(list.stdout).devices).toEqual([]);
    expect(invalid.code).toBe(2);
    expect(JSON.parse(invalid.stdout).error.data.issues[0].path).toEqual(['state']);
    expect(invalid.stderr).toBe('');
    expect(JSON.parse(flag.stdout).error.data.flag).toBe('--host');
    expect(JSON.parse(retired.stdout).error.code).toBe('UNKNOWN_COMMAND');
  });

  it('只给分组名显示子命令并以 0 退出；help 与 --help 等价；拼写错误给出建议', { timeout: 60000 }, async () => {
    const group = await run(['serial']);
    expect(group.code).toBe(0);
    expect(group.stdout).toMatch(/^  exec\s/m);

    const viaHelp = await run(['help', 'serial', 'exec']);
    const viaFlag = await run(['serial', 'exec', '--help']);
    expect(viaHelp.code).toBe(0);
    expect(viaHelp.stdout).toBe(viaFlag.stdout);
    expect(viaHelp.stdout).toContain('--expect');

    const typo = await run(['serial', 'exc', '--port', 'COM3']);
    expect(typo.code).toBe(2);
    expect(JSON.parse(typo.stdout).error.data.suggestions).toContain('serial exec');

    const unknown = await run(['help', 'nosuch']);
    expect(unknown.code).toBe(2);
  });

  it('device 统一查看与选择设备，旧命令返回未知命令', { timeout: 60000 }, async () => {
    const saved = { name: 'office', deviceId: FIXTURE_DEVICE_ID, cloud: 'fixture', token: 'fixture-device-key' };
    await writeFile(join(dir, 'cli-servers.json'), JSON.stringify({ version: 1, servers: [saved], clouds: [{ name: 'fixture', official: true }] }));
    const chosen = await run(['device', 'select', '--name', 'office', '--json']);
    expect(chosen.code).toBe(0);
    const [local, cloud, legacy, daemon] = await Promise.all([
      run(['device', 'list', '--json']), run(['device', 'list', '--cloud', 'fixture', '--json']),
      run(['server', 'list', '--json']), run(['connection', 'status', '--json']),
    ]);
    for (const result of [local, cloud, daemon]) {
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain(saved.token);
    }
    expect(JSON.parse(local.stdout)).toMatchObject({ default: 'office', devices: [{ name: 'office', hasToken: true }] });
    expect(JSON.parse(cloud.stdout)).toMatchObject({ guest: true, devices: [{ deviceId: FIXTURE_DEVICE_ID }] });
    expect(legacy.code).toBe(2);
    expect(JSON.parse(legacy.stdout).error.code).toBe('UNKNOWN_COMMAND');
    expect(JSON.parse(daemon.stdout)).toEqual({ running: false });
  });

  it('device connect 按邀请开关选择接入流程', { timeout: 30000 }, async () => {
    const [invite, account, conflict] = await Promise.all([
      run(['device', 'connect', '--invite-stdin', '--json'], 'invalid-invitation'),
      run(['device', 'connect', '--json']),
      run(['device', 'connect', '--invite-stdin', '--device-name', 'office', '--json']),
    ]);
    expect(invite.code).toBe(2);
    expect(JSON.parse(invite.stdout).error.code).toBe('INVITE_INVALID');
    expect(account.code).toBe(2);
    expect(JSON.parse(account.stdout).error.message).toContain('--cloud');
    expect(conflict.code).toBe(2);
    expect(JSON.parse(conflict.stdout).error.message).toContain('--device-name');
  });

  it('device status 按需读取健康、权限与传输目录', { timeout: 30000 }, async () => {
    const health = { sessions: [], leases: [] };
    const permissions = { host: true, video: false };
    const transferRoots = { hostRoots: ['/fixture'], sshRoots: [] };
    const detailedMethods: string[] = [];
    fixture = await startRpcFixture({
      deviceId: FIXTURE_DEVICE_ID,
      methods: {
        'system.health': () => { detailedMethods.push('health'); return health; },
        'config.permissions.get': () => { detailedMethods.push('permissions'); return { permissions }; },
        'config.files.get': () => { detailedMethods.push('files'); return { files: transferRoots }; },
      },
    });
    bridge = await startCloudDeviceFixture(dir, fixture.url);
    await writeFile(join(dir, 'cli-servers.json'), JSON.stringify(bridge.config));
    const basic = await run(['device', 'status', '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(basic.code, basic.stderr).toBe(0);
    expect(JSON.parse(basic.stdout)).toMatchObject({ deviceId: FIXTURE_DEVICE_ID, transport: 'relay' });
    expect(detailedMethods).toEqual([]);
    const detailed = await run(['device', 'status', '--device', FIXTURE_DEVICE_ID, '--detail', '--json']);
    expect(detailed.code, detailed.stderr).toBe(0);
    expect(JSON.parse(detailed.stdout)).toMatchObject({ deviceId: FIXTURE_DEVICE_ID, health, permissions, transferRoots });
    expect(detailedMethods.sort()).toEqual(['files', 'health', 'permissions']);
  });

  it('布尔开关是无值开关：--answer-cursor-query 发送 true，--no-… 发送 false，二者互斥', { timeout: 60000 }, async () => {
    fixture = await startRpcFixture({
      deviceId: FIXTURE_DEVICE_ID,
      methods: { 'session.open': params => { opened.push(params); return { sessionId: '11111111-1111-4111-8111-111111111111', status: 'connected' }; } },
    });
    bridge = await startCloudDeviceFixture(dir, fixture.url);
    await writeFile(join(dir, 'cli-servers.json'), JSON.stringify(bridge.config));
    const on = await run(['serial', 'connect', '--port', 'COM3', '--baud-rate', '115200', '--answer-cursor-query', '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(on.code).toBe(0);
    const off = await run(['serial', 'connect', '--port', 'COM3', '--baud-rate', '115200', '--no-answer-cursor-query', '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(off.code).toBe(0);
    expect(opened).toEqual([
      { port: 'COM3', baudRate: 115200, answerCursorQuery: true },
      { port: 'COM3', baudRate: 115200, answerCursorQuery: false },
    ]);

    const both = await run(['serial', 'connect', '--port', 'COM3', '--answer-cursor-query', '--no-answer-cursor-query', '--device', FIXTURE_DEVICE_ID]);
    expect(both.code).toBe(2);
    expect(JSON.parse(both.stdout).error.message).toContain('不能同时使用 --answer-cursor-query 和 --no-answer-cursor-query');
    const unsupported = await run(['serial', 'list', '--no-clean-output', '--device', FIXTURE_DEVICE_ID]);
    expect(unsupported.code).toBe(2);
    expect(opened).toHaveLength(2);
  });
});
