import { describe, expect, it } from 'vitest';
import { encodeMatterValue, decodeMatterValue, matterNodeIdSchema } from '../../src/common/device/matter.js';

describe('Matter RPC 值编码', () => {
  it('64 位整数和二进制在嵌套结构中无损往返', () => {
    const input = { counter: 18446744073709551615n, values: [new Uint8Array([0, 255, 128]), null, true] };
    const value = JSON.parse(JSON.stringify(encodeMatterValue(input)));
    expect(decodeMatterValue(value)).toEqual(input);
    expect(matterNodeIdSchema.safeParse('18446744073709551615').success).toBe(true);
    expect(matterNodeIdSchema.safeParse('18446744073709551616').success).toBe(false);
  });
  it('拒绝非规范类型标记和非 JSON 数值', () => {
    expect(() => decodeMatterValue({ $bytes: '!!!' })).toThrow();
    expect(() => decodeMatterValue({ $bigint: '1e9' })).toThrow();
    expect(() => encodeMatterValue(Infinity)).toThrow();
  });
});
