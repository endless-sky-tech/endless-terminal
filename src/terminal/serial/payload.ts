import { packetToHex } from '../hid/ch9329.js';

export type PayloadEncoding = 'utf8' | 'base64' | 'hex';
export const bytesToHex = packetToHex;

export function hexToBytes(value: string): Buffer {
  if (value === '') return Buffer.alloc(0);
  const tokens = value.split(/[\t\n\r\f\v ,:]+/).filter(Boolean);
  if (!tokens.length || tokens.some(token => !/^(?:0x)?(?:[\da-f]{2})+$/i.test(token))) {
    throw new Error('hex 的每个分隔段必须包含完整字节（偶数位），0x 仅允许出现在段首。');
  }
  return Buffer.from(tokens.map(token => token.replace(/^0x/i, '')).join(''), 'hex');
}

export function decodePayload(value: string, encoding: PayloadEncoding = 'utf8'): Buffer {
  if (typeof value !== 'string') throw new Error('载荷必须是字符串。');
  if (encoding === 'utf8') return Buffer.from(value, 'utf8');
  if (encoding === 'hex') return hexToBytes(value);
  if (encoding !== 'base64') throw new Error('encoding 必须为 utf8、base64 或 hex。');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('base64 含有非法字符或填充。');
  const unpadded = value.replace(/=+$/, '');
  const decoded = Buffer.from(value, 'base64');
  const canonical = decoded.toString('base64');
  if (unpadded.length % 4 === 1 || canonical.replace(/=+$/, '') !== unpadded
    || (value.includes('=') && value !== canonical)) {
    throw new Error('base64 长度、填充或末尾有效位无效。');
  }
  return decoded;
}
