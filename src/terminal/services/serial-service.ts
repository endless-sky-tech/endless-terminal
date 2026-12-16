import { DeviceError } from '../../common/device/protocol.js';
import type { AppConfigStore, SerialPortProfile } from '../config/store.js';
import { decodePayload, bytesToHex, type PayloadEncoding } from '../serial/payload.js';
import { tailLines, SerialCursorError } from '../serial/ring-buffer.js';
import type { SerialManager } from '../serial/manager.js';
import type { SerialSession } from '../serial/session.js';
import type { SerialPortInfo, SerialSource } from '../serial/types.js';
import type { SessionBroker, SessionRecord } from './session-broker.js';

const DEFAULT_PROMPT_PATTERN = '(?:=>|[#>$])\\s*$';
const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
type LineEnding = 'none' | 'lf' | 'cr' | 'crlf';

export interface SerialCursorEvidence {
  nextCursor: string;
  oldestCursor: string;
  overflow: boolean;
}

/** port.list、serial.* 和 terminal.exec 的领域实现；会话与 stream 归 SessionBroker 管理。 */
export class SerialService {
  constructor(
    private readonly manager: SerialManager,
    private readonly config: AppConfigStore,
    private readonly broker: SessionBroker,
  ) {}

  async listPorts(): Promise<{ ports: SerialPortInfo[] }> {
    return { ports: await this.manager.listPorts() };
  }

  async write(
    params: { sessionId: string; data: string; encoding?: string; lineEnding?: LineEnding },
    actor: string,
    signal?: AbortSignal,
  ): Promise<{ bytesWritten: number; status: string; txCursor: string; generation: number; lineEnding: LineEnding; lineEndingBytesHex: string }> {
    const { record } = this.requireSession(params.sessionId, actor, { write: true });
    const session = this.requireConnected(record);
    // write 默认不追加换行，保持原始字节语义；显式传 lineEnding 时按 exec 相同规则补齐。
    const lineEnding: LineEnding = params.lineEnding ?? 'none';
    const bytes = Buffer.concat([
      decodePayloadChecked(params.data, params.encoding),
      Buffer.from(applyLineEnding('', lineEnding), 'utf8'),
    ]);
    const bytesWritten = await session.writeBytes(bytes, signal);
    return {
      bytesWritten,
      status: 'ok',
      // 写入 ack：tx 事件已按字节计入会话缓冲，客户端可用该游标续读 tx 方向。
      txCursor: session.formatCursor(session.cursor()),
      generation: record.generation,
      lineEnding,
      lineEndingBytesHex: bytesToHex(Buffer.from(applyLineEnding('', lineEnding), 'utf8')),
    };
  }

  read(params: { sessionId: string; lines?: number; cursor?: string; source?: 'all' | 'rx' }, actor: string): { data: string; source: SerialSource } & SerialCursorEvidence {
    const { record } = this.requireSession(params.sessionId, actor);
    const session = this.requireConnected(record);
    const source: SerialSource = params.source ?? 'all';
    const result = session.readSince(this.parseCursor(session, params.cursor, source), source);
    return {
      ...this.evidence(session, result.cursor, result.overflow, source),
      source,
      data: tailLines(result.data, params.lines),
    };
  }

  async wait(
    params: { sessionId: string; pattern: string; cursor?: string; source?: 'all' | 'rx'; timeoutMs?: number },
    actor: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { record } = this.requireSession(params.sessionId, actor);
    const session = this.requireConnected(record);
    const source: SerialSource = params.source ?? 'all';
    const pattern = checkedPattern(params.pattern, 'pattern');
    // 省略 cursor 时从当前末尾开始等待：wait 的语义是等新数据，读历史用 read。
    const result = await session.waitFor(pattern, {
      cursor: this.parseCursor(session, params.cursor, source) ?? session.cursor(),
      timeoutMs: params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
      source,
      signal,
    });
    return {
      ...this.evidence(session, result.cursor, result.overflow, source),
      matched: result.matched,
      pattern: result.pattern,
      source,
      data: result.data,
      elapsedMs: result.elapsedMs,
      cancelled: result.cancelled === true,
    };
  }

  async exec(
    params: {
      sessionId: string;
      command: string;
      encoding?: string;
      expect?: string;
      timeoutMs?: number;
      lineEnding?: LineEnding;
      cleanOutput?: boolean;
      answerCursorQuery?: boolean;
    },
    actor: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const { record } = this.requireSession(params.sessionId, actor, { write: true });
    const session = this.requireConnected(record);
    const profile = await this.config.readSerialProfile(record.port);
    const lineEnding = params.lineEnding ?? profile?.defaultLineEnding ?? 'lf';
    const pattern = checkedPattern(params.expect ?? profile?.defaultPromptPattern ?? DEFAULT_PROMPT_PATTERN, 'expect');
    const cleanOutput = params.cleanOutput ?? profile?.cleanOutput ?? false;
    const encoding = params.encoding ?? 'utf8';
    // 光标查询自动应答是会话级开关：linenoise 等行编辑 shell 阻塞等待 ESC[6n 应答，无 GUI 终端时由服务端代答。
    if (params.answerCursorQuery !== undefined) session.answerCursorQuery = params.answerCursorQuery;
    const rxCursor = session.rxCursor();
    const lineEndingBytes = Buffer.from(applyLineEnding('', lineEnding), 'utf8');
    const sent = Buffer.concat([decodePayloadChecked(params.command, encoding), lineEndingBytes]);
    const bytesWritten = await session.writeBytes(sent, signal);
    const wait = await session.waitForRx(pattern, {
      cursor: rxCursor,
      timeoutMs: params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
      signal,
    });
    const rawData = wait.data;
    const cleanData = cleanSerialOutput(rawData);
    const echoCommand = encoding === 'utf8' && params.command ? params.command : undefined;
    const rawExchange = summarizeSerialExchange(rawData, echoCommand, pattern, false);
    const cleanExchange = summarizeSerialExchange(cleanData, echoCommand, pattern, true);

    return {
      ...this.evidence(session, wait.cursor, wait.overflow, 'rx'),
      source: 'rx',
      matched: wait.matched,
      cancelled: wait.cancelled === true,
      elapsedMs: wait.elapsedMs,
      port: session.config.port,
      generation: record.generation,
      command: params.command,
      encoding,
      lineEnding,
      lineEndingBytesHex: bytesToHex(lineEndingBytes),
      sentBytesHex: bytesToHex(sent),
      bytesWritten,
      cleanOutput,
      rawData,
      cleanData,
      data: cleanOutput ? cleanData : rawData,
      echo: cleanExchange.echo,
      rawOutput: rawExchange.output,
      output: cleanOutput ? cleanExchange.output : rawExchange.output,
      prompt: cleanExchange.prompt,
      pattern,
    };
  }

  requireSession(sessionId: string, actor: string, options: { write?: boolean } = {}): { record: SessionRecord; session: SerialSession } {
    const record = this.broker.getSession(sessionId);
    if (!record) throw new DeviceError('SESSION_NOT_FOUND', `session ${sessionId} 不存在。`, 404);
    if (options.write && !record.writers.has(actor)) {
      throw new DeviceError('FORBIDDEN', '请先通过 session.open 加入串口写入会话。', 403);
    }
    if (!options.write && !record.writers.has(actor) && !record.observers.has(actor)) {
      throw new DeviceError('FORBIDDEN', '请先通过 session.attach 获取只读观察权限。', 403);
    }
    return { record, session: this.requireConnected(record) };
  }

  private requireConnected(record: SessionRecord): SerialSession {
    const session = this.manager.getSession(record.port);
    if (!session) throw new DeviceError('SESSION_NOT_FOUND', `串口 ${record.port} 的会话不存在。`, 404);
    if (session.status !== 'connected') {
      throw new DeviceError('SESSION_DISCONNECTED', `串口 ${record.port} 已断开，请重新执行 session.open。`, 409);
    }
    return session;
  }

  private parseCursor(session: SerialSession, cursor: string | undefined, source: SerialSource): number | undefined {
    try {
      return session.parseCursor(cursor, source);
    } catch (error) {
      if (error instanceof SerialCursorError) throw new DeviceError('INVALID_CURSOR', error.message);
      throw error;
    }
  }

  private evidence(session: SerialSession, cursor: number, overflow: boolean, source: SerialSource): SerialCursorEvidence {
    const bufferSource = source === 'rx' ? 'rx' : 'all';
    return {
      nextCursor: session.formatCursor(cursor),
      oldestCursor: session.formatOldestCursor(bufferSource),
      overflow,
    };
  }
}

export function decodePayloadChecked(data: string, encoding?: string): Buffer {
  try {
    return decodePayload(data, encoding as PayloadEncoding | undefined);
  } catch (error) {
    throw new DeviceError('INVALID_ARGUMENT', (error as Error).message);
  }
}

export function checkedPattern(pattern: string, name: string): string {
  try {
    new RegExp(pattern);
  } catch {
    throw new DeviceError('INVALID_ARGUMENT', `${name} 不是有效的正则表达式。`);
  }
  return pattern;
}

export function applyLineEnding(data: string, lineEnding: LineEnding = 'lf'): string {
  switch (lineEnding) {
    case 'none': return data;
    case 'cr': return `${data}\r`;
    case 'crlf': return `${data}\r\n`;
    case 'lf':
    default: return `${data}\n`;
  }
}

export function cleanSerialOutput(data: string): string {
  return applyBackspaces(stripAnsi(data)).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function stripAnsi(data: string): string {
  return data.replace(
    // 去除 shell 常见的 CSI、OSC 及单字符 ESC 序列。
    /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g,
    '',
  );
}

function applyBackspaces(data: string): string {
  const output: string[] = [];
  for (const char of data) {
    if (char === '\b' || char === '\u007F') {
      output.pop();
      continue;
    }
    output.push(char);
  }
  return output.join('');
}

function summarizeSerialExchange(
  data: string,
  command: string | undefined,
  pattern: string,
  normalized: boolean,
): { echo?: string; output: string; prompt?: string } {
  const normalizedData = normalized ? data : data.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const withoutEcho = command === undefined ? { data: normalizedData, echo: undefined } : stripCommandEcho(normalizedData, command);
  const prompt = splitTrailingPrompt(withoutEcho.data, pattern);
  return {
    echo: withoutEcho.echo,
    output: prompt.output,
    prompt: prompt.prompt,
  };
}

function stripCommandEcho(data: string, command: string): { data: string; echo?: string } {
  const normalizedCommand = command.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = data.split('\n');
  if (lines[0]?.trimEnd() === normalizedCommand) {
    return {
      echo: lines[0],
      data: lines.slice(1).join('\n'),
    };
  }
  if (data.startsWith(normalizedCommand)) {
    const rest = data.slice(normalizedCommand.length);
    if (rest.startsWith('\n')) {
      return { echo: normalizedCommand, data: rest.slice(1) };
    }
  }
  return { data };
}

function splitTrailingPrompt(data: string, pattern: string): { output: string; prompt?: string } {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, 'g');
  } catch {
    return { output: data };
  }

  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(data)) !== null) {
    lastMatch = match;
    if (match[0].length === 0) regex.lastIndex++;
  }

  if (!lastMatch || lastMatch.index + lastMatch[0].length !== data.length) {
    return { output: data };
  }

  return {
    output: data.slice(0, lastMatch.index),
    prompt: lastMatch[0],
  };
}

export type { LineEnding, SerialPortProfile };
