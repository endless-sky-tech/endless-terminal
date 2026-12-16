/** 浏览器只接收设备音视频；SDP/ICE 经过已有 RPC，RTP/SRTP 由浏览器处理。 */
export class BrowserMediaClient {
  constructor({ rpc, element, onState = () => {} }) {
    this.rpc = rpc; this.element = element; this.onState = onState; this.current = null;
  }
  get sessionId() { return this.current?.sessionId; }
  get peer() { return this.current?.peer; }
  async start(sourceId, tracks, transportPolicy = 'all') {
    await this.stop();
    const current = { closed: false, sessionId: null, peer: null, poll: null, timeout: null, candidates: new Set(), pending: [], answered: false };
    this.current = current;
    this.onState('connecting');
    const fail = error => { if (!current.closed) { this.onState('failed', error.message); void this.stop(); } };
    try {
      const offer = await this.rpc.call('media.session.open', { sourceId, tracks, transportPolicy }, { deadlineMs: 15000 });
      current.sessionId = offer.session.sessionId;
      if (current.closed) { await this.rpc.call('media.session.close', { sessionId: current.sessionId }).catch(() => {}); return; }
      const peer = current.peer = new RTCPeerConnection({ iceServers: offer.iceServers, iceTransportPolicy: transportPolicy });
      const stream = new MediaStream();
      this.element.srcObject = stream;
      peer.ontrack = event => {
        if (current.closed) return;
        stream.addTrack(event.track);
        this.element.play().catch(error => { if (error.name !== 'NotAllowedError' && !current.closed) fail(error); });
      };
      const sendCandidate = async candidate => {
        if (!current.closed) await this.rpc.call('media.session.candidate', { sessionId: current.sessionId, candidate: candidate.candidate, mid: candidate.sdpMid });
      };
      peer.onicecandidate = event => {
        if (!event.candidate || current.closed) return;
        if (!current.answered) current.pending.push(event.candidate);
        else void sendCandidate(event.candidate).catch(fail);
      };
      peer.onconnectionstatechange = () => {
        if (current.closed) return;
        if (peer.connectionState === 'connected') { clearTimeout(current.timeout); this.onState('connected'); }
        else if (['failed', 'disconnected', 'closed'].includes(peer.connectionState)) fail(new Error('Media connection closed'));
      };
      await peer.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);
      if (current.closed) return;
      await this.rpc.call('media.session.answer', { sessionId: current.sessionId, sdp: answer.sdp });
      current.answered = true;
      for (const candidate of current.pending.splice(0)) await sendCandidate(candidate);
      const poll = async () => {
        if (current.closed) return;
        try {
          const status = await this.rpc.call('media.session.status', { sessionId: current.sessionId });
          if (current.closed) return;
          if (['failed', 'closed', 'disconnected'].includes(status.session.state)) throw new Error(status.session.error ?? 'Media source stopped');
          for (const candidate of status.candidates) {
            const key = `${candidate.mid}:${candidate.candidate}`;
            if (!current.candidates.has(key)) { await peer.addIceCandidate({ candidate: candidate.candidate, sdpMid: candidate.mid }); current.candidates.add(key); }
          }
          // 即使 ICE 已收集完也继续检查设备采集错误和服务端权限撤销。
          if (!current.closed) current.poll = setTimeout(poll, peer.connectionState === 'connected' ? 1000 : 200);
        } catch (error) { fail(error); }
      };
      current.timeout = setTimeout(() => fail(new Error('Media connection timed out')), 20000);
      await poll();
    } catch (error) { fail(error); throw error; }
  }
  async stop({ notify = true } = {}) {
    const current = this.current;
    if (!current) return;
    current.closed = true; this.current = null;
    clearTimeout(current.poll); clearTimeout(current.timeout);
    if (current.peer) { current.peer.ontrack = current.peer.onicecandidate = current.peer.onconnectionstatechange = null; current.peer.close(); }
    this.element.srcObject?.getTracks().forEach(track => track.stop());
    this.element.srcObject = null;
    if (notify && current.sessionId) await this.rpc.call('media.session.close', { sessionId: current.sessionId }, { deadlineMs: 2000 }).catch(() => {});
  }
}
