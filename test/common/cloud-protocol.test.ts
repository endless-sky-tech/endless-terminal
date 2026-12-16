import { describe, it, expect, vi } from 'vitest';
import { officialCloudUrl } from '../../src/common/cloud/official.js';
import {
  CLOUD_PROTOCOL_VERSION,
  decodeDataFrame,
  encodeDataFrame,
  normalizeCloudUrl,
  parseCloudMessage,
} from '../../src/common/cloud/protocol.js';
import { generateDeviceId, isValidDeviceId } from '../../src/common/identity.js';

describe('cloud 协议数据帧', () => {
  it('编码/解码往返', () => {
    const payload = Buffer.from('hello serial \x00\x01\xff');
    const frame = encodeDataFrame(0xdeadbeef, payload);
    expect(frame.length).toBe(4 + payload.length);
    const decoded = decodeDataFrame(frame);
    expect(decoded?.channelId).toBe(0xdeadbeef);
    expect(decoded?.payload.equals(payload)).toBe(true);
  });

  it('拒绝非法通道号与短帧', () => {
    expect(() => encodeDataFrame(0, Buffer.alloc(1))).toThrow();
    expect(() => encodeDataFrame(0x1_0000_0000, Buffer.alloc(1))).toThrow();
    expect(decodeDataFrame(Buffer.from([0, 0, 0]))).toBeUndefined();
  });
});

describe('cloud 控制消息', () => {
  it('解析合法消息', () => {
    const message = parseCloudMessage(JSON.stringify({ type: 'hello', v: CLOUD_PROTOCOL_VERSION, role: 'agent', deviceId: generateDeviceId(), token: 't' }));
    expect(message?.type).toBe('hello');
    const opened = parseCloudMessage(JSON.stringify({
      type: 'channel.opened', requestId: '12345678-1234-1234-1234-123456789012',
      ok: true, transport: 'p2p', channelId: 5,
      iceServers: [{ urls: ['stun:1.2.3.4:3478'] }],
    }));
    expect(opened?.type).toBe('channel.opened');
    expect(opened && 'svrToken' in opened).toBe(false);
  });

  it('丢弃非法消息', () => {
    expect(parseCloudMessage('not json')).toBeUndefined();
    expect(parseCloudMessage(JSON.stringify({ type: 'hello' }))).toBeUndefined();
    expect(parseCloudMessage(JSON.stringify({ type: 'register', deviceId: 'bad-id', name: 'n', version: '1', capabilities: [], p2p: true }))).toBeUndefined();
    expect(parseCloudMessage(JSON.stringify({ type: 'p2p.candidate', channelId: 1, candidate: '', mid: '0' }))).toBeUndefined();
    expect(parseCloudMessage(JSON.stringify({ type: 'p2p.offer', channelId: 1, sdp: 'v=0' }))?.type).toBe('p2p.offer');
  });

  it('两个 channel.open 变体按字段区分', () => {
    const fromClient = parseCloudMessage(JSON.stringify({
      type: 'channel.open', requestId: '12345678', deviceId: generateDeviceId(), transport: 'auto',
    }));
    expect(fromClient && 'deviceId' in fromClient).toBe(true);
    const forAgent = parseCloudMessage(JSON.stringify({ type: 'channel.open', channelId: 9, transport: 'relay' }));
    expect(forAgent && 'channelId' in forAgent).toBe(true);
  });
});

describe('deviceId 与 cloud 地址', () => {
  it('官方连接默认使用 Terminal 域名，允许本机测试覆盖', () => {
    try {
      vi.stubEnv('ENDLESST_OFFICIAL_CLOUD_URL', undefined);
      expect(officialCloudUrl()).toBe('wss://terminal.endless-sky-tech.com');
      expect(normalizeCloudUrl(officialCloudUrl())).toBe('wss://terminal.endless-sky-tech.com/cloud');
      vi.stubEnv('ENDLESST_OFFICIAL_CLOUD_URL', 'ws://127.0.0.1:38767');
      expect(officialCloudUrl()).toBe('ws://127.0.0.1:38767');
    } finally { vi.unstubAllEnvs(); }
  });

  it('generateDeviceId 生成合法唯一 ID', () => {
    for (let i = 0; i < 20; i++) expect(isValidDeviceId(generateDeviceId())).toBe(true);
    expect(isValidDeviceId('dev-xyz')).toBe(false);
    expect(isValidDeviceId('dev-00000000000000000')).toBe(false);
  });

  it('normalizeCloudUrl 补全 /cloud 路径并要求远程加密', () => {
    expect(normalizeCloudUrl('ws://127.0.0.1:38767')).toBe('ws://127.0.0.1:38767/cloud');
    expect(normalizeCloudUrl('wss://h/sub/')).toBe('wss://h/sub/cloud');
    expect(() => normalizeCloudUrl('ws://h:38767')).toThrow(/wss/);
    expect(() => normalizeCloudUrl('http://h:1')).toThrow();
    expect(() => normalizeCloudUrl('not a url')).toThrow();
  });

  it('云平台采用协议 8', () => {
    expect(CLOUD_PROTOCOL_VERSION).toBe(8);
  });
});
