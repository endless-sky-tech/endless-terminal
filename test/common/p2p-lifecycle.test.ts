import { afterEach, expect, it, vi } from 'vitest';
const native = vi.hoisted(() => ({
  closed: undefined as (() => void) | undefined,
  received: undefined as ((channel: any) => void) | undefined,
  channelClosed: [] as Array<() => void>,
  channelClose: vi.fn(), opened: [] as Array<() => void>, cleanup: vi.fn(),
  ready: [] as Array<(message: string) => void>, peerClose: vi.fn(),
}));
vi.mock('node-datachannel', () => ({
  cleanup: native.cleanup,
  PeerConnection: class {
    onLocalDescription() {}
    onLocalCandidate() {}
    onDataChannel(callback: (channel: any) => void) { native.received = callback; }
    onStateChange(callback: (state: string) => void) { native.closed = () => callback('closed'); }
    close() { native.peerClose(); }
    state() { return 'connected'; }
    setLocalDescription() {}
    createDataChannel() {
      return { onOpen(callback: () => void) { native.opened.push(callback); }, close: native.channelClose,
        onMessage(callback: (message: string) => void) { native.ready.push(callback); }, sendMessage() {}, isOpen: () => false,
        onClosed(callback: () => void) { native.channelClosed.push(callback); } };
    }
  },
}));
import { P2PPeer, retainMediaPeer, retainMediaTrack, shutdownP2PRuntime } from '../../src/common/cloud/p2p.js';
afterEach(() => vi.useRealTimers());

it('全局原生清理等待 Peer、握手通道与媒体轨道的关闭回调完成，不以固定延迟推断成功', async () => {
  vi.useFakeTimers();
  const media = retainMediaPeer();
  let trackClosed!: () => void;
  retainMediaTrack({ onClosed(callback: () => void) { trackClosed = callback; } } as Parameters<typeof retainMediaTrack>[0]);
  const peer = new P2PPeer(1, [{ urls: ['stun:127.0.0.1:3478'] }], () => {}, () => {}, () => {});
  peer.offer();
  expect(peer.connected()).toBe(false);
  native.ready[0]('endlesst.ready');
  expect(peer.connected()).toBe(true);
  // 两端立即关闭握手通道会让较慢的一端漏掉原生关闭事件。
  for (const opened of native.opened) opened();
  const accepted = { getLabel: () => 'endlesst.handshake', close: native.channelClose,
    onOpen(callback: () => void) { native.opened.push(callback); }, onMessage() {}, sendMessage() {}, isOpen: () => false,
    onClosed(callback: () => void) { native.channelClosed.push(callback); } };
  native.received?.(accepted);
  expect(native.channelClose).not.toHaveBeenCalled();
  peer.close();
  media.release();
  expect(native.channelClose).toHaveBeenCalledTimes(2);
  expect(native.peerClose).not.toHaveBeenCalled();
  // Peer 关闭后才送达的通道也要显式关闭并等待其独立回调。
  native.received?.({ ...accepted });
  expect(native.channelClose).toHaveBeenCalledTimes(3);
  const shutdown = shutdownP2PRuntime();
  await vi.advanceTimersByTimeAsync(500);
  expect(native.cleanup).not.toHaveBeenCalled();
  native.channelClosed[0]?.();
  await vi.advanceTimersByTimeAsync(500);
  expect(native.cleanup).not.toHaveBeenCalled();
  native.channelClosed[1]?.();
  await vi.advanceTimersByTimeAsync(500);
  expect(native.cleanup).not.toHaveBeenCalled();
  native.channelClosed[2]?.();
  await vi.runAllTimersAsync();
  expect(native.peerClose).toHaveBeenCalledOnce();
  native.closed?.();
  await vi.runAllTimersAsync();
  expect(native.cleanup).not.toHaveBeenCalled();
  media.state('closed');
  await vi.runAllTimersAsync();
  expect(native.cleanup).not.toHaveBeenCalled();
  trackClosed();
  await vi.runAllTimersAsync();
  await shutdown;
  expect(native.cleanup).toHaveBeenCalledOnce();
});
