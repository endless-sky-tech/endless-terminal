import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
import { CloudStore } from '../../src/cloud/store.js';
import { CloudMetrics } from '../../src/cloud/metrics.js';
import { RelayScheduler } from '../../src/cloud/relay.js';
import { ChannelManager } from '../../src/cloud/channels.js';
import { applyOverrides, DEFAULT_CLOUD_LIMITS, type CloudConfig } from '../../src/cloud/config.js';
import { decodeDataFrame, encodeDataFrame, parseCloudMessage } from '../../src/common/cloud/protocol.js';

const emptyActive = { relay: 0, p2p: 0, turn: 0, relayMs: 0, p2pMs: 0, turnMs: 0 };
const noLimits = { bytesPerSecond: null, monthlyBytes: null };
let directory: string, store: CloudStore;
const closes: Array<() => void> = [];
beforeEach(async () => {
  directory = await mkdtemp(join(process.cwd(), 'test/.tmp-traffic-test-'));
  store = new CloudStore(join(directory, 'cloud.db'), directory); store.open();
});
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) close();
  vi.useRealTimers(); store.close(); await rm(directory, { recursive: true, force: true });
});

describe('中继用量与跨月计量', () => {
  it('默认只监测、没有金额或总额度，双向载荷只累计一次', () => {
    const metrics = new CloudMetrics(store, noLimits);
    metrics.relay(1024, 'upload'); metrics.relay(2048, 'download');
    expect(metrics.snapshot(emptyActive).relay).toMatchObject({ uploadBytes: 1024, downloadBytes: 2048, usedBytes: 3072, limitBytes: null, bytesPerSecond: null, alert: 'unconfigured' });
    expect(metrics.snapshot(emptyActive).connections.p2pSuccessRate).toBeNull();
  });
  it('累计时长按 UTC 月份拆分，跨年也不会把上月时长移到新月', () => {
    const metrics = new CloudMetrics(store, noLimits);
    metrics.duration('p2p', Date.parse('2026-12-31T23:59:59Z'), Date.parse('2027-01-01T00:00:02Z'));
    expect(store.cloudMetrics('2026-12')['p2p.durationMs']).toBe(1000);
    expect(store.cloudMetrics('2027-01')['p2p.durationMs']).toBe(2000);
    metrics.duration('relay', Date.parse('2026-01-31T23:59:59Z'), Date.parse('2026-03-01T00:00:01Z'));
    expect(store.cloudMetrics('2026-02')['relay.durationMs']).toBe(28 * 24 * 3600 * 1000);
  });
  it('流量告警在 80% 和 100% 边界变化，零额度明确暂停新增中继', () => {
    const metrics = new CloudMetrics(store, { ...noLimits, monthlyBytes: 100 });
    metrics.relay(79, 'upload'); expect(metrics.snapshot(emptyActive).relay.alert).toBe('normal');
    metrics.relay(1, 'download'); expect(metrics.snapshot(emptyActive).relay.alert).toBe('warning');
    metrics.relay(20, 'upload'); expect(metrics.snapshot(emptyActive).relay.alert).toBe('exceeded');
    expect(new CloudMetrics(store, { ...noLimits, monthlyBytes: 0 }).snapshot(emptyActive).relay.alert).toBe('exceeded');
  });
  it('新月份额度重新计量，上月统计仍可查询', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-31T23:59:59Z'));
    const metrics = new CloudMetrics(store, { ...noLimits, monthlyBytes: 100 });
    metrics.relay(100, 'upload'); expect(metrics.snapshot(emptyActive).relay.alert).toBe('exceeded');
    vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
    expect(metrics.snapshot(emptyActive)).toMatchObject({ period: '2026-11', relay: { usedBytes: 0, alert: 'normal' } });
    expect(store.cloudMetrics('2026-10')['relay.uploadBytes']).toBe(100);
  });
  it('近期速率窗口过期后归零，持久累计保持不变', () => {
    vi.useFakeTimers();
    const metrics = new CloudMetrics(store, noLimits); metrics.relay(3000, 'download');
    expect(metrics.snapshot(emptyActive).relay.recentBytesPerSecond).toBe(100);
    vi.advanceTimersByTime(30_000);
    expect(metrics.snapshot(emptyActive).relay.recentBytesPerSecond).toBe(0);
    expect(metrics.snapshot(emptyActive).relay.usedBytes).toBe(3000);
  });
  it('非法流量值既不改变账本，也不污染近期速率', () => {
    const metrics = new CloudMetrics(store, noLimits);
    for (const value of [-1, 0, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) metrics.relay(value, 'upload');
    expect(metrics.snapshot(emptyActive).relay).toMatchObject({ usedBytes: 0, recentBytesPerSecond: 0 });
  });
  it('进程重启后统计保持，不把非法计数写进数据库', () => {
    store.recordCloudMetric('relay.uploadBytes', 42, '2026-10');
    for (const value of [-1, 0, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) store.recordCloudMetric('relay.uploadBytes', value, '2026-10');
    store.close(); store = new CloudStore(join(directory, 'cloud.db'), directory); store.open();
    expect(store.cloudMetrics('2026-10')).toEqual({ 'relay.uploadBytes': 42 });
  });
  it('大计数饱和到安全整数，聚合失败原因不会泄漏输入内容', () => {
    const metrics = new CloudMetrics(store, noLimits);
    metrics.count('relay.uploadBytes', Number.MAX_SAFE_INTEGER); metrics.count('relay.uploadBytes', 100);
    metrics.reject('DEVICE_OFFLINE'); metrics.reject('secret-token-and-ip-1.2.3.4');
    const snapshot = metrics.snapshot(emptyActive);
    expect(snapshot.relay.usedBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(snapshot.connections.failureReasons).toEqual({ DEVICE_OFFLINE: 1, AGENT_UNAVAILABLE: 1 });
    expect(JSON.stringify(snapshot)).not.toContain('secret-token');
  });
  it('配置拒绝负数、小数和拼错字段，空配置保持监测模式', () => {
    const config: CloudConfig = { token: 'test-token', adminOrigin: '', name: 'fixture', stunAddr: '', stunPort: 3478, limits: DEFAULT_CLOUD_LIMITS, relay: noLimits };
    expect(applyOverrides(config, {}).relay).toEqual(noLimits);
    for (const relay of [{ bytesPerSecond: -1 }, { bytesPerSecond: 0 }, { bytesPerSecond: 1024.5 }, { monthlyBytes: -1 }, { monthlyBytes: 1.5 }, { monthlyBytes: Number.MAX_SAFE_INTEGER + 1 }, { monthBytes: 100 }]) {
      expect(() => applyOverrides(config, { relay } as unknown as Partial<CloudConfig>)).toThrow();
    }
  });
});

describe('透明中继总限速与队列保护', () => {
  function scheduler(rate: number | null, overflow = vi.fn()) {
    const value = new RelayScheduler(rate, overflow); closes.push(() => value.close()); return value;
  }
  it('没有限速时立即转发，不复制或修改载荷', () => {
    const send = vi.fn(), bytes = Buffer.from([0, 255, 10, 0]);
    scheduler(null).push(1, bytes, send); expect(send).toHaveBeenCalledExactlyOnceWith(bytes);
  });
  it('全局令牌控制总带宽，分片后字节顺序和内容不变', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const chunks: Buffer[] = [], value = scheduler(1024), payload = Buffer.alloc(2048, 17);
    value.push(1, payload, bytes => chunks.push(bytes));
    expect(Buffer.concat(chunks).length).toBe(102);
    vi.advanceTimersByTime(1000);
    expect(Buffer.concat(chunks).length).toBeLessThanOrEqual(1126);
    vi.advanceTimersByTime(1100); expect(Buffer.concat(chunks)).toEqual(payload);
  });
  it('大载荷不会长期饿死另一条通道，双向数据各回到自己的接收端', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const value = scheduler(1024), upload: Buffer[] = [], download: Buffer[] = [], small: Buffer[] = [];
    value.push(1, Buffer.alloc(4096, 1), part => upload.push(part));
    value.push(1, Buffer.alloc(40, 2), part => download.push(part));
    value.push(2, Buffer.alloc(20, 3), part => small.push(part));
    vi.advanceTimersByTime(200); expect(Buffer.concat(small)).toEqual(Buffer.alloc(20, 3));
    vi.advanceTimersByTime(4200);
    expect(Buffer.concat(upload)).toEqual(Buffer.alloc(4096, 1)); expect(Buffer.concat(download)).toEqual(Buffer.alloc(40, 2));
  });
  it('关闭通道后清除未转发数据，不污染相同通道号的新连接', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const value = scheduler(1024), oldSend = vi.fn(), newSend = vi.fn();
    value.push(1, Buffer.alloc(2048), oldSend); const count = oldSend.mock.calls.length;
    value.drop(1); value.push(1, Buffer.from('new'), newSend); vi.advanceTimersByTime(3000);
    expect(oldSend).toHaveBeenCalledTimes(count);
    expect(Buffer.concat(newSend.mock.calls.map(([part]) => part))).toEqual(Buffer.from('new'));
  });
  it('单通道队列溢出只断该通道，总队列溢出也能释放内存', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const overflow = vi.fn(), value = scheduler(1024, overflow), send = vi.fn();
    value.push(1, Buffer.alloc(16 * 1024 * 1024 + 1), send);
    expect(overflow).toHaveBeenCalledExactlyOnceWith(1); expect(send).not.toHaveBeenCalled();
    for (let id = 2; id <= 6; id++) value.push(id, Buffer.alloc(16 * 1024 * 1024), send);
    expect(overflow).toHaveBeenLastCalledWith(6);
    value.close(); const count = send.mock.calls.length; vi.advanceTimersByTime(5000);
    expect(send).toHaveBeenCalledTimes(count); expect(vi.getTimerCount()).toBe(0);
  });
});

describe('通道计量的归属和生命周期', () => {
  function socket() { return { OPEN: 1, readyState: 1, bufferedAmount: 0, send: vi.fn() } as unknown as WebSocket; }
  function manager(rate: number | null = null) {
    const metrics = new CloudMetrics(store, noLimits);
    const value = new ChannelManager({ relay: { ...noLimits, bytesPerSecond: rate }, onRelay: (_a, _c, bytes, direction) => metrics.relay(bytes, direction), onReady: transport => metrics.count(transport + '.connected'), onClosed: (transport, start, end) => metrics.duration(transport, start, end), onP2PFailure: () => metrics.count('p2p.failed') });
    closes.push(() => value.close()); return { value, metrics };
  }
  async function open(value: ChannelManager, agent: WebSocket, cli: WebSocket | undefined, transport: 'relay' | 'p2p' = 'relay', channelId = 42) {
    const pending = value.openChannel(agent, { channelId, transport }, cli);
    expect(value.resolveAck(channelId, agent, { ok: true })).toBe(true); expect((await pending).ok).toBe(true); return channelId;
  }
  it('CLI 重复确认只计一次，Agent 和旁观连接无法确认别人的通道', async () => {
    const { value, metrics } = manager(), agent = socket(), cli = socket(); await open(value, agent, cli);
    expect(value.ready(agent, 42)).toBe(false); expect(value.ready(socket(), 42)).toBe(false);
    expect(metrics.snapshot(value.activeUsage()).connections.relay).toBe(0);
    value.ready(cli, 42); value.ready(cli, 42);
    expect(metrics.snapshot(value.activeUsage()).connections).toMatchObject({ relay: 1, activeRelay: 1 });
  });
  it('仅实际转发的有效中继计量，未知通道、伪造来源和 P2P 帧不计费', async () => {
    const { value, metrics } = manager(), agent = socket(), cli = socket(); await open(value, agent, cli);
    expect(value.routeFrame(socket(), encodeDataFrame(42, Buffer.alloc(99)))).toBe(false);
    expect(value.routeFrame(cli, encodeDataFrame(41, Buffer.alloc(99)))).toBe(false);
    expect(value.routeFrame(cli, Buffer.alloc(4))).toBe(false);
    value.routeFrame(cli, encodeDataFrame(42, Buffer.from('abc')));
    value.routeFrame(agent, encodeDataFrame(42, Buffer.from('defgh')));
    await open(value, agent, cli, 'p2p', 43);
    expect(value.routeFrame(cli, encodeDataFrame(43, Buffer.alloc(99)))).toBe(false);
    expect(metrics.snapshot(emptyActive).relay).toMatchObject({ uploadBytes: 3, downloadBytes: 5, usedBytes: 8 });
  });
  it('未绑定 CLI、关闭的对端和缓冲溢出都不计入实际转发字节', async () => {
    const { value, metrics } = manager(), agent = socket(), cli = socket(); await open(value, agent, undefined);
    value.routeFrame(agent, encodeDataFrame(42, Buffer.alloc(100)));
    value.attachClient(42, cli); Object.assign(cli, { readyState: 3 });
    value.routeFrame(agent, encodeDataFrame(42, Buffer.alloc(100)));
    Object.assign(cli, { readyState: 1, bufferedAmount: 16 * 1024 * 1024 });
    value.routeFrame(agent, encodeDataFrame(42, Buffer.alloc(100)));
    expect(value.channelCount()).toBe(0); expect(metrics.snapshot(emptyActive).relay.usedBytes).toBe(0);
  });
  it('P2P 错误只有所属通道的一次失败计数，失败后不能再确认成功', async () => {
    const { value, metrics } = manager(), agent = socket(), cli = socket(); await open(value, agent, cli, 'p2p');
    const error = { type: 'p2p.error' as const, channelId: 42, error: 'ICE_TIMEOUT' };
    expect(value.routeSignal(socket(), error)).toBe(false); value.routeSignal(cli, error); value.routeSignal(agent, error);
    expect(value.ready(cli, 42)).toBe(false);
    expect(metrics.snapshot(emptyActive).connections).toMatchObject({ p2pFailed: 1, p2p: 0, p2pSuccessRate: 0 });
  });
  it('连接成功后的 P2P 断开不算建立失败，时长在关闭时只落库一次', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
    const { value, metrics } = manager(), agent = socket(), cli = socket(); await open(value, agent, cli, 'p2p'); value.ready(cli, 42);
    vi.advanceTimersByTime(1234); value.routeSignal(agent, { type: 'p2p.error', channelId: 42, error: 'disconnected' });
    expect(metrics.snapshot(value.activeUsage()).connections).toMatchObject({ p2pDurationMs: 1234, p2pFailed: 0 });
    value.closeChannel(42); value.closeChannel(42);
    expect(metrics.snapshot(value.activeUsage()).connections).toMatchObject({ p2pDurationMs: 1234, activeP2p: 0 });
  });
  it('跨月活动快照只计新月时长，关闭后不重复叠加', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-31T23:59:59Z'));
    const { value, metrics } = manager(), agent = socket(), cli = socket(); await open(value, agent, cli); value.ready(cli, 42);
    vi.advanceTimersByTime(3000); expect(metrics.snapshot(value.activeUsage()).connections.relayDurationMs).toBe(2000);
    value.closeChannel(42); expect(metrics.snapshot(value.activeUsage()).connections.relayDurationMs).toBe(2000);
    expect(store.cloudMetrics('2026-10')['relay.durationMs']).toBe(1000);
  });
  it('限速下双向流量不串方向，关闭后未送达字节不计入账本', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { value, metrics } = manager(1024), agent = socket(), cli = socket(); await open(value, agent, cli);
    (agent.send as ReturnType<typeof vi.fn>).mockClear();
    value.routeFrame(cli, encodeDataFrame(42, Buffer.alloc(500, 11))); value.routeFrame(agent, encodeDataFrame(42, Buffer.alloc(500, 22)));
    vi.advanceTimersByTime(300);
    const upload = (agent.send as ReturnType<typeof vi.fn>).mock.calls.filter(([frame]) => Buffer.isBuffer(frame)).map(([frame]) => decodeDataFrame(frame)!.payload);
    expect(Buffer.concat(upload).every(byte => byte === 11)).toBe(true);
    const used = metrics.snapshot(emptyActive).relay.usedBytes;
    value.closeChannel(42); vi.advanceTimersByTime(5000);
    expect(metrics.snapshot(emptyActive).relay.usedBytes).toBe(used); expect(used).toBeLessThan(1000);
  });
  it('待确认通道占用并发名额，断线立即释放预留且停止确认计时器', async () => {
    vi.useFakeTimers(); const { value } = manager(), agent = socket(), cli = socket();
    const pending = value.openChannel(agent, { channelId: 42, transport: 'relay' }, cli);
    expect(value.countForCli(cli)).toBe(1); expect(value.countForAgent(agent)).toBe(1);
    value.closeChannelsOf(cli, 'disconnect'); expect(await pending).toMatchObject({ ok: false });
    expect(value.countIncludingPending()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it('确认消息校验通道号，非法消息被丢弃', () => {
    expect(parseCloudMessage('{"type":"channel.ready","channelId":42}')).toEqual({ type: 'channel.ready', channelId: 42 });
    for (const id of [0, -1, 0.5, 0x100000000, '42']) expect(parseCloudMessage(JSON.stringify({ type: 'channel.ready', channelId: id }))).toBeUndefined();
  });
});
