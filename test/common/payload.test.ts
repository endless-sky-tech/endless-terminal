import { describe, expect, it } from 'vitest';
import { decodePayload, bytesToHex } from '../../src/terminal/serial/payload.js';

describe('串口载荷解码', () => {
  it.each(['7E7E0100', '7e 7e 01 00', '0x7E 0x7E 0x01 0x00', '7E:7E:01:00', '7E,7E,01,00', '0x7e7e:0100', '7E\t7E\r\n01 00'])('hex 支持 %s', value => {
    expect(decodePayload(value, 'hex')).toEqual(Buffer.from([126, 126, 1, 0]));
  });
  it.each(['0x1,0x2', '1 2', '100x', '0x0x12', '0x12x', '0', '001', '0g', 'GG', '7e;7e', '0x', ':'])('拒绝非法 hex %s', value => {
    expect(() => decodePayload(value, 'hex')).toThrow();
  });
  it.each(['AA$=', 'A', 'AA===', 'AA=A', 'AA=', 'AB==', 'AA-_', 'AA==\n'])('拒绝非法 base64 %s', value => {
    expect(() => decodePayload(value, 'base64')).toThrow();
  });
  it('完整保留全部字节、无填充 base64、文本和空载荷', () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    expect(decodePayload(bytes.toString('base64'), 'base64')).toEqual(bytes);
    expect(decodePayload('/w', 'base64')).toEqual(Buffer.from([255]));
    expect(decodePayload('中文\0\r\n')).toEqual(Buffer.from('中文\0\r\n'));
    for (const encoding of ['utf8', 'hex', 'base64'] as const) expect(decodePayload('', encoding)).toEqual(Buffer.alloc(0));
    expect(bytesToHex(Buffer.from([0, 255]))).toBe('00 FF');
  });
});
