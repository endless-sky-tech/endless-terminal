import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEVICE_PROTOCOL,
  DEVICE_PROTOCOL_NAME,
  DeviceError,
  decodeDeviceDataFrame,
  deviceErrorCodes,
  encodeDeviceDataFrame,
  rpcErrorSchema,
  rpcRequestSchema,
  rpcResponseSchema,
} from '../../src/common/device/protocol.js';
import { deviceMethod, deviceMethodNamesList, deviceMethods } from '../../src/common/device/methods.js';
import { deviceMethodNames } from '../../src/common/device/protocol.js';
import { MAX_DEVICE_FRAME_BYTES } from '../../src/common/limits.js';

const streamId = '11111111-1111-4111-8111-111111111111';
const payloadId = '22222222-2222-4222-8222-222222222222';

describe('endlesst.device/1 二进制帧', () => {
  it.each(['rx', 'tx', 'video'] as const)('方向 %s 往返编码一致', direction => {
    const payload = Buffer.from([0x00, 0x7e, 0xff, 0x10]);
    const frame = encodeDeviceDataFrame({ streamId, payloadId, sequence: 7, direction, payload });
    const decoded = decodeDeviceDataFrame(frame);
    expect(decoded).toMatchObject({ streamId, payloadId, sequence: 7, direction });
    expect(Buffer.from(decoded.payload)).toEqual(payload);
    expect(frame.byteLength).toBe(50 + payload.length);
  });

  it('拒绝错误 magic、未知版本、长度不符和超限载荷', () => {
    const frame = encodeDeviceDataFrame({ streamId, payloadId, sequence: 1, direction: 'rx', payload: Buffer.from('ok') });
    const badMagic = Buffer.from(frame);
    badMagic[3] = 0x30;
    expect(() => decodeDeviceDataFrame(badMagic)).toThrow('Invalid device binary frame');
    const badVersion = Buffer.from(frame);
    badVersion[4] = 9;
    expect(() => decodeDeviceDataFrame(badVersion)).toThrow('Unsupported device frame version');
    const badLength = Buffer.from(frame);
    badLength.writeUInt32BE(99, 46);
    expect(() => decodeDeviceDataFrame(badLength)).toThrow(/length mismatch|长度上限/);
    const badDirection = Buffer.from(frame);
    badDirection[5] = 9;
    expect(() => decodeDeviceDataFrame(badDirection)).toThrow('Invalid device frame direction');
    expect(() => encodeDeviceDataFrame({ streamId, payloadId, sequence: 1, direction: 'all' as never, payload: Buffer.from('ok') }))
      .toThrow('Invalid device frame direction');
    expect(() => encodeDeviceDataFrame({
      streamId,
      payloadId,
      sequence: 1,
      direction: 'rx',
      payload: Buffer.alloc(MAX_DEVICE_FRAME_BYTES + 1),
    })).toThrow(DeviceError);
  });
});

describe('JSON-RPC envelope', () => {
  it('请求必须带 jsonrpc/id/method，方法名只允许小写点分，且不接受未知字段', () => {
    expect(rpcRequestSchema.safeParse({ jsonrpc: '2.0', id: '1', method: 'port.list' }).success).toBe(true);
    expect(rpcRequestSchema.safeParse({ jsonrpc: '2.0', id: '1', method: 'PortList' }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({ jsonrpc: '2.0', id: '1', method: 'port' }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({ jsonrpc: '2.0', id: '1', method: 'port.list', action: 'serial_list' }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({ jsonrpc: '2.0', id: '1', method: 'port.list', deadlineMs: 0 }).success).toBe(false);
    expect(rpcRequestSchema.safeParse({ jsonrpc: '2.0', id: '1', method: 'port.list', idempotencyKey: 'k' }).success).toBe(true);
  });

  it('响应只能包含 result 或 error 之一，错误码必须来自协议清单', () => {
    expect(rpcResponseSchema.safeParse({ jsonrpc: '2.0', id: 1, result: {} }).success).toBe(true);
    expect(rpcResponseSchema.safeParse({ jsonrpc: '2.0', id: 1, result: {}, error: { code: 'DEVICE_ERROR', message: 'x' } }).success).toBe(false);
    expect(rpcResponseSchema.safeParse({ jsonrpc: '2.0', id: 1 }).success).toBe(false);
    expect(rpcErrorSchema.safeParse({ code: 'RESOURCE_BUSY', message: 'busy' }).success).toBe(true);
    expect(rpcErrorSchema.safeParse({ code: 'UNKNOWN_ACTION', message: 'legacy' }).success).toBe(false);
    expect(deviceErrorCodes).toContain('INVALID_CURSOR');
  });
});

describe('canonical 方法表', () => {
  it('方法表与 protocol 声明一致，且不包含旧 action 名', () => {
    expect([...deviceMethodNamesList('desktop')].sort()).toEqual([...deviceMethodNames].sort());
    expect(deviceMethodNamesList()).not.toContain('system.update.download');
    const names = deviceMethodNamesList();
    expect(names).toContain('port.list');
    expect(names).toContain('session.open');
    expect(names).toContain('serial.write');
    expect(names.filter(name => !name.includes('.'))).toEqual([]);
    expect(names.some(name => name.startsWith('serial_') || name.startsWith('hid_') || name.startsWith('video_'))).toBe(false);
  });

  it('每个方法的参数 schema 严格执行', () => {
    for (const method of deviceMethods) {
      expect(method.params.safeParse({ unexpected: 1 }).success).toBe(false);
    }
  });

  it('参数校验拒绝多余字段和错误枚举，结果 schema 允许服务端附加字段', () => {
    const open = deviceMethod('session.open')!;
    expect(open.params.safeParse({ port: 'COM3', baudRate: 115200 }).success).toBe(true);
    expect(open.params.safeParse({ port: 'COM3', baudRate: 115200, extra: true }).success).toBe(false);
    expect(open.params.safeParse({ port: 'COM3', baudRate: -1 }).success).toBe(false);

    const stream = deviceMethod('stream.open')!;
    expect(stream.params.safeParse({ sessionId: streamId, source: 'tx' }).success).toBe(true);
    expect(stream.params.safeParse({ sessionId: streamId, source: 'both' }).success).toBe(false);

    const result = deviceMethod('port.list')!.result;
    expect(result.safeParse({ ports: [], extra: 'tolerated' }).success).toBe(true);
    expect(result.safeParse({ ports: 'no' }).success).toBe(false);
  });

  it('协议常量符合 RFC 6455 子协议要求', () => {
    expect(DEVICE_PROTOCOL_NAME).toBe('endlesst.device/1');
    expect(DEVICE_PROTOCOL).toBe('endlesst.device.v1');
    expect(DEVICE_PROTOCOL).not.toContain('/');
  });

  it('参数 schema 本身可序列化为 JSON Schema', () => {
    const schema = z.toJSONSchema(deviceMethod('hid.mouse.moveTo')!.params);
    expect(schema).toMatchObject({ type: 'object' });
    expect(JSON.stringify(schema)).toContain('x');
  });
});
