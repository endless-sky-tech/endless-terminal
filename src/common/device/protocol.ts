import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MAX_DEVICE_FRAME_BYTES } from '../limits.js';

/** Logical protocol name and RFC 6455-safe WebSocket subprotocol token. */
export const DEVICE_PROTOCOL_NAME = 'endlesst.device/1';
export const DEVICE_PROTOCOL = 'endlesst.device.v1';
export const DEVICE_CLIENT_PROTOCOL_PREFIX = 'endlesst.client.';
export const JSON_RPC_VERSION = '2.0';

export function deviceClientProtocol(clientId: string): string {
  if (!/^[0-9a-f]{32}$/.test(clientId)) throw new Error('Invalid client ID');
  return `${DEVICE_CLIENT_PROTOCOL_PREFIX}${clientId}`;
}

export const rpcIdSchema = z.union([z.string().min(1).max(128), z.number().int().safe(), z.null()]);
export type RpcId = z.infer<typeof rpcIdSchema>;

export const rpcRequestSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  id: rpcIdSchema,
  method: z.string().regex(/^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/),
  params: z.unknown().optional(),
  deadlineMs: z.number().int().positive().max(2_147_000_000).optional(),
  traceId: z.string().min(1).max(128).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
}).strict();
export type RpcRequest = z.infer<typeof rpcRequestSchema>;

export const rpcNotificationSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  method: z.string().regex(/^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/),
  params: z.unknown().optional(),
}).strict();
export type RpcNotification = z.infer<typeof rpcNotificationSchema>;

/** 协议错误码；服务端、CLI 和 Web UI 共用同一套，不再新增入口专用错误名。 */
export const deviceErrorCodes = [
  'PARSE_ERROR',
  'INVALID_REQUEST',
  'INVALID_FRAME',
  'PAYLOAD_TOO_LARGE',
  'INVALID_ARGUMENT',
  'INVALID_CURSOR',
  'METHOD_NOT_FOUND',
  'UNAVAILABLE',
  'SESSION_NOT_FOUND',
  'SESSION_DISCONNECTED',
  'STREAM_NOT_FOUND',
  'RESOURCE_BUSY',
  'FORBIDDEN',
  'OPERATION_CANCELLED',
  'REQUEST_TIMEOUT',
  'IDEMPOTENCY_CONFLICT',
  'DEVICE_ERROR',
  'INTERNAL_ERROR',
] as const;
export type DeviceErrorCode = typeof deviceErrorCodes[number];

export const rpcErrorSchema = z.object({
  code: z.enum(deviceErrorCodes),
  message: z.string().min(1).max(1024),
  data: z.unknown().optional(),
}).strict();
export type RpcError = z.infer<typeof rpcErrorSchema>;

/** 服务端和客户端共用的结构化错误；`status` 供 CLI 映射退出码。 */
export class DeviceError extends Error {
  constructor(
    readonly code: DeviceErrorCode,
    message: string,
    readonly status = 400,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'DeviceError';
  }
}

export function deviceErrorCode(value: unknown, fallback: DeviceErrorCode = 'DEVICE_ERROR'): DeviceErrorCode {
  return typeof value === 'string' && (deviceErrorCodes as readonly string[]).includes(value)
    ? value as DeviceErrorCode
    : fallback;
}

export const rpcResponseSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  id: rpcIdSchema,
  result: z.unknown().optional(),
  error: rpcErrorSchema.optional(),
}).strict().refine(value => (value.result !== undefined) !== (value.error !== undefined), {
  message: 'RPC response must contain exactly one of result or error',
});
export type RpcResponse = z.infer<typeof rpcResponseSchema>;

export const rpcEventSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  method: z.literal('stream.event'),
  params: z.object({
    streamId: z.string().uuid(),
    sequence: z.number().int().nonnegative(),
    direction: z.enum(['rx', 'tx', 'video']),
    byteLength: z.number().int().nonnegative(),
    cursor: z.string().min(1),
    payloadId: z.string().uuid(),
  }).strict(),
}).strict();
export type RpcEvent = z.infer<typeof rpcEventSchema>;

export const rpcOverflowEventSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  method: z.literal('stream.overflow'),
  params: z.object({
    streamId: z.string().uuid(),
    droppedBytes: z.number().int().positive(),
    totalDroppedBytes: z.number().int().positive(),
    nextSequence: z.number().int().positive(),
  }).strict(),
}).strict();
export type RpcOverflowEvent = z.infer<typeof rpcOverflowEventSchema>;

export const rpcStreamAckSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  method: z.literal('stream.ack'),
  params: z.object({
    streamId: z.string().uuid(),
    payloadId: z.string().uuid(),
    sequence: z.number().int().nonnegative(),
    bytesWritten: z.number().int().nonnegative().optional(),
    error: rpcErrorSchema.optional(),
  }).strict(),
}).strict();
export type RpcStreamAck = z.infer<typeof rpcStreamAckSchema>;

export const rpcStreamClosedSchema = z.object({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  method: z.literal('stream.closed'),
  params: z.object({ streamId: z.string().uuid(), error: rpcErrorSchema.optional() }).strict(),
}).strict();
export type RpcStreamClosed = z.infer<typeof rpcStreamClosedSchema>;

export function rpcRequest(id: RpcId, method: string, params?: unknown): RpcRequest {
  return { jsonrpc: JSON_RPC_VERSION, id, method, ...(params === undefined ? {} : { params }) };
}

export function rpcResult(id: RpcId, result: unknown): RpcResponse {
  return { jsonrpc: JSON_RPC_VERSION, id, result };
}

export function rpcFailure(id: RpcId, error: RpcError): RpcResponse {
  return { jsonrpc: JSON_RPC_VERSION, id, error };
}

export function rpcEvent(params: RpcEvent['params']): RpcEvent {
  return { jsonrpc: JSON_RPC_VERSION, method: 'stream.event', params };
}

export function rpcOverflowEvent(params: RpcOverflowEvent['params']): RpcOverflowEvent {
  return { jsonrpc: JSON_RPC_VERSION, method: 'stream.overflow', params };
}

export function rpcStreamAck(params: RpcStreamAck['params']): RpcStreamAck {
  return { jsonrpc: JSON_RPC_VERSION, method: 'stream.ack', params };
}

export function rpcStreamClosed(params: RpcStreamClosed['params']): RpcStreamClosed {
  return { jsonrpc: JSON_RPC_VERSION, method: 'stream.closed', params };
}

/** 二进制帧始终保留真实设备方向。 */
export type DeviceFrameDirection = 'rx' | 'tx' | 'video';

export interface DeviceDataFrame {
  streamId: string;
  payloadId: string;
  sequence: number;
  direction: DeviceFrameDirection;
  payload: Uint8Array;
}

// Binary WebSocket frame: magic(4) version(1) direction(1) streamId(16)
// payloadId(16) sequence(8) length(4) payload(N).
const FRAME_MAGIC = Buffer.from([0x45, 0x54, 0x44, 0x31]); // ETD1
const FRAME_HEADER_BYTES = 50;
const FRAME_DIRECTIONS: Record<DeviceFrameDirection, number> = { rx: 0, tx: 1, video: 2 };
const FRAME_DIRECTION_NAMES: Array<DeviceFrameDirection | undefined> = ['rx', 'tx', 'video'];

function uuidBytes(value: string): Buffer {
  const hex = value.replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error(`Invalid UUID: ${value}`);
  return Buffer.from(hex, 'hex');
}

function bytesUuid(value: Buffer): string {
  const hex = value.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encodeDeviceDataFrame(frame: DeviceDataFrame): Buffer {
  const payload = Buffer.from(frame.payload);
  if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 0) throw new Error('Invalid frame sequence');
  const direction = FRAME_DIRECTIONS[frame.direction];
  if (direction === undefined) throw new DeviceError('INVALID_FRAME', 'Invalid device frame direction');
  if (payload.length > MAX_DEVICE_FRAME_BYTES) throw new DeviceError('PAYLOAD_TOO_LARGE', `设备帧超过 ${MAX_DEVICE_FRAME_BYTES} 字节上限。`, 413);
  const result = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
  FRAME_MAGIC.copy(result, 0);
  result[4] = 1;
  result[5] = direction;
  uuidBytes(frame.streamId).copy(result, 6);
  uuidBytes(frame.payloadId).copy(result, 22);
  result.writeBigUInt64BE(BigInt(frame.sequence), 38);
  result.writeUInt32BE(payload.length, 46);
  payload.copy(result, FRAME_HEADER_BYTES);
  return result;
}

export function decodeDeviceDataFrame(value: Uint8Array): DeviceDataFrame {
  const input = Buffer.from(value);
  if (input.length < FRAME_HEADER_BYTES || !input.subarray(0, 4).equals(FRAME_MAGIC)) throw new Error('Invalid device binary frame');
  if (input[4] !== 1) throw new Error(`Unsupported device frame version: ${input[4]}`);
  const length = input.readUInt32BE(46);
  if (length > MAX_DEVICE_FRAME_BYTES) throw new DeviceError('PAYLOAD_TOO_LARGE', `设备帧超过 ${MAX_DEVICE_FRAME_BYTES} 字节上限。`, 413);
  if (input.length !== FRAME_HEADER_BYTES + length) throw new Error('Device binary frame length mismatch');
  const sequence = Number(input.readBigUInt64BE(38));
  if (!Number.isSafeInteger(sequence)) throw new Error('Device frame sequence is too large');
  const direction = FRAME_DIRECTION_NAMES[input[5]];
  if (!direction) throw new Error('Invalid device frame direction');
  return {
    streamId: bytesUuid(input.subarray(6, 22)),
    payloadId: bytesUuid(input.subarray(22, 38)),
    sequence,
    direction,
    payload: input.subarray(FRAME_HEADER_BYTES),
  };
}

export function newRpcId(): string { return randomUUID(); }
export function newStreamId(): string { return randomUUID(); }
export function newPayloadId(): string { return randomUUID(); }

export const deviceMethodNames = [
  'system.capabilities', 'system.health', 'system.history',
  'system.update.check', 'system.update.download', 'system.update.install',
  'system.desktop.get', 'system.desktop.set',
  'computer.list', 'computer.snapshot', 'computer.batch', 'computer.capture', 'computer.wait', 'computer.click', 'computer.move', 'computer.drag', 'computer.scroll', 'computer.key', 'computer.type',
  'desktop.windows', 'desktop.capture', 'desktop.inspect', 'desktop.input',
  'bench.control', 'config.targets.list', 'config.targets.save', 'config.targets.delete',
  'port.list',
  'session.open', 'session.attach', 'session.inspect', 'session.close', 'session.list', 'session.watch', 'session.join', 'session.resize',
  'stream.open', 'stream.credit', 'stream.detach', 'stream.close', 'stream.shutdown',
  'network.tcp.open', 'power.status', 'power.set',
  'host.file.open', 'host.file.finish', 'ssh.file.open', 'ssh.file.finish', 'config.files.get', 'config.files.set',
  'serial.write', 'serial.read', 'serial.wait', 'terminal.exec',
  'host.exec', 'host.shell.open', 'host.shell.attach', 'host.shell.resize', 'host.shell.close',
  'config.agent.get', 'config.agent.set', 'auth.status', 'auth.rotate',
  'account.status', 'account.login', 'account.logout', 'account.bind',
  'access.invite.create', 'access.clients.list', 'access.revoke',
  'ssh.hostkey.scan', 'ssh.exec', 'ssh.shell.open', 'ssh.shell.attach', 'ssh.shell.resize', 'ssh.shell.close',
  'telnet.shell.open', 'telnet.shell.attach', 'telnet.shell.resize', 'telnet.shell.close',
  'hid.config.get', 'hid.config.set', 'hid.keyboard.press', 'hid.keyboard.combo',
  'hid.keyboard.type', 'hid.mouse.move', 'hid.mouse.click', 'hid.mouse.moveTo', 'hid.mouse.clickAt',
  'video.list', 'video.capture', 'video.stream.start', 'video.stream.status', 'video.stream.stop',
  'media.config.get', 'media.config.set', 'media.source.list',
  'media.session.open', 'media.session.answer', 'media.session.candidate', 'media.session.status', 'media.session.close',
  'config.commands.get', 'config.commands.set', 'config.serialProfile.get', 'config.serialProfile.set',
  'config.permissions.get', 'config.permissions.set',
  'matter.device.pair', 'matter.device.list', 'matter.device.inspect', 'matter.device.rename', 'matter.device.remove', 'matter.device.watch',
  'matter.attribute.read', 'matter.attribute.write', 'matter.command.invoke',
  'hid.calibration.get', 'hid.calibration.run',
  'host.exec.start', 'ssh.exec.start', 'operation.get', 'operation.logs', 'operation.cancel',
] as const;
export type DeviceMethodName = typeof deviceMethodNames[number];
