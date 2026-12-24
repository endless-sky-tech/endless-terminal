#!/usr/bin/env node
import { createHash } from 'node:crypto';
import type { BoardImage } from '../common/device/computer.js';
import { dirname } from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { readFile } from 'node:fs/promises';
import { commands, paramSpec, numericParams, booleanParams, flagName } from './commands.js';
import { commandDocs, helpFor, isCommandGroup, knownCommands, optionNames, outputMode, suggestCommands } from './help.js';
import { DeviceClient, CliError, operationBudget } from './client.js';
import { configPath, deviceCommand, resolveClient, shutdownCloudRuntime } from './servers.js';
import { cloudCommand } from './cloud.js';
import { artifactPath, saveFile, presentResult, operationFailed } from './output.js';
import { desktopCaptureResult, desktopInputResult } from '../common/device/desktop.js';
import { deviceMethod } from '../common/device/methods.js';
import { RemoteStream } from './streams.js';
import { cliVersion, standalone } from './runtime.js';

const version = cliVersion();
const wechatFlags: ParseArgsOptionsConfig = {
  'terminal-port': { type: 'string' },
  'orca-bot': { type: 'string' },
  'orca-command': { type: 'string' },
  'orca-home-chat': { type: 'boolean' },
  'local-webhook-port': { type: 'string' },
};
const globals: ParseArgsOptionsConfig = {
  'notify-port': { type: 'string' }, 'require-frame': { type: 'boolean' },
  days: { type: 'string' }, 'max-mib': { type: 'string' }, apply: { type: 'boolean' },
  name: { type: 'string' },
  help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'V' },
  json: { type: 'boolean' }, full: { type: 'boolean' }, url: { type: 'string' },
  'token-prompt': { type: 'boolean' }, 'token-stdin': { type: 'boolean' }, 'invite-stdin': { type: 'boolean' },
  'token-env': { type: 'string' }, 'request-timeout-ms': { type: 'string' },
  'ssh-password-env': { type: 'string' }, 'ssh-private-key-file': { type: 'string' },
  input: { type: 'string' }, 'data-file': { type: 'string' }, 'binary-file': { type: 'string' }, output: { type: 'string' },
  client: { type: 'string' }, 'duration-ms': { type: 'string' },
  cloud: { type: 'string' }, official: { type: 'boolean' }, device: { type: 'string' }, as: { type: 'string' }, transport: { type: 'string' }, 'stun-server': { type: 'string' },
  'pairing-code': { type: 'string' },
  'device-name': { type: 'string' },
  limit: { type: 'string' }, detail: { type: 'boolean' }, check: { type: 'boolean' }, to: { type: 'string' },
};
const paramNames = [...new Set(commands.flatMap(item => item.params))];
// 布尔参数是开关（--flag / --no-flag），其余参数带值。
const options: ParseArgsOptionsConfig = {
  ...globals,
  ...wechatFlags,
  ...Object.fromEntries(paramNames.flatMap((name): Array<[string, { type: 'boolean' | 'string' }]> => booleanParams.has(name)
    ? [[flagName(name), { type: 'boolean' }], [`no-${flagName(name)}`, { type: 'boolean' }]]
    : [[flagName(name), { type: 'string' }]])),
};
let json = !process.stdout.isTTY || process.argv.includes('--json');
let byteOutput = process.argv.includes('--raw');
let updateNotice: Promise<void> | undefined;

function normalizeNumericArgs(args: string[]): string[] {
  const numericFlags = new Set([...numericParams, 'durationMs', 'requestTimeoutMs'].map(name => `--${flagName(name)}`));
  const normalized: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (numericFlags.has(args[i]) && /^-(?:\d|\.\d)/.test(args[i + 1] ?? '')) {
      normalized.push(`${args[i]}=${args[++i]}`);
    } else normalized.push(args[i]);
  }
  return normalized;
}

async function binaryInputFile(path: string): Promise<Buffer> {
  if (path !== '-') return readFile(path);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function inputFile(path: string): Promise<string> {
  return (await binaryInputFile(path)).toString('utf8').replace(/^\uFEFF/, '');
}

function numberArgument(value: unknown, name: string): number {
  const number = Number(value);
  if (!String(value).trim() || !Number.isFinite(number)) throw new CliError('INVALID_ARGUMENT', `${name} 必须是数字。`, 2);
  return number;
}

function buildDesktopAction(input: Record<string, unknown>) {
  const { captureId, x, y, button, ticks } = input;
  if ([captureId, x, y, button, ticks].every(value => value === undefined)) return;
  const action = input.action as { kind?: string; captureId?: string } | undefined;
  if ((action?.kind === 'type' || action?.kind === 'key') && !action.captureId &&
      [x, y, button, ticks].every(value => value === undefined)) {
    input.action = { ...action, captureId };
    delete input.captureId;
    return;
  }
  if (input.action !== undefined) throw new CliError('INVALID_ARGUMENT', 'Use either --action or the coordinate options.', 2);
  if (ticks !== undefined && button !== undefined) throw new CliError('INVALID_ARGUMENT', 'Use --button for clicks and --ticks for scrolling.', 2);
  input.action = { captureId, x, y, ...(ticks === undefined ? { kind: 'click', button } : { kind: 'scroll', ticks }) };
  for (const key of ['captureId', 'x', 'y', 'button', 'ticks']) delete input[key];
}

async function saveDesktopImage(client: DeviceClient, handle: ReturnType<typeof desktopCaptureResult.parse> | BoardImage, timeout: number, output?: string) {
  const { capture } = handle;
  const stream = new RemoteStream(client, handle);
  const timer = setTimeout(() => stream.destroy(new CliError('REQUEST_TIMEOUT', 'Downloading the desktop image timed out.', 3)), timeout);
  const data = Buffer.alloc(capture.size);
  let size = 0;
  try {
    for await (const chunk of stream) {
      if (size + chunk.length > capture.size) throw new CliError('IMAGE_SIZE_MISMATCH', 'The desktop image exceeds its declared size.', 1);
      size += chunk.copy(data, size);
    }
    if (size !== capture.size) throw new CliError('IMAGE_SIZE_MISMATCH', 'The desktop image does not match its declared size.', 1);
  } finally {
    clearTimeout(timer);
    stream.destroy();
  }
  if ('sha256' in capture && createHash('sha256').update(data).digest('hex') !== capture.sha256)
    throw new CliError('IMAGE_HASH_MISMATCH', '采集画面校验失败。', 1);
  const filePath = await saveFile(String(output ?? artifactPath(capture.mimeType === 'image/png' ? 'png' : 'jpg')), data);
  return { capture, filePath };
}

/** 未知命令时区分“拼错”和“参数值忘加引号”：--data ee b1 11 会把 b1 11 当成位置参数拼进命令名。 */
function unknownCommandMessage(positionals: string[]): string {
  const known = new Set(knownCommands());
  for (let length = positionals.length; length > 0; length--) {
    const prefix = positionals.slice(0, length).join(' ');
    if (!known.has(prefix)) continue;
    const extra = positionals.slice(length);
    if (extra.length > 0) {
      return `命令 ${prefix} 不接受多余的位置参数 ${extra.join(' ')}；若参数值含空格（如 --data 的载荷），请把整个值用引号括起来。`;
    }
  }
  const suggestions = suggestCommands(positionals.join(' '));
  return `未知命令 ${positionals.join(' ')}；${suggestions.length ? `你是不是想输入：${suggestions.join('、')}？` : ''}使用 endlesst-cli --help 查看帮助。`;
}

async function main(): Promise<void> {
  if (process.argv[2] === '__update-cleanup') {
    const { cleanupUpdateBackup } = await import('./update.js');
    await cleanupUpdateBackup(process.argv[3] ?? '', process.argv[4] ?? ''); return;
  }
  if (process.argv[2] === '__connection-worker') {
    const { runDaemon } = await import('./daemon.js');
    const entries = process.argv.slice(3);
    if (entries.length === 0) throw new CliError('INVALID_ARGUMENT', 'The connection worker requires at least one device.', 2);
    return runDaemon(entries);
  }
  let parsed;
  try { parsed = parseArgs({ args: normalizeNumericArgs(process.argv.slice(2)), options, allowPositionals: true }); } catch (err) { throw new CliError('INVALID_ARGUMENT', (err as Error).message, 2); }
  const { values, positionals } = parsed;
  const outputFile = typeof values.output === 'string' ? values.output : undefined;
  const command = positionals.join(' ');
  if (values.version) { console.log(version); return; }
  if (positionals[0] === 'schema' && !values.help) {
    json = true;
    const flag = Object.keys(values).find(key => key !== 'json');
    if (flag) throw new CliError('INVALID_ARGUMENT', `schema does not accept --${flag}.`, 2);
    const { describePath } = await import('./schema.js');
    const target = positionals.slice(1);
    const result = describePath(target.join(' '));
    if (!result) throw new CliError('UNKNOWN_COMMAND', unknownCommandMessage(target), 2, { suggestions: suggestCommands(target.join(' ')) });
    console.log(JSON.stringify(result)); return;
  }
  // help <命令|专题> 与 <命令> --help 等价；无命令时显示总览。
  if (positionals[0] === 'help' && !values.help) {
    const query = positionals.slice(1).join(' ');
    const text = helpFor(query);
    if (text === undefined) throw new CliError('UNKNOWN_COMMAND', unknownCommandMessage(positionals.slice(1)), 2);
    console.log(text); return;
  }
  if (values.help || !command) {
    const text = helpFor(command);
    if (text === undefined) throw new CliError('UNKNOWN_COMMAND', unknownCommandMessage(positionals), 2);
    console.log(text); return;
  }
  const item = commandDocs().find(entry => entry.command === command);
  if (!item && isCommandGroup(command)) {
    if (Object.keys(values).length) throw new CliError('COMMAND_REQUIRED', `Select an operation with endlesst-cli schema ${command}.`, 2, { command });
    console.log(helpFor(command)); return;
  }
  if (!item) throw new CliError('UNKNOWN_COMMAND', unknownCommandMessage(positionals), 2, { suggestions: suggestCommands(command) });
  const validFlags = new Set(optionNames(item));
  const invalid = Object.keys(values).find(key => !validFlags.has('--' + key));
  if (invalid) throw new CliError('INVALID_ARGUMENT', `${command} does not accept --${invalid}.`, 2, { command, flag: '--' + invalid });
  const mode = outputMode(command);
  if (mode === 'ndjson') json = true;
  byteOutput = values.raw === true || mode === 'terminal';
  const spec = commands.find(entry => entry.command === command);
  if (command.startsWith('bench ') || command.startsWith('access ')) {
    for (const flag of item.flags) if (flag.required && !values[flag.flag.slice(2)])
      throw new CliError('INVALID_ARGUMENT', '需要 ' + flag.flag, 2);
  }
  if (command.startsWith('bench ')) {
    if (command === 'bench check') {
      const { checkBench } = await import('./bench-check.js');
      const result = await checkBench(values);
      print(result);
      if (result.status !== 'passed') process.exitCode = 1;
      return;
    }
    const { readRun, compareRuns, collectRun, saveRun, pruneRuns } = await import('./bench.js');
    if (command === 'bench compare') {
      print(compareRuns(await readRun(String(values.input)), await readRun(String(values.to)), values.pattern as string | undefined)); return;
    }
    if (command === 'bench prune') {
      print(await pruneRuns(String(values.output), Number(values.days), Number(values['max-mib']), values.apply === true)); return;
    }
    const client = await resolveClient(values);
    try {
      if (command === 'bench view') {
        const { startBenchView } = await import('./bench-view.js');
        const viewer = await startBenchView(client, String(values.id), values.input ? await readRun(String(values.input)) : undefined);
        try {
          print({ url: viewer.url });
          await new Promise<void>(resolve => {
            const stop = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); resolve(); };
            process.once('SIGINT', stop); process.once('SIGTERM', stop);
          });
        } finally { viewer.close(); }
      } else if (command === 'bench capture') {
        const previous = values.input ? await readRun(String(values.input)) : undefined;
        print(await saveRun(String(values.output), await collectRun(client, String(values.id), previous)));
      } else {
        print(await client.call('bench.control', { targetId: values.id, action: positionals[1],
          durationMs: values['duration-ms'] ? Number(values['duration-ms']) : undefined }));
      }
    } finally { await client.dispose(); }
    return;
  }
  if (command.startsWith('access ')) {
    const { localAdmin } = await import('./direct.js');
    const { inviteParams } = await import('../common/device-access.js');
    const client = await localAdmin();
    try {
      if (command === 'access takeover' || command === 'access release') print(await client.call('bench.control', {
        targetId: values.id, action: positionals[1], durationMs: values['duration-ms'] ? Number(values['duration-ms']) : undefined }));
      else if (command === 'access list') print(await client.call('access.clients.list'));
      else if (command === 'access profiles') print(await client.call('config.targets.list'));
      else if (command === 'access revoke') print(await client.call('access.revoke', { id: values.name }));
      else {
        if (!values.input) throw new CliError('INVALID_ARGUMENT', '需要 --input。', 2);
        const params = JSON.parse(await inputFile(String(values.input)));
        if (command === 'access configure') print(await client.call('config.targets.save', params));
        else {
          const parsed = inviteParams.safeParse(params);
          if (!parsed.success || !parsed.data.policy) throw new CliError('INVALID_ARGUMENT', '需要明确的授权范围和期限。', 2);
          const result = await client.call<{ invitation: string }>('access.invite.create', parsed.data);
          if (process.argv.includes('--json')) print(result);
          else console.log(result.invitation);
        }
      }
    } finally { await client.dispose(); }
    return;
  }
  if (!spec && !command.startsWith('device ') && command !== 'update' && mode === 'json') checkForUpdate();
  if (command === 'wechat relay') {
    const { wechatRelayCommand } = await import('./wechat-relay.js');
    await wechatRelayCommand(values, print); return;
  }
  if (command === 'update') {
    const { updateCommand } = await import('./update.js');
    print(await updateCommand(values, version)); return;
  }
  if (command === 'skill install') {
    const { installSkill } = await import('./skill.js');
    print(await installSkill(String(values.client ?? 'all'))); return;
  }
  if (command === 'completion bash') {
    const { completionScript } = await import('./completion.js');
    process.stdout.write(completionScript('bash')); return;
  }
  if (command.startsWith('connection ')) {
    const { daemonCommand } = await import('./daemon.js');
    print(await daemonCommand(command, values)); return;
  }
  if (command.startsWith('cloud ') || command === 'device connect' || (command === 'device list' && values.cloud !== undefined)) {
    print(await cloudCommand(command, { ...values, json })); return;
  }
  if (['device list', 'device select', 'device remove', 'device set-key', 'device status', 'device audit'].includes(command)) {
    print(await deviceCommand(command, values)); return;
  }
  const allowed = new Set(spec?.params ?? ['port']);
  if ([values.input, values['data-file'], values['binary-file'], values['stdin-file'], values['ssh-private-key-file']].filter(value => value === '-').length > 1) throw new CliError('INVALID_ARGUMENT', 'stdin can only supply one input.', 2);
  if (values['binary-file'] !== undefined && (!['serial write', 'serial exec'].includes(command) || values['data-file'] !== undefined || values.encoding !== undefined)) throw new CliError('INVALID_ARGUMENT', '--binary-file 仅用于 serial write/exec，且不能同时指定 --data-file 或 --encoding。', 2);
  let input: Record<string, unknown> = {};
  if (values.input) {
    try {
      const data = JSON.parse(await inputFile(String(values.input)));
      if (data && typeof data === 'object' && !Array.isArray(data)) input = data;
      else throw new Error('JSON 输入必须为对象。');
    } catch (err) { throw new CliError('INVALID_INPUT', `无法读取 JSON 输入：${(err as Error).message}`, 2); }
  }
  if (values['binary-file'] !== undefined && input.encoding !== undefined) throw new CliError('INVALID_ARGUMENT', '--binary-file 自动使用 base64，不接受显式 encoding。', 2);
  for (const name of allowed) {
    const value = values[flagName(name)];
    if (value === undefined) continue;
    try {
      const type = paramSpec(command, name).type;
      input[name] = type === 'number' ? numberArgument(value, name)
        : type === 'json' ? JSON.parse(String(value))
        : type === 'list' ? String(value).startsWith('[') ? JSON.parse(String(value)) : String(value).split(',')
        : value;
    } catch (err) { throw new CliError('INVALID_ARGUMENT', `参数 ${name} 无效：${(err as Error).message}`, 2); }
  }
  for (const name of booleanParams) {
    if (!values[`no-${flagName(name)}`]) continue;
    if (values[flagName(name)]) throw new CliError('INVALID_ARGUMENT', `不能同时使用 --${flagName(name)} 和 --no-${flagName(name)}。`, 2);
    input[name] = false;
  }
  if (values['data-file']) {
    const key = command === 'serial write' ? 'data' : ['serial exec', 'ssh exec', 'host exec'].includes(command) ? 'command' : ['hid keyboard type', 'computer type'].includes(command) ? 'text' : undefined;
    if (!key || input[key] !== undefined) throw new CliError('INVALID_ARGUMENT', '--data-file 仅用于 write、exec、keyboard type，且不能重复提供文本。', 2);
    input[key] = await inputFile(String(values['data-file']));
  }
  if (input.stdinFile === '-' && [values.input, values['data-file'], values['ssh-private-key-file']].includes('-')) {
    throw new CliError('INVALID_ARGUMENT', 'stdin can only supply one input.', 2);
  }
  if (values['binary-file'] !== undefined) {
    const key = command === 'serial write' ? 'data' : 'command';
    if (input[key] !== undefined) throw new CliError('INVALID_ARGUMENT', '--binary-file 不能与其他载荷同时提供。', 2);
    try { input[key] = (await binaryInputFile(String(values['binary-file']))).toString('base64'); }
    catch (err) { throw new CliError('INVALID_INPUT', `无法读取二进制输入：${(err as Error).message}`, 2); }
    input.encoding = 'base64';
  }
  if (values['ssh-password-env'] !== undefined || values['ssh-private-key-file'] !== undefined) {
    if (!['ssh exec', 'ssh shell', 'ssh upload', 'ssh download'].includes(command)) throw new CliError('INVALID_ARGUMENT', 'SSH credentials require an SSH command.', 2);
    if (input.auth !== undefined || (values['ssh-password-env'] !== undefined && values['ssh-private-key-file'] !== undefined)) {
      throw new CliError('INVALID_ARGUMENT', 'SSH 认证方式只能指定一种。', 2);
    }
    if (values['ssh-password-env'] !== undefined) {
      const variable = String(values['ssh-password-env']);
      const password = process.env[variable];
      if (!password) throw new CliError('INVALID_ARGUMENT', `环境变量 ${variable} 未设置 SSH 密码。`, 2);
      input.auth = { password };
    } else {
      input.auth = { privateKey: await inputFile(String(values['ssh-private-key-file'])) };
    }
  }
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new CliError('INVALID_ARGUMENT', `${command} 不支持参数 ${key}。`, 2);
  const { payloadSchema } = await import('./schema.js');
  const checked = payloadSchema(item)!.safeParse(input);
  if (!checked.success) {
    const issues = checked.error.issues.map(issue => ({ path: issue.path, message: issue.message }));
    const message = issues.map(({ path: [field, ...nested], message }) =>
      `${['--' + flagName(String(field)), ...nested].join('.')} ${message}`).join(', ');
    const oversized = ['serial write', 'serial exec'].includes(command) && checked.error.issues.some(issue =>
      issue.code === 'too_big' && ['data', 'command'].includes(String(issue.path[0])));
    throw new CliError(oversized ? 'PAYLOAD_TOO_LARGE' : 'INVALID_ARGUMENT', message, 2, { command, issues });
  }
  byteOutput ||= input.raw === true;
  if (input.raw && values.json) throw new CliError('INVALID_ARGUMENT', '--raw cannot be combined with --json.', 2);
  if (command === 'desktop input') {
    buildDesktopAction(input);
    if (values.output && input.afterCapture !== true) throw new CliError('INVALID_ARGUMENT', '--output requires --after-capture for desktop input.', 2);
  }
  // 在请求中明示后台模式，让旧版 Terminal 拒绝未知字段，避免意外调用其前台默认路径。
  if (command === 'desktop input' || (input.target === 'host' && allowed.has('delivery') &&
      !(command === 'computer click' && (input.ref || input.text)))) input.delivery ??= 'background';
  if (command === 'computer batch' && input.target === 'host') input.engine ??= 'cua';
  const computerMethod = spec?.method.startsWith('computer.') ? deviceMethod(spec.method) : undefined;
  if (computerMethod && !computerMethod.params.safeParse(input).success)
    throw new CliError('INVALID_ARGUMENT', '目标和参数组合无效，请查看 ' + command + ' --help。', 2);
  if (command === 'computer wait' && !input.frameId && outputFile)
    throw new CliError('INVALID_ARGUMENT', '文字或模板等待返回快照，请用 computer capture 保存图片。', 2);
  if (computerMethod && outputFile && !['computer capture','computer wait'].includes(command) && input.afterCapture !== true)
    throw new CliError('INVALID_ARGUMENT', '输入命令使用 --output 需要 --after-capture。', 2);
  const desktopMethod = spec?.method.startsWith('desktop.') ? deviceMethod(spec.method) : undefined;
  if (desktopMethod) {
    const parsedInput = desktopMethod.params.safeParse(input);
    if (!parsedInput.success) {
      const issues = parsedInput.error.issues.map(issue => {
        const [field, ...path] = issue.path;
        const label = field === undefined ? command : [`--${flagName(String(field))}`, ...path].join('.');
        return `${label} (${issue.message})`;
      });
      throw new CliError('INVALID_ARGUMENT', `Invalid desktop arguments: ${issues.join('; ')}`, 2);
    }
  }
  const client = await resolveClient(values);
  if (client.transport !== 'direct' && !byteOutput && mode === 'json') checkForUpdate();
  try {
    if (command === 'host exec' || command === 'ssh exec') {
      const { execute } = await import('./execute.js');
      const result = await execute(client, command.startsWith('host') ? 'host' : 'ssh', input, values['request-timeout-ms'] === undefined ? 30000 : numberArgument(values['request-timeout-ms'], 'request-timeout-ms'));
      if (!input.raw) print(await presentResult(result, values.full === true));
      if (result.state !== 'running' && result.state !== 'succeeded') process.exitCode = 1;
      return;
    }
    if (/^(host|ssh) (upload|download)$/.test(command)) {
      const { transferFile } = await import('./files.js');
      print(await transferFile(client, command.startsWith('host ') ? 'host' : 'ssh', command.endsWith(' upload') ? 'put' : 'get', input, value => process.stderr.write(`${JSON.stringify({ event: 'file.progress', ...value })}\n`))); return;
    }
    if (command === 'tcp forward') {
      client.setRelayBudget(input.maxRelayBytes as number | undefined);
      if (!Number.isInteger(input.local) || Number(input.local) < 1 || Number(input.local) > 65535 || typeof input.target !== 'string') throw new CliError('INVALID_ARGUMENT', 'tcp forward requires --local <port> and --target <host:port>.', 2);
      if (input.maxConnections !== undefined && (!Number.isInteger(input.maxConnections) || Number(input.maxConnections) < 1 || Number(input.maxConnections) > 128)) throw new CliError('INVALID_ARGUMENT', 'max-connections must be between 1 and 128.', 2);
      const { startForward } = await import('./forward.js');
      const forward = await startForward(client, { local: Number(input.local), targetAddress: input.target, listenHost: input.listenHost as string | undefined, maxConnections: input.maxConnections as number | undefined });
      print({ listening: forward.address, target: input.target, transport: client.transport });
      try { await new Promise<void>(resolve => { const stop = () => { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); resolve(); }; process.once('SIGINT', stop); process.once('SIGTERM', stop); void forward.done.then(stop); }); }
      finally { await forward.close(); print(forward.stats()); }
      return;
    }
    if (command === 'media play') {
      const { mediaPlay } = await import('./media-viewer.js');
      await mediaPlay(client, input); return;
    }
    if (command === 'serial watch') {
      if (typeof input.port !== 'string' || !input.port) throw new CliError('INVALID_ARGUMENT', 'watch 需要 --port。', 2);
      const duration = values['duration-ms'] === undefined ? undefined : numberArgument(values['duration-ms'], 'duration-ms');
      if (duration !== undefined && (!Number.isSafeInteger(duration) || duration <= 0 || duration > 2_147_000_000)) throw new CliError('INVALID_ARGUMENT', 'duration-ms 必须是有效的正整数。', 2);
      await watch(client, input.port, duration); return;
    }
    if (command === 'ssh shell' || command === 'host shell' || command === 'telnet shell' || command === 'session attach') {
      input.rows ??= process.stdout.rows ?? 24;
      input.cols ??= process.stdout.columns ?? 80;
      await client.shell(input, data => process.stdout.write(data), command === 'host shell' ? 'host' : command === 'telnet shell' ? 'telnet' : 'ssh');
      return;
    }
    const commandSpec = spec!;
    if (commandSpec.method === 'session.list') await client.requireCapabilities(['session.list']);
    let sessionPort: string | undefined;
    if (commandSpec.session) {
      const port = input.port;
      if (typeof port !== 'string' || !port) throw new CliError('INVALID_ARGUMENT', `${command} 需要 --port。`, 2);
      sessionPort = port;
      // --port 只用于解析 session；canonical 方法只接受 sessionId。
      delete input.port;
      input.sessionId = await client.resolveSession(port, commandSpec.session);
    }
    const timeout = values['request-timeout-ms'] === undefined ? operationBudget(commandSpec.method, input) : numberArgument(values['request-timeout-ms'], 'request-timeout-ms');
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_000_000) throw new CliError('INVALID_ARGUMENT', 'RPC 期限必须是有效的正整数。', 2);
    let result: unknown;
    try {
      result = await client.call(commandSpec.method, input, timeout);
    } catch (error) {
      if (computerMethod && error instanceof CliError && error.code === 'METHOD_NOT_FOUND')
        throw new CliError('INCOMPATIBLE_SERVER', '该 Terminal 未提供 ' + computerMethod.name + '，请检查版本及授权。', 3, error.data);
      if (desktopMethod && error instanceof CliError && error.code === 'METHOD_NOT_FOUND') {
        throw new CliError('INCOMPATIBLE_SERVER', `The target does not provide ${desktopMethod.name}. Use a Windows Terminal build with desktop control and check its methods with endlesst-cli device status.`, 3, error.data);
      }
      throw error;
    }
    if (commandSpec.method === 'session.open' && typeof input.port === 'string') {
      const opened = result as { sessionId?: unknown };
      if (typeof opened.sessionId === 'string') client.rememberSession(input.port, opened.sessionId);
    }
    if (commandSpec.method === 'session.close' && sessionPort) client.forgetSession(sessionPort);
    if (commandSpec.method === 'video.capture') {
      const capture = (result as { capture: { captureId: string; mimeType: string; dataBase64?: unknown } }).capture;
      if (typeof capture.dataBase64 !== 'string') throw new CliError('IMAGE_DATA_MISSING', '服务未返回视频帧数据。', 1);
      const data = Buffer.from(capture.dataBase64, 'base64');
      const path = await saveFile(String(values.output ?? artifactPath(capture.mimeType === 'image/png' ? 'png' : 'jpg')), data);
      const { dataBase64: _dataBase64, ...metadata } = capture as unknown as Record<string, unknown>;
      result = { capture: metadata, filePath: path };
    }
    if (computerMethod && command !== 'computer list') {
      const view = computerMethod.result.parse(result) as Record<string, unknown>;
      const { streamId, chunkBytes, window, capture, ...outcome } = view;
      result = { target: input.target, ...outcome };
      if (streamId) {
        try {
          const saved = await saveDesktopImage(client, view as BoardImage, timeout, outputFile);
          result = { target: input.target, ...outcome, frameId: saved.capture.captureId, ...saved };
        } catch (error) {
          if (!outcome.applied) throw error;
          const failure = error instanceof CliError ? error : new CliError('LOCAL_ERROR', (error as Error).message, 1);
          result = { target: input.target, ...outcome, captureError: { code: failure.code, message: failure.message } };
          process.exitCode = failure.exitCode;
        }
      }
      if (outcome.captureError || outcome.matched === false || outcome.stopped === true) process.exitCode ||= 1;
    }
    if (commandSpec.method === 'desktop.capture') {
      result = await saveDesktopImage(client, desktopCaptureResult.parse(result), timeout, outputFile);
    }
    if (commandSpec.method === 'desktop.input') {
      const inputResult = desktopInputResult.parse(result);
      const { applied, applyMs, confirmation, captureError, effect } = inputResult;
      const outcome = { applied, applyMs, confirmation, effect };
      result = { ...outcome, captureError };
      if ('streamId' in inputResult) {
        try { result = { ...outcome, ...await saveDesktopImage(client, inputResult, timeout, outputFile) }; }
        catch (error) {
          const failure = error instanceof CliError ? error : new CliError('LOCAL_ERROR', (error as Error).message, 1);
          result = { ...outcome, captureError: { code: failure.code, message: failure.message } };
          process.exitCode = failure.exitCode;
        }
      }
      if (confirmation?.matched === false || captureError) process.exitCode ||= 1;
    }
    print(await presentResult(result, values.full === true));
    if (operationFailed(result)) process.exitCode = 1;
  } finally {
    // Cloud 通道资源收尾，避免 WS/ICE/监听器挂住事件循环。
    await client.dispose?.();
  }
}

function checkForUpdate(): void {
  if (standalone && process.env.ENDLESST_NO_UPDATE_CHECK !== '1') updateNotice = notifyCliUpdate(json);
}

function print(value: unknown): void { console.log(JSON.stringify(value, null, json ? undefined : 2)); }

async function notifyCliUpdate(machineReadable: boolean): Promise<void> {
  try {
    const { cliReleaseBase } = await import('./update.js');
    const { cliUpdateNotice } = await import('./update-notice.js');
    const notice = await cliUpdateNotice(version, cliReleaseBase(), dirname(configPath()), machineReadable);
    if (notice) console.error(machineReadable ? JSON.stringify(notice)
      : `endlesst-cli ${notice.latest} is available (installed ${notice.current}). Run ${notice.command} to update.`);
  } catch { /* 网络或缓存故障不影响业务命令。 */ }
}

async function watch(client: DeviceClient, port: string, duration?: number): Promise<void> {
  await client.watch(port, duration, event => console.log(JSON.stringify(event)));
}

main().catch(err => {
  const error = err instanceof CliError ? err : new CliError('LOCAL_ERROR', err instanceof Error ? err.message : String(err), 1);
  const failure = { ok: false, error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } };
  if (json && !byteOutput) print(failure);
  else console.error(json ? JSON.stringify(failure) : `endlesst-cli [${error.code}]: ${error.message}`);
  process.exitCode = error.exitCode;
}).finally(async () => {
  try { await shutdownCloudRuntime(); }
  catch (error) {
    console.error('P2P runtime cleanup failed:', error);
    process.exitCode = 1;
  }
  await updateNotice;
});
