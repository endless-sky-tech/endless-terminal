import { describe, it, expect } from 'vitest';
import { AnnexBFrames, OggOpusPackets, opusSamples } from '../../src/terminal/media/encoded.js';

describe('流媒体编码帧边界', () => {
  it('在任意分片边界保留 SPS/PPS，并按 AUD 输出完整 H264 访问单元', () => {
    const first = Buffer.from([0, 0, 0, 1, 9, 0xf0, 0, 0, 1, 7, 1, 0, 0, 1, 8, 2, 0, 0, 1, 5, 3]);
    const second = Buffer.from([0, 0, 0, 1, 9, 0xf0, 0, 0, 1, 1, 4]);
    const frames: Buffer[] = [], parser = new AnnexBFrames(frame => frames.push(frame));
    for (const byte of Buffer.concat([first, second])) parser.write(Buffer.from([byte]));
    parser.end(); expect(frames).toEqual([first, second]);
  });
  it('解析 Ogg lacing 与跨页 Opus 包，并拒绝不匹配的通道', () => {
    function page(laces: number[], data: Buffer) {
      const header = Buffer.alloc(27 + laces.length); header.write('OggS'); header[26] = laces.length;
      laces.forEach((value, index) => header[27 + index] = value);
      return Buffer.concat([header, data]);
    }
    const header = Buffer.alloc(19); header.write('OpusHead'); header[9] = 1;
    const data = Buffer.alloc(260, 0); data[0] = 0x98;
    const stream = Buffer.concat([page([19], header), page([255], data.subarray(0, 255)), page([5], data.subarray(255))]);
    const packets: Buffer[] = [], parser = new OggOpusPackets(1, (packet, samples) => { packets.push(packet); expect(samples).toBe(960); });
    for (let index = 0; index < stream.length; index += 3) parser.write(stream.subarray(index, index + 3));
    parser.end(); expect(packets).toEqual([data]);
    expect(() => new OggOpusPackets(2, () => {}).write(page([19], header))).toThrow();
  });
  it('拒绝超过单包时长和缓存限制的输入', () => {
    expect(() => opusSamples(Buffer.from([0x9b, 63]))).toThrow();
    expect(() => new AnnexBFrames(() => {}).write(Buffer.alloc(4 * 1024 * 1024 + 1))).toThrow();
    expect(() => new OggOpusPackets(1, () => {}).write(Buffer.from('invalid'))).not.toThrow();
    expect(() => new OggOpusPackets(1, () => {}).write(Buffer.alloc(128 * 1024 + 1))).toThrow();
  });
});
