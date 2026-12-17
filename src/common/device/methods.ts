import { computerMethods } from './computer.js';
import { z } from 'zod';
import { powerTarget, powerStatus, relayState } from './power.js';
import { executionOptions, hostExecution, jobSchema } from './jobs.js';
import { targetSchema } from '../targets.js';
import { fileInputSchema, fileOpenedSchema, filePolicySchema } from './files.js';
import { MAX_STREAM_CREDITS } from '../limits.js';
import { deviceMethodNames, type DeviceMethodName } from './protocol.js';
import { accountLoginSchema, accountStatusSchema } from '../account.js';
import { matterDeviceSchema, matterSnapshotSchema, matterNodeIdSchema, matterPathSchema, matterElementIdSchema, matterValueSchema } from './matter.js';
import { mediaConfigSchema, mediaIceServerSchema, mediaSessionSchema, mediaSourceInfoSchema } from './media.js';
import { desktopCaptureParams, desktopCaptureResult, desktopInspectParams, desktopInspectResult, desktopWindowsParams, desktopWindowsResult,
  desktopInputParams, desktopInputResult } from './desktop.js';
import { accessIdSchema, accessListSchema, accessModeSchema, inviteParams } from '../device-access.js';

/**
 * `endlesst.device/1` 的参数与结果 schema。服务端 RpcGateway 用它做入口校验，
 * CLI/Web UI/cloud/第三方 SDK 复用同一份定义。
 * 新增方法必须先在此登记，再实现服务端 handler。
 */

export const payloadEncodingSchema = z.enum(['utf8', 'base64', 'hex']);
export type PayloadEncodingName = z.infer<typeof payloadEncodingSchema>;

/** 文本载荷（文本、base64 或 hex）长度上限，实际请求体上限由 MAX_REQUEST_BODY_BYTES 约束。 */
export const MAX_PAYLOAD_TEXT_LENGTH = 8 * 1024 * 1024;

/** stream 可透出的方向；serial.read/serial.wait 只支持 all 与 rx。 */
export const streamSourceSchema = z.enum(['all', 'rx', 'tx']);
export const readSourceSchema = z.enum(['all', 'rx']);

export const lineEndingSchema = z.enum(['none', 'lf', 'cr', 'crlf']);
export const mouseButtonSchema = z.enum(['left', 'right', 'middle']);
export const keyboardModifierSchema = z.enum([
  'ctrl',
  'shift',
  'alt',
  'meta',
  'rightCtrl',
  'rightShift',
  'rightAlt',
  'rightMeta',
]);

export const sessionIdSchema = z.string().uuid();
export const streamIdSchema = z.string().uuid();
export const cursorSchema = z.string().min(1).max(64);
export const deviceIdSchema = z.string().min(1).max(256);
export const actorSchema = z.string().min(1).max(128);

export interface DeviceMethodSpec {
  name: DeviceMethodName;
  /** 仅由桌面运行时提供，不导出到原生端契约。 */
  runtime?: 'desktop';
  params: z.ZodType;
  result: z.ZodType;
  /**
   * 需要资源互斥的方法返回资源名；读操作返回 undefined。
   * serial.write、terminal.exec 和 session.close 按物理端口互斥，资源名由 RpcGateway 结合 sessionId 解析。
   */
  resource?: (params: Record<string, unknown>) => string | undefined;
}

const emptyParams = z.object({}).strict();

const cursorEvidence = {
  nextCursor: cursorSchema,
  oldestCursor: cursorSchema,
  overflow: z.boolean(),
};

const int8Schema = z.number().int().min(-127).max(127);
const coordinateSchema = z.number().int().min(0).max(8191);
const screenDimensionSchema = z.number().int().min(1).max(8192);
const absoluteDimensionSchema = z.number().int().min(1).max(4096);

const portInfo = z.looseObject({
  path: z.string(),
  manufacturer: z.string().optional(),
  pnpId: z.string().optional(),
  serialNumber: z.string().optional(),
  vendorId: z.string().optional(),
  productId: z.string().optional(),
});

const sessionState = z.looseObject({
  sessionId: sessionIdSchema,
  port: z.string(),
  owner: z.string(),
  generation: z.number().int().positive(),
  status: z.enum(['connected', 'disconnected']),
  mode: z.enum(['owner', 'writer', 'observer']).optional(),
  baudRate: z.number().optional(),
  answerCursorQuery: z.boolean().optional(),
  createdAt: z.string().optional(),
  connectedAt: z.string().optional(),
  disconnectedAt: z.string().optional(),
  lastError: z.string().optional(),
});

const sharedSession = z.object({
  sessionId: sessionIdSchema, kind: z.enum(['serial', 'ssh', 'telnet', 'host', 'video']),
  label: z.string(), mine: z.boolean(), status: z.enum(['connected', 'disconnected']), createdAt: z.string(),
  deviceId: z.string().optional(), port: z.string().optional(), width: z.number().optional(), height: z.number().optional(),
}).strict();
const sessionSnapshot = z.object({ revision: z.number().int().nonnegative(), sessions: z.array(sharedSession) }).strict();

const streamOpenParams = z.object({
  kind: z.enum(['serial', 'video']).optional(),
  sessionId: sessionIdSchema.optional(),
  deviceId: deviceIdSchema.optional(),
  source: streamSourceSchema.optional(),
  cursor: cursorSchema.optional(),
  credits: z.number().int().min(1).max(MAX_STREAM_CREDITS).optional(),
  width: z.number().int().positive().max(8192).optional(),
  height: z.number().int().positive().max(8192).optional(),
}).strict().refine(value => (value.width === undefined) === (value.height === undefined) &&
  (value.width === undefined || value.kind === 'video'), '视频分辨率需同时指定 width 和 height。');

const serialWriteParams = z.object({
  sessionId: sessionIdSchema,
  data: z.string().max(MAX_PAYLOAD_TEXT_LENGTH),
  encoding: payloadEncodingSchema.optional(),
  lineEnding: lineEndingSchema.optional(),
}).strict();

const serialReadParams = z.object({
  sessionId: sessionIdSchema,
  lines: z.number().int().min(1).max(100_000).optional(),
  cursor: cursorSchema.optional(),
  source: readSourceSchema.optional(),
}).strict();

const serialWaitParams = z.object({
  sessionId: sessionIdSchema,
  pattern: z.string().min(1).max(4096),
  cursor: cursorSchema.optional(),
  source: readSourceSchema.optional(),
  timeoutMs: z.number().int().min(0).max(2_147_000_000).optional(),
}).strict();

const terminalExecParams = z.object({
  sessionId: sessionIdSchema,
  // 空命令 + lineEnding 即“只发一个回车”；linenoise 等行编辑 shell 需要该用法。
  command: z.string().max(MAX_PAYLOAD_TEXT_LENGTH),
  encoding: payloadEncodingSchema.optional(),
  expect: z.string().min(1).max(4096).optional(),
  timeoutMs: z.number().int().min(0).max(2_147_000_000).optional(),
  lineEnding: lineEndingSchema.optional(),
  cleanOutput: z.boolean().optional(),
  answerCursorQuery: z.boolean().optional(),
}).strict();

const sshAuthentication = z.object({
  password: z.string().min(1).max(4096).optional(),
  privateKey: z.string().min(1).max(256 * 1024).optional(),
  privateKeyPath: z.string().min(1).max(4096).optional(),
  passphrase: z.string().max(4096).optional(),
  agent: z.boolean().optional(),
}).strict().refine(value => [value.password, value.privateKey, value.privateKeyPath, value.agent === true ? true : undefined]
  .filter(value => value !== undefined).length === 1, '必须指定且仅指定一种 SSH 认证方式。');

const sshTarget = {
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().min(1).max(256),
  hostKeySha256: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}=?$/),
  auth: sshAuthentication,
};

const sshShellId = z.string().uuid();

const permissionsSchema = z.object({
  serial: z.boolean(),
  hid: z.boolean(),
  video: z.boolean(),
  audio: z.boolean(),
  ssh: z.boolean(),
  host: z.boolean(),
  network: z.boolean(),
  // Matter 仅由桌面运行时提供；原生端的权限结果没有此字段。
  matter: z.boolean().optional(),
  power: z.boolean().optional(),
}).strict();

const hidDeviceConfig = z.object({
  port: z.string(),
  baudRate: z.number().int().positive(),
  driver: z.literal('ch9329').optional(),
  absoluteWidth: absoluteDimensionSchema.optional(),
  absoluteHeight: absoluteDimensionSchema.optional(),
}).strict();

const mousePointParams = {
  x: coordinateSchema,
  y: coordinateSchema,
  width: screenDimensionSchema.optional(),
  height: screenDimensionSchema.optional(),
  sourceX: coordinateSchema.optional(),
  sourceY: coordinateSchema.optional(),
  sourceWidth: screenDimensionSchema.optional(),
  sourceHeight: screenDimensionSchema.optional(),
  absoluteWidth: absoluteDimensionSchema.optional(),
  absoluteHeight: absoluteDimensionSchema.optional(),
};

const videoDeviceParam = deviceIdSchema.optional();

export const deviceMethods: readonly DeviceMethodSpec[] = [
  ...computerMethods,
  { name: 'config.files.get', params: emptyParams, result: z.object({ files: filePolicySchema }).strict() },
  { name: 'config.files.set', params: z.object({ files: filePolicySchema }).strict(), result: z.object({ files: filePolicySchema }).strict(), resource: () => 'config:file' },
  { name: 'host.file.open', params: fileInputSchema, result: fileOpenedSchema },
  { name: 'ssh.file.open', params: fileInputSchema.extend(sshTarget), result: fileOpenedSchema },
  ...(['host.file.finish', 'ssh.file.finish'] as const).map(name => ({ name, params: z.object({ transferId: z.string().uuid() }).strict(), result: z.object({ path: z.string(), size: z.number().int().nonnegative().safe(), sha256: z.string(), verified: z.literal(true) }).strict() })),
  { name: 'network.tcp.open', params: z.object({ host: z.string().min(1).max(253).regex(/^[^\s\x00-\x1f\x7f]+$/), port: z.number().int().min(1).max(65535), connectTimeoutMs: z.number().int().min(1).max(120000).optional() }).strict(),
    result: z.object({ streamId: streamIdSchema, chunkBytes: z.number().int().positive(), window: z.number().int().positive() }).strict() },
  { name: 'stream.shutdown', params: z.object({ streamId: streamIdSchema }).strict(), result: z.object({ streamId: streamIdSchema, status: z.literal('ended') }).strict() },
  { name: 'media.config.get', params: emptyParams, result: z.object({ config: mediaConfigSchema }).strict() },
  { name: 'media.config.set', params: z.object({ config: mediaConfigSchema }).strict(), result: z.object({ configured: z.literal(true) }).strict(), resource: () => 'config:file' },
  { name: 'media.source.list', params: emptyParams, result: z.object({ sources: z.array(mediaSourceInfoSchema) }).strict() },
  { name: 'media.session.open', params: z.object({ sourceId: z.string().min(1).max(64), tracks: z.array(z.enum(['video', 'audio'])).min(1).max(2), transportPolicy: z.enum(['all', 'relay']).optional() }).strict(),
    result: z.object({ session: mediaSessionSchema, sdp: z.string().min(1).max(65536), iceServers: z.array(mediaIceServerSchema) }).strict() },
  { name: 'media.session.answer', params: z.object({ sessionId: sessionIdSchema, sdp: z.string().min(1).max(65536) }).strict(), result: z.object({ session: mediaSessionSchema }).strict() },
  { name: 'media.session.candidate', params: z.object({ sessionId: sessionIdSchema, candidate: z.string().min(1).max(2048), mid: z.string().min(1).max(64) }).strict(), result: z.object({ accepted: z.literal(true) }).strict() },
  { name: 'media.session.status', params: z.object({ sessionId: sessionIdSchema }).strict(), result: z.object({ session: mediaSessionSchema, candidates: z.array(z.object({ candidate: z.string(), mid: z.string() }).strict()).max(128), gatheringComplete: z.boolean() }).strict() },
  { name: 'media.session.close', params: z.object({ sessionId: sessionIdSchema }).strict(), result: z.object({ closed: z.literal(true) }).strict() },
  { name: 'bench.control', params: z.object({ targetId: z.uuid(),
      action: z.enum(['status', 'claim', 'release', 'takeover']), durationMs: z.number().int().min(1000).max(900000).optional() }).strict(),
    result: z.object({ resources: z.array(z.object({ kind: z.enum(['serial', 'power', 'hid']), owner: z.string().optional(),
      expiresAt: z.number().int().positive().optional(), mine: z.boolean() }).strict()) }).strict() },
  { name: 'config.targets.list', params: emptyParams, result: z.object({ targets: z.array(targetSchema).max(100) }).strict() },
  { name: 'config.targets.save', params: z.object({ target: targetSchema }).strict(), result: z.object({ target: targetSchema }).strict(), resource: () => 'config:file' },
  { name: 'config.targets.delete', params: z.object({ id: z.string().uuid() }).strict(), result: z.object({ removed: z.boolean() }).strict(), resource: () => 'config:file' },
  { name: 'desktop.windows', runtime: 'desktop', params: desktopWindowsParams, result: desktopWindowsResult, resource: () => 'windows.desktop' },
  { name: 'desktop.capture', runtime: 'desktop', params: desktopCaptureParams, result: desktopCaptureResult, resource: () => 'windows.desktop' },
  { name: 'desktop.inspect', runtime: 'desktop', params: desktopInspectParams, result: desktopInspectResult, resource: () => 'windows.desktop' },
  { name: 'desktop.input', runtime: 'desktop', params: desktopInputParams, result: desktopInputResult, resource: () => 'windows.desktop' },
  { name: 'system.desktop.get', runtime: 'desktop', params: emptyParams,
    result: z.object({ keepRunning: z.boolean(), openAtLogin: z.boolean(), canStartAtLogin: z.boolean(), language: z.enum(['zh', 'en']).optional() }).strict() },
  { name: 'system.desktop.set', runtime: 'desktop', params: z.object({ keepRunning: z.boolean(), openAtLogin: z.boolean(), language: z.enum(['zh', 'en']).optional() }).strict(),
    result: z.object({ keepRunning: z.boolean(), openAtLogin: z.boolean(), canStartAtLogin: z.boolean(), language: z.enum(['zh', 'en']).optional() }).strict(), resource: () => 'desktop:settings' },
  { name: 'account.status', params: emptyParams, result: accountStatusSchema },
  { name: 'account.login', params: accountLoginSchema, result: accountStatusSchema, resource: () => 'account:session' },
  { name: 'account.logout', params: emptyParams, result: accountStatusSchema, resource: () => 'account:session' },
  { name: 'account.bind', params: emptyParams, result: accountStatusSchema, resource: () => 'account:session' },
  { name: 'access.invite.create', params: inviteParams,
    result: z.object({ invitation: z.string().max(8192), mode: accessModeSchema, expiresAt: z.number().int() }).strict(), resource: () => 'access:grants' },
  { name: 'access.clients.list', params: emptyParams, result: accessListSchema },
  { name: 'access.revoke', params: z.object({ id: accessIdSchema }).strict(), result: z.object({ revoked: z.literal(true) }).strict(), resource: () => 'access:grants' },
  {
    name: 'system.update.check', runtime: 'desktop', params: emptyParams,
    result: z.object({ currentVersion: z.string(), latestVersion: z.string(), updateAvailable: z.boolean(), downloaded: z.boolean() }).strict(),
  },
  {
    name: 'system.update.download', runtime: 'desktop', params: emptyParams,
    result: z.object({ status: z.enum(['downloaded', 'current']), version: z.string() }).strict(),
    resource: () => 'terminal:update',
  },
  {
    name: 'system.update.install', runtime: 'desktop', params: emptyParams,
    result: z.object({ status: z.enum(['installing', 'cancelled']), version: z.string() }).strict(),
    resource: () => 'terminal:update',
  },
  { name: 'host.exec.start', params: z.object({ ...hostExecution, ...executionOptions }).strict(), result: jobSchema.extend({ streamId: streamIdSchema.optional(), chunkBytes: z.number().int().optional(), window: z.number().int().optional() }) },
  { name: 'ssh.exec.start', params: z.object({ ...sshTarget, command: z.string().min(1).max(65536), ...executionOptions }).strict(), result: jobSchema.extend({ streamId: streamIdSchema.optional(), chunkBytes: z.number().int().optional(), window: z.number().int().optional() }) },
  { name: 'operation.get', params: z.object({ operationId: z.uuid() }).strict(), result: jobSchema },
  { name: 'operation.logs', params: z.object({ operationId: z.uuid(), stdoutOffset: z.number().int().nonnegative().optional(), stderrOffset: z.number().int().nonnegative().optional() }).strict(), result: z.object({ operationId: z.uuid(), encoding: z.literal('base64'), stdout: z.string(), stderr: z.string(), stdoutOffset: z.number().int().nonnegative(), stderrOffset: z.number().int().nonnegative() }).strict() },
  {
    name: 'host.exec',
    params: z.object({ command: z.string().min(1).max(65_536), cwd: z.string().min(1).max(4096).optional(), env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(65_536)).optional() }).strict(),
    result: z.object({ stdout: z.string(), stderr: z.string(), exitCode: z.number().int().nullable(), signal: z.string().nullable() }).strict(),
  },
  {
    name: 'telnet.shell.open',
    params: z.object({ host: z.string().min(1).max(253).regex(/^[^\s\x00-\x1f\x7f]+$/), port: z.number().int().min(1).max(65535).optional(), rows: z.number().int().min(1).max(1000).optional(), cols: z.number().int().min(1).max(1000).optional() }).strict(),
    result: z.object({ streamId: streamIdSchema, host: z.string(), port: z.number().int(), rows: z.number().int(), cols: z.number().int() }).strict(),
  },
  {
    name: 'telnet.shell.attach', params: z.object({ streamId: streamIdSchema }).strict(),
    result: z.object({ streamId: streamIdSchema, status: z.literal('attached') }).strict(),
  },
  {
    name: 'telnet.shell.resize', params: z.object({ streamId: streamIdSchema, rows: z.number().int().min(1).max(1000), cols: z.number().int().min(1).max(1000) }).strict(),
    result: z.object({ streamId: streamIdSchema, rows: z.number().int(), cols: z.number().int() }).strict(),
  },
  {
    name: 'telnet.shell.close', params: z.object({ streamId: streamIdSchema }).strict(),
    result: z.object({ streamId: streamIdSchema, status: z.literal('closed') }).strict(),
  },
  {
    name: 'host.shell.open',
    params: z.object({ cwd: z.string().min(1).max(4096).optional(), rows: z.number().int().min(1).max(1000).optional(), cols: z.number().int().min(1).max(1000).optional() }).strict(),
    result: z.object({ streamId: streamIdSchema, rows: z.number().int(), cols: z.number().int() }).strict(),
  },
  {
    name: 'host.shell.attach', params: z.object({ streamId: streamIdSchema }).strict(),
    result: z.object({ streamId: streamIdSchema, status: z.literal('attached') }).strict(),
  },
  {
    name: 'host.shell.resize', params: z.object({ streamId: streamIdSchema, rows: z.number().int().min(1).max(1000), cols: z.number().int().min(1).max(1000) }).strict(),
    result: z.object({ streamId: streamIdSchema, rows: z.number().int(), cols: z.number().int() }).strict(),
  },
  {
    name: 'host.shell.close', params: z.object({ streamId: streamIdSchema }).strict(),
    result: z.object({ streamId: streamIdSchema, status: z.literal('closed') }).strict(),
  },
  {
    name: 'config.agent.get', params: emptyParams,
    result: z.looseObject({ agent: z.object({ enabled: z.boolean(), guestEnabled: z.boolean(), cloudUrl: z.string(), name: z.string(), paired: z.boolean() }).strict() }),
  },
  {
    name: 'config.agent.set',
    params: z.object({ enabled: z.boolean(), guestEnabled: z.boolean().optional(), cloudUrl: z.string().max(4096), name: z.string().max(128), registrationToken: z.string().max(4096).optional() }).strict(),
    result: z.looseObject({ agent: z.object({ enabled: z.boolean(), guestEnabled: z.boolean(), cloudUrl: z.string(), name: z.string(), paired: z.boolean() }).strict() }),
    resource: () => 'config:file',
  },
  { name: 'auth.status', params: emptyParams, result: z.object({ authRequired: z.boolean(), deviceId: z.string() }).strict() },
  { name: 'auth.rotate', params: emptyParams, result: z.object({ token: z.string(), authRequired: z.literal(true) }).strict(), resource: () => 'config:file' },
  {
    name: 'system.capabilities',
    params: emptyParams,
    result: z.looseObject({
      name: z.string(),
      version: z.string(),
      apiVersion: z.number().int().positive(),
      protocol: z.string(),
      wireProtocol: z.string(),
      methods: z.array(z.string()),
      /** 供 CLI 配对校验的唯一设备 ID（dev- + 16 位小写 hex）。 */
      deviceId: z.string(),
      /** 远程连接是否需要 bearer 秘钥；免密模式为 false，本机回环始终免秘钥。 */
      authRequired: z.boolean(),
    }),
  },
  {
    name: 'system.health',
    params: emptyParams,
    result: z.looseObject({
      status: z.string(),
      protocol: z.string(),
      uptimeMs: z.number(),
      sessions: z.array(sessionState),
      leases: z.array(z.looseObject({ resource: z.string(), deadlineAt: z.string() })),
    }),
  },
  {
    name: 'system.history',
    params: z.object({ limit: z.number().int().min(1).max(500).optional() }).strict(),
    result: z.looseObject({ events: z.array(z.looseObject({ method: z.string(), requestId: z.string() })) }),
  },
  {
    name: 'port.list',
    params: emptyParams,
    result: z.looseObject({ ports: z.array(portInfo) }),
  },
  { name: 'session.list', runtime: 'desktop', params: emptyParams, result: sessionSnapshot },
  { name: 'session.watch', runtime: 'desktop', params: emptyParams, result: sessionSnapshot },
  { name: 'session.resize', runtime: 'desktop', params: z.object({ streamId: streamIdSchema, rows: z.number().int().min(1).max(1000), cols: z.number().int().min(1).max(1000) }).strict(),
    result: z.looseObject({ streamId: streamIdSchema, rows: z.number(), cols: z.number() }) },
  { name: 'session.join', runtime: 'desktop', params: z.object({ sessionId: sessionIdSchema }).strict(),
    result: z.looseObject({ streamId: streamIdSchema, sessionId: sessionIdSchema, kind: z.enum(['serial', 'ssh', 'telnet', 'host', 'video']), credits: z.number().int().nonnegative() }) },
  {
    name: 'session.open',
    params: z.object({
      port: z.string().min(1),
      baudRate: z.number().int().positive(),
      dataBits: z.union([z.literal(5), z.literal(6), z.literal(7), z.literal(8)]).optional(),
      stopBits: z.union([z.literal(1), z.literal(2)]).optional(),
      parity: z.enum(['none', 'even', 'odd']).optional(),
      answerCursorQuery: z.boolean().optional(),
    }).strict(),
    result: sessionState,
    resource: params => `serial:${String(params.port ?? 'unknown')}`,
  },
  {
    name: 'session.attach',
    params: z.object({ sessionId: sessionIdSchema }).strict(),
    result: sessionState,
  },
  {
    name: 'session.inspect',
    params: z.object({ sessionId: sessionIdSchema }).strict(),
    result: sessionState,
  },
  {
    name: 'session.close',
    params: z.object({ sessionId: sessionIdSchema }).strict(),
    result: z.looseObject({ sessionId: sessionIdSchema, status: z.string(), generation: z.number().int().positive() }),
  },
  {
    name: 'stream.open',
    params: streamOpenParams,
    result: z.looseObject({
      streamId: streamIdSchema,
      kind: z.enum(['serial', 'video']),
      credits: z.number().int().nonnegative(),
      source: streamSourceSchema.optional(),
      sessionId: sessionIdSchema.optional(),
      generation: z.number().int().positive().optional(),
      deviceId: z.string().optional(),
      contentType: z.string().optional(),
      width: z.number().int().positive().max(8192).optional(),
      height: z.number().int().positive().max(8192).optional(),
      cursor: cursorSchema.optional(),
      oldestCursor: cursorSchema.optional(),
      overflow: z.boolean().optional(),
    }),
  },
  {
    name: 'stream.credit',
    params: z.object({
      streamId: streamIdSchema,
      credits: z.number().int().min(1).max(MAX_STREAM_CREDITS),
    }).strict(),
    result: z.looseObject({
      streamId: streamIdSchema,
      credits: z.number().int().nonnegative(),
      queuedBytes: z.number().int().nonnegative(),
      droppedBytes: z.number().int().nonnegative(),
    }),
  },
  {
    name: 'stream.detach',
    params: z.object({ streamId: streamIdSchema }).strict(),
    result: z.object({ streamId: streamIdSchema, status: z.literal('detached') }).strict(),
  },
  {
    name: 'stream.close',
    params: z.object({ streamId: streamIdSchema }).strict(),
    result: z.looseObject({ streamId: streamIdSchema, status: z.string() }),
  },
  {
    name: 'serial.write',
    params: serialWriteParams,
    result: z.looseObject({
      bytesWritten: z.number().int().nonnegative(),
      status: z.string(),
      txCursor: cursorSchema,
      generation: z.number().int().positive(),
      lineEnding: lineEndingSchema,
    }),
  },
  {
    name: 'serial.read',
    params: serialReadParams,
    result: z.looseObject({
      data: z.string(),
      source: readSourceSchema,
      ...cursorEvidence,
    }),
  },
  {
    name: 'serial.wait',
    params: serialWaitParams,
    result: z.looseObject({
      matched: z.boolean(),
      pattern: z.string(),
      data: z.string(),
      source: readSourceSchema,
      elapsedMs: z.number(),
      ...cursorEvidence,
    }),
  },
  {
    name: 'terminal.exec',
    params: terminalExecParams,
    result: z.looseObject({
      matched: z.boolean(),
      pattern: z.string(),
      source: readSourceSchema,
      port: z.string(),
      command: z.string(),
      encoding: payloadEncodingSchema,
      lineEnding: lineEndingSchema,
      bytesWritten: z.number().int().nonnegative(),
      cleanOutput: z.boolean(),
      data: z.string(),
      output: z.string(),
      ...cursorEvidence,
    }),
  },
  {
    name: 'ssh.hostkey.scan',
    params: z.object({ host: sshTarget.host, port: sshTarget.port }).strict(),
    result: z.object({ host: sshTarget.host, port: z.number().int(), hostKeySha256: sshTarget.hostKeySha256 }).strict(),
  },
  {
    name: 'ssh.exec',
    params: z.object({ ...sshTarget, command: z.string().min(1).max(65_536) }).strict(),
    result: z.object({
      host: sshTarget.host,
      port: z.number().int(),
      username: sshTarget.username,
      hostKeySha256: sshTarget.hostKeySha256,
      stdout: z.string(),
      stderr: z.string(),
      exitCode: z.number().int().nullable(),
      signal: z.string().nullable(),
    }).strict(),
  },
  {
    name: 'ssh.shell.open',
    params: z.object({
      ...sshTarget,
      rows: z.number().int().min(1).max(1000).optional(),
      cols: z.number().int().min(1).max(1000).optional(),
    }).strict(),
    result: z.object({ streamId: sshShellId, host: sshTarget.host, port: z.number().int(), username: sshTarget.username,
      hostKeySha256: sshTarget.hostKeySha256, rows: z.number().int(), cols: z.number().int() }).strict(),
  },
  {
    name: 'ssh.shell.attach',
    params: z.object({ streamId: sshShellId }).strict(),
    result: z.object({ streamId: sshShellId, status: z.literal('attached') }).strict(),
  },
  {
    name: 'ssh.shell.resize',
    params: z.object({ streamId: sshShellId, rows: z.number().int().min(1).max(1000), cols: z.number().int().min(1).max(1000) }).strict(),
    result: z.object({ streamId: sshShellId, rows: z.number().int(), cols: z.number().int() }).strict(),
  },
  {
    name: 'ssh.shell.close',
    params: z.object({ streamId: sshShellId }).strict(),
    result: z.object({ streamId: sshShellId, status: z.literal('closed') }).strict(),
  },
  {
    name: 'operation.cancel',
    params: z.union([z.object({ requestId: z.string().min(1).max(128) }).strict(), z.object({ operationId: z.uuid() }).strict()]),
    result: z.union([z.object({ requestId: z.string(), cancelled: z.boolean(), active: z.boolean().optional() }).strict(), z.object({ operationId: z.uuid(), cancelled: z.boolean() }).strict()]),
  },
  {
    name: 'hid.config.get',
    params: emptyParams,
    result: z.looseObject({ hid: z.looseObject({ keyboard: hidDeviceConfig, mouse: hidDeviceConfig }) }),
  },
  {
    name: 'hid.config.set',
    params: z.object({ hid: z.object({ keyboard: hidDeviceConfig, mouse: hidDeviceConfig }).strict() }).strict(),
    result: z.looseObject({ hid: z.looseObject({ keyboard: hidDeviceConfig, mouse: hidDeviceConfig }) }),
    resource: () => 'config:file',
  },
  {
    name: 'hid.keyboard.press',
    params: z.object({
      key: z.string().min(1).max(32),
      modifiers: z.array(keyboardModifierSchema).max(8).optional(),
      holdMs: z.number().int().min(0).max(5000).optional(),
    }).strict(),
    result: z.looseObject({ action: z.string(), status: z.string(), bytesWritten: z.number().int().nonnegative() }),
    resource: () => 'hid:device',
  },
  {
    name: 'hid.keyboard.combo',
    params: z.object({
      keys: z.array(z.string().min(1).max(32)).min(1).max(8),
      holdMs: z.number().int().min(0).max(5000).optional(),
    }).strict(),
    result: z.looseObject({ action: z.string(), status: z.string(), bytesWritten: z.number().int().nonnegative() }),
    resource: () => 'hid:device',
  },
  {
    name: 'hid.keyboard.type',
    params: z.object({
      text: z.string().min(1).max(1024),
      intervalMs: z.number().int().min(0).max(1000).optional(),
    }).strict(),
    result: z.looseObject({ action: z.string(), status: z.string(), characters: z.number().int().nonnegative() }),
    resource: () => 'hid:device',
  },
  {
    name: 'hid.mouse.move',
    params: z.object({
      dx: int8Schema.optional(),
      dy: int8Schema.optional(),
      wheel: int8Schema.optional(),
    }).strict(),
    result: z.looseObject({ action: z.string(), status: z.string(), bytesWritten: z.number().int().nonnegative() }),
    resource: () => 'hid:device',
  },
  {
    name: 'hid.mouse.click',
    params: z.object({
      button: mouseButtonSchema.optional(),
      clicks: z.number().int().min(1).max(10).optional(),
      delayMs: z.number().int().min(0).max(1000).optional(),
    }).strict(),
    result: z.looseObject({ action: z.string(), status: z.string(), packetsWritten: z.number().int().nonnegative() }),
    resource: () => 'hid:device',
  },
  {
    name: 'hid.mouse.moveTo',
    params: z.object({ ...mousePointParams, tolerance: z.number().int().min(0).max(100).optional() }).strict(),
    result: z.looseObject({
      action: z.string(),
      status: z.string(),
      hit: z.boolean(),
      absolutePosition: z.looseObject({ x: z.number(), y: z.number() }).optional(),
    }),
    resource: () => 'hid:device',
  },
  {
    name: 'hid.mouse.clickAt',
    params: z.object({
      ...mousePointParams,
      button: mouseButtonSchema.optional(),
      clicks: z.number().int().min(1).max(10).optional(),
      tolerance: z.number().int().min(0).max(100).optional(),
      moveSettleMs: z.number().int().min(0).max(1000).optional(),
      clickDelayMs: z.number().int().min(0).max(1000).optional(),
    }).strict(),
    result: z.looseObject({ action: z.string(), status: z.string(), clicked: z.boolean(), hit: z.boolean() }),
    resource: () => 'hid:device',
  },
  {
    name: 'hid.calibration.get',
    params: emptyParams,
    result: z.looseObject({ status: z.string().optional() }),
  },
  {
    name: 'hid.calibration.run',
    params: z.object({
      videoDeviceId: deviceIdSchema.optional(),
      width: z.number().int().positive().max(8192).optional(),
      height: z.number().int().positive().max(8192).optional(),
      settleMs: z.number().int().min(100).max(3000).optional(),
    }).strict(),
    result: z.looseObject({ status: z.string(), profile: z.unknown().optional() }),
    resource: () => 'hid:device',
  },
  {
    name: 'video.list',
    params: emptyParams,
    result: z.looseObject({ devices: z.array(z.looseObject({ id: z.string(), name: z.string() })) }),
  },
  {
    name: 'video.capture',
    params: z.object({
      deviceId: videoDeviceParam,
      width: z.number().int().positive().max(8192).optional(),
      height: z.number().int().positive().max(8192).optional(),
      region: z.object({
        x: z.number().int().min(0).max(8192),
        y: z.number().int().min(0).max(8192),
        w: z.number().int().positive().max(8192),
        h: z.number().int().positive().max(8192),
      }).strict().optional(),
      resizeWidth: z.number().int().positive().max(8192).optional(),
      resizeHeight: z.number().int().positive().max(8192).optional(),
      format: z.enum(['jpg', 'png']).optional(),
      quality: z.number().int().min(1).max(100).optional(),
      timeoutMs: z.number().int().min(100).max(60_000).optional(),
    }).strict(),
    result: z.looseObject({
      capture: z.looseObject({
        captureId: z.string(),
        deviceId: z.string(),
        mimeType: z.string(),
        bytes: z.number().int().positive(),
        dataBase64: z.string().optional(),
      }),
    }),
    resource: () => 'video:device',
  },
  {
    name: 'video.stream.start',
    params: z.object({
      deviceId: videoDeviceParam,
      fps: z.number().int().min(1).max(30).optional(),
      quality: z.number().int().min(2).max(31).optional(),
      width: z.number().int().positive().max(8192).optional(),
      height: z.number().int().positive().max(8192).optional(),
    }).strict(),
    result: z.looseObject({ status: z.string(), device: z.unknown().optional() }),
    resource: () => 'video:device',
  },
  {
    name: 'video.stream.status',
    params: z.object({ deviceId: videoDeviceParam }).strict(),
    result: z.looseObject({ stream: z.looseObject({ active: z.boolean(), state: z.string() }) }),
  },
  {
    name: 'video.stream.stop',
    params: z.object({ deviceId: deviceIdSchema }).strict(),
    result: z.looseObject({ deviceId: z.string(), stopped: z.boolean(), status: z.string() }),
    resource: () => 'video:device',
  },
  {
    name: 'config.commands.get',
    params: emptyParams,
    result: z.looseObject({ commands: z.array(z.unknown()) }),
  },
  {
    name: 'config.permissions.get',
    params: emptyParams,
    result: z.object({ permissions: permissionsSchema }).strict(),
  },
  {
    name: 'config.permissions.set',
    params: z.object({ permissions: permissionsSchema }).strict(),
    result: z.object({ permissions: permissionsSchema }).strict(),
    resource: () => 'config:file',
  },
  {
    name: 'config.commands.set',
    params: z.object({ commands: z.array(z.unknown()).max(500) }).strict(),
    result: z.looseObject({ commands: z.array(z.unknown()) }),
    resource: () => 'config:file',
  },
  {
    name: 'config.serialProfile.get',
    params: z.object({ port: z.string().min(1) }).strict(),
    result: z.looseObject({ port: z.string(), profile: z.unknown() }),
  },
  {
    name: 'config.serialProfile.set',
    params: z.object({
      port: z.string().min(1),
      defaultLineEnding: lineEndingSchema.optional(),
      defaultPromptPattern: z.string().max(4096).optional(),
      cleanOutput: z.boolean().optional(),
    }).strict(),
    result: z.looseObject({ port: z.string(), profile: z.unknown() }),
    resource: () => 'config:file',
  },
  { name: 'power.status', params: powerTarget, result: powerStatus },
  { name: 'power.set', params: powerTarget.extend({ state: relayState }), result: powerStatus,
    resource: params => `power:${String(params.host).toLowerCase()}:${params.port ?? 80}` },
  { name: 'matter.device.pair', runtime: 'desktop',
    params: z.object({ pairingCode: z.string().regex(/^(?:[0-9]{11}|[0-9]{21}|MT:[A-Z0-9.\-]+)$/).max(256), name: z.string().min(1).max(128).optional() }).strict(),
    result: z.object({ device: matterDeviceSchema }).strict(), resource: () => 'matter:controller' },
  { name: 'matter.device.list', runtime: 'desktop', params: emptyParams, result: matterSnapshotSchema },
  { name: 'matter.device.inspect', runtime: 'desktop', params: z.object({ nodeId: matterNodeIdSchema }).strict(), result: z.object({ device: matterDeviceSchema }).strict() },
  { name: 'matter.device.rename', runtime: 'desktop', params: z.object({ nodeId: matterNodeIdSchema, name: z.string().min(1).max(128) }).strict(),
    result: z.object({ device: matterDeviceSchema }).strict(), resource: () => 'matter:controller' },
  { name: 'matter.device.remove', runtime: 'desktop', params: z.object({ nodeId: matterNodeIdSchema }).strict(),
    result: z.object({ nodeId: matterNodeIdSchema, removed: z.boolean() }).strict(), resource: () => 'matter:controller' },
  { name: 'matter.device.watch', runtime: 'desktop', params: z.object({ revision: z.number().int().nonnegative(), timeoutMs: z.number().int().min(0).max(30000).optional() }).strict(), result: matterSnapshotSchema },
  { name: 'matter.attribute.read', runtime: 'desktop', params: matterPathSchema.extend({ attributeId: matterElementIdSchema }).strict(),
    result: z.object({ value: matterValueSchema }).strict() },
  { name: 'matter.attribute.write', runtime: 'desktop', params: matterPathSchema.extend({ attributeId: matterElementIdSchema, value: matterValueSchema }).strict(),
    result: z.object({ value: matterValueSchema }).strict(), resource: () => 'matter:controller' },
  { name: 'matter.command.invoke', runtime: 'desktop', params: matterPathSchema.extend({ commandId: matterElementIdSchema, payload: z.record(z.string(), matterValueSchema).optional(), timedRequestTimeoutMs: z.number().int().min(1).max(30000).optional() }).strict(),
    result: z.object({ response: matterValueSchema }).strict(), resource: () => 'matter:controller' },
];

const methodIndex = new Map<string, DeviceMethodSpec>(deviceMethods.map(method => [method.name, method]));

if (methodIndex.size !== deviceMethodNames.length) {
  throw new Error('deviceMethods 与 deviceMethodNames 不一致，请同步 src/common/device/protocol.ts。');
}

export function deviceMethod(name: string): DeviceMethodSpec | undefined {
  return methodIndex.get(name);
}

export function isDeviceMethod(name: string): name is DeviceMethodName {
  return methodIndex.has(name);
}

export function deviceMethodNamesList(runtime?: 'desktop'): string[] {
  return deviceMethods.filter(method => !method.runtime || method.runtime === runtime).map(method => method.name);
}
