import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const native = vi.hoisted(() => ({ calls: [] as string[], localCandidate: undefined as ((candidate: string, mid: string) => void) | undefined }));
vi.mock('node-datachannel', () => ({
  cleanup: vi.fn(),
  PeerConnection: class {
    private iceReady = false;
    private stateChanged?: (state: string) => void;
    onLocalDescription() {}
    onLocalCandidate(callback: (candidate: string, mid: string) => void) { native.localCandidate = callback; }
    onDataChannel() {}
    onStateChange(callback: (state: string) => void) { this.stateChanged = callback; }
    setRemoteDescription(_sdp: string, type: string) { native.calls.push(`remote:${type}`); }
    setLocalDescription(type: string) { native.calls.push(`local:${type}`); this.iceReady = true; }
    addRemoteCandidate(candidate: string) {
      if (!this.iceReady) throw new Error('Got a remote candidate without ICE transport');
      native.calls.push(`candidate:${candidate}`);
    }
    createDataChannel() {
      let onClosed: (() => void) | undefined;
      return { onOpen() {}, onMessage() {}, sendMessage() {}, isOpen: () => false,
        onClosed(callback: () => void) { onClosed = callback; }, close() { onClosed?.(); } };
    }
    close() { this.stateChanged?.('closed'); }
  },
}));
import { P2PPeer } from '../../src/common/cloud/p2p.js';
const peers: P2PPeer[] = [];
beforeEach(() => { native.calls.length = 0; native.localCandidate = undefined; });
afterEach(() => { for (const peer of peers.splice(0)) peer.close(); });
function create() {
  const failed = vi.fn(), send = vi.fn();
  const peer = new P2PPeer(1, [{ urls: ['stun:127.0.0.1:3478'] }], send, () => {}, failed);
  peers.push(peer); return { peer, failed, send };
}

it('应答端收到提前到达的候选时，先初始化本地 ICE transport 再添加候选', () => {
  const { peer, failed } = create();
  peer.handleSignal({ type: 'p2p.candidate', channelId: 1, candidate: 'early', mid: '0' });
  expect(native.calls).toEqual([]);
  peer.handleSignal({ type: 'p2p.offer', channelId: 1, sdp: 'fixture' });
  peer.handleSignal({ type: 'p2p.candidate', channelId: 1, candidate: 'late', mid: '0' });
  expect(native.calls).toEqual(['remote:offer', 'local:answer', 'candidate:early', 'candidate:late']);
  expect(failed).not.toHaveBeenCalled();
});

it('发起端收到 answer 后使用已有的 ICE transport 添加缓存候选', () => {
  const { peer, failed } = create();
  peer.offer();
  peer.handleSignal({ type: 'p2p.candidate', channelId: 1, candidate: 'early', mid: '0' });
  peer.handleSignal({ type: 'p2p.answer', channelId: 1, sdp: 'fixture' });
  expect(native.calls).toEqual(['local:offer', 'remote:answer', 'candidate:early']);
  expect(failed).not.toHaveBeenCalled();
});

it('发起端安装远端 SDP 后才公布本地候选，避免 DTLS 在指纹就绪前启动', () => {
  const { peer, failed, send } = create();
  peer.offer();
  native.localCandidate?.('early-local', '0');
  expect(send).not.toHaveBeenCalled();
  send.mockImplementation(() => expect(native.calls).toContain('remote:answer'));
  peer.handleSignal({ type: 'p2p.answer', channelId: 1, sdp: 'fixture' });
  native.localCandidate?.('late-local', '0');
  expect(send.mock.calls.map(([message]) => message)).toEqual([
    { type: 'p2p.candidate', channelId: 1, candidate: 'early-local', mid: '0' },
    { type: 'p2p.candidate', channelId: 1, candidate: 'late-local', mid: '0' },
  ]);
  expect(failed).not.toHaveBeenCalled();
});

it('关闭后不会发送尚未协商的本地候选', () => {
  const { peer, send } = create();
  peer.offer();
  native.localCandidate?.('pending', '0');
  peer.close();
  peer.handleSignal({ type: 'p2p.answer', channelId: 1, sdp: 'fixture' });
  native.localCandidate?.('after-close', '0');
  expect(send).not.toHaveBeenCalled();
});
