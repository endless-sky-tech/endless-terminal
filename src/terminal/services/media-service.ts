import { randomUUID, randomInt } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import ffmpeg from 'ffmpeg-static';
import { Audio, Video, PeerConnection, RtpPacketizationConfig, RtpPacketizer, H264RtpPacketizer, RtcpSrReporter, RtcpNackResponder, type Track, type IceServer } from 'node-datachannel';
import { DeviceError } from '../../common/device/protocol.js';
import { validateMediaConfig, h264ProfileLevelId, type MediaConfig, type MediaSession } from '../../common/device/media.js';
import { AnnexBFrames, OggOpusPackets } from '../media/encoded.js';
import { retainMediaPeer, retainMediaTrack } from '../../common/cloud/p2p.js';

interface Session {
  view: MediaSession; owner: string; scope: string; local: boolean; peer: PeerConnection;
  candidates: Array<{ candidate: string; mid: string }>; gatheringComplete: boolean;
  children: ChildProcess[]; resources: string[]; created: number; answered: boolean; closed: boolean; remoteCandidates: number;
  tracks: Track[]; runtime: ReturnType<typeof retainMediaPeer>;
  stopSources: Array<() => void>;
  closing?: Promise<void>;
}

/** RPC 只承载会话及 SDP/ICE；H264/Opus 通过 SRTP 传输，不进入 JPEG stream。 */
export class MediaService {
  generation = 0;
  private readonly sessions = new Map<string, Session>();
  private readonly failures = new Map<string, { owner: string; view: MediaSession; expires: number }>();
  private readonly resources = new Set<string>();
  private readonly closing = new Set<Promise<void>>();
  private readonly timer = setInterval(() => {
    for (const [id, failure] of this.failures) if (failure.expires <= Date.now()) this.failures.delete(id);
    for (const session of this.sessions.values()) if (['failed', 'closed', 'disconnected'].includes(session.view.state) ||
      (session.view.state !== 'connected' && Date.now() - session.created > 30000)) this.remove(session);
  }, 1000);
  constructor() { this.timer.unref(); }

  async open(config: MediaConfig, input: { sourceId: string; tracks: Array<'video' | 'audio'>; transportPolicy?: 'all' | 'relay' },
    context: { actor: string; requestScope: string; isLocal: boolean; signal: AbortSignal }, permissions: { video: boolean; audio: boolean }) {
    if (context.signal.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Media open cancelled');
    try { validateMediaConfig(config); } catch (error) { throw new DeviceError('INVALID_ARGUMENT', String(error)); }
    const source = config.sources.find(source => source.id === input.sourceId);
    if (!source) throw new DeviceError('UNAVAILABLE', 'Media source not configured');
    if (new Set(input.tracks).size !== input.tracks.length) throw new DeviceError('INVALID_ARGUMENT', 'Duplicate media tracks');
    for (const kind of input.tracks) {
      if (!permissions[kind]) throw new DeviceError('FORBIDDEN', `${kind} capability disabled`);
      if (!source[kind]) throw new DeviceError('UNAVAILABLE', `${kind} track not configured`);
    }
    if (input.transportPolicy === 'relay' && !config.iceServers.some(server => server.urls.some(url => url.startsWith('turn'))))
      throw new DeviceError('UNAVAILABLE', 'Relay policy requires TURN');
    if (this.sessions.size >= 16) throw new DeviceError('RESOURCE_BUSY', 'Media session limit reached');
    const resources = input.tracks.map(kind => `${kind}:${source[kind]!.kind === 'alsa' ? source[kind]!.path : canonicalPath(source[kind]!.path)}`);
    if (resources.some(resource => this.resources.has(resource))) throw new DeviceError('RESOURCE_BUSY', 'Media source is in use');
    const sessionId = randomUUID();
    const peer = new PeerConnection(`media-${sessionId}`, { iceServers: iceServers(config), disableAutoNegotiation: true, forceMediaTransport: true,
      portRangeBegin: config.portRangeBegin, portRangeEnd: config.portRangeEnd, iceTransportPolicy: input.transportPolicy ?? 'all' });
    const session: Session = { view: { sessionId, sourceId: source.id, tracks: input.tracks, state: 'new', framesSent: 0 }, owner: context.actor,
      scope: context.requestScope, local: context.isLocal, peer, resources, candidates: [], gatheringComplete: false, children: [], created: Date.now(),
      answered: false, closed: false, remoteCandidates: 0, tracks: [], stopSources: [], runtime: retainMediaPeer() };
    for (const resource of resources) this.resources.add(resource);
    this.sessions.set(sessionId, session);
    const abort = () => this.remove(session);
    context.signal.addEventListener('abort', abort, { once: true });
    const tracks: Array<{ track: Track; start(): void }> = [];
    let started = false;
    peer.onStateChange(state => {
      session.runtime.state(state);
      if (session.closed) return;
      session.view.state = state as MediaSession['state'];
      if (state === 'connected' && !started) { started = true; for (const track of tracks) track.start(); }
    });
    try {
      for (const kind of input.tracks) {
        const ssrc = randomInt(1, 0x7fffffff), payloadType = kind === 'video' ? 96 : 111;
        const configRtp = new RtpPacketizationConfig(ssrc, sessionId, payloadType, kind === 'video' ? 90000 : 48000);
        const media = kind === 'video' ? new Video(kind, 'SendOnly') : new Audio(kind, 'SendOnly');
        if (kind === 'video') (media as Video).addH264Codec(payloadType, `profile-level-id=${h264ProfileLevelId(source.video!)};packetization-mode=1;level-asymmetry-allowed=1`);
        else (media as Audio).addOpusCodec(payloadType, `minptime=10;useinbandfec=1;stereo=${source.audio!.channels === 2 ? 1 : 0}`);
        media.addSSRC(ssrc, sessionId, sessionId, kind);
        const track = peer.addTrack(media);
        session.tracks.push(track);
        retainMediaTrack(track);
        const packetizer = kind === 'video' ? new H264RtpPacketizer('StartSequence', configRtp, 1200) : new RtpPacketizer(configRtp);
        packetizer.addToChain(new RtcpSrReporter(configRtp)); packetizer.addToChain(new RtcpNackResponder(512));
        track.setMediaHandler(packetizer);
        const send = (frame: Buffer, samples: number) => {
          if (session.closed) return;
          if (track.isOpen() && track.sendMessageBinary(frame)) session.view.framesSent++;
          configRtp.timestamp = (configRtp.timestamp + samples) >>> 0;
        };
        if (source[kind]!.kind.endsWith('-file')) {
          const packets: Array<{ frame: Buffer; samples: number }> = [];
          const parser = kind === 'video'
            ? new AnnexBFrames(frame => packets.push({ frame, samples: Math.round(90000 / source.video!.fps) }))
            : new OggOpusPackets(source.audio!.channels, (frame, samples) => packets.push({ frame, samples }));
          // 原始 H264 没有可供 FFmpeg stream_loop seek 的时间戳，按帧时钟循环有界文件。
          const fd = openSync(source[kind]!.path, 'r');
          try {
            const info = fstatSync(fd);
            if (!info.isFile() || info.size < 1 || info.size > 32 * 1024 * 1024)
              throw new DeviceError('UNAVAILABLE', 'Media fixture must contain 1..33554432 bytes');
            const bytes = Buffer.alloc(64 * 1024);
            for (let offset = 0; offset < info.size;) {
              const length = readSync(fd, bytes, 0, Math.min(bytes.length, info.size - offset), offset);
              if (!length) throw new DeviceError('UNAVAILABLE', 'Cannot read media fixture');
              parser.write(bytes.subarray(0, length)); offset += length;
            }
            parser.end();
            if (!packets.length) throw new DeviceError('INVALID_ARGUMENT', 'Media fixture contains no frames');
          } finally { closeSync(fd); }
          tracks.push({ track, start: () => {
            let index = 0, ticks = 0, timer: ReturnType<typeof setTimeout>;
            const origin = performance.now(), rate = kind === 'video' ? 90000 : 48000;
            const next = () => {
              if (session.closed) return;
              const packet = packets[index];
              try { send(packet.frame, packet.samples); }
              catch (error) { session.view.error = String(error).slice(0, 1024); session.view.state = 'failed'; void this.remove(session); return; }
              ticks += packet.samples; index = (index + 1) % packets.length;
              timer = setTimeout(next, Math.max(0, origin + ticks * 1000 / rate - performance.now()));
            };
            session.stopSources.push(() => clearTimeout(timer));
            next();
          } });
          continue;
        }
        tracks.push({ track, start: () => {
          const input = source[kind]!;
          const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
          if (kind === 'video') args.push('-f', 'v4l2', '-input_format', 'h264', '-video_size', `${source.video!.width}x${source.video!.height}`, '-framerate', String(source.video!.fps), '-i', input.path);
          else args.push('-f', 'alsa', '-i', input.path);
          let parser: { write(bytes: Buffer): void };
          if (kind === 'video') {
            args.push('-an', '-c:v', 'copy', '-bsf:v', 'h264_metadata=aud=insert', '-flush_packets', '1', '-f', 'h264', 'pipe:1');
            parser = new AnnexBFrames(frame => send(frame, Math.round(90000 / source.video!.fps)));
          } else {
            args.push('-vn', '-ac', String(source.audio!.channels), '-ar', '48000', '-c:a', 'libopus', '-b:a', String(source.audio!.bitrate), '-application', 'lowdelay', '-frame_duration', '20', '-page_duration', '20000', '-flush_packets', '1', '-f', 'ogg', 'pipe:1');
            parser = new OggOpusPackets(source.audio!.channels, send);
          }
          const child = spawn(typeof ffmpeg === 'string' ? ffmpeg : 'ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
          session.children.push(child);
          let error = '';
          child.stderr?.on('data', data => { error = (error + data.toString()).slice(-1024); });
          child.stdout?.on('data', data => { try { parser.write(data); } catch (failure) { session.view.error = String(failure).slice(0, 1024); session.view.state = 'failed'; this.remove(session); } });
          child.on('error', failure => { session.view.error = failure.message.slice(0, 1024); session.view.state = 'failed'; this.remove(session); });
          child.on('exit', () => { if (!session.closed) { session.view.error = error || 'Media producer stopped'; session.view.state = 'failed'; this.remove(session); } });
        } });
      }
      peer.onLocalCandidate((candidate, mid) => { if (session.candidates.length < 128) session.candidates.push({ candidate, mid }); });
      peer.onGatheringStateChange(state => { session.gatheringComplete = state === 'complete'; });
      const sdp = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => { context.signal.removeEventListener('abort', cancelled); reject(new DeviceError('REQUEST_TIMEOUT', 'Media SDP timed out')); }, 10000);
        const cancelled = () => { clearTimeout(timer); reject(new DeviceError('OPERATION_CANCELLED', 'Media open cancelled')); };
        context.signal.addEventListener('abort', cancelled, { once: true });
        peer.onLocalDescription((sdp, type) => { if (type === 'offer') { clearTimeout(timer); context.signal.removeEventListener('abort', cancelled); resolve(sdp); } });
        peer.setLocalDescription('offer');
      });
      if (context.signal.aborted) throw new DeviceError('OPERATION_CANCELLED', 'Media open cancelled');
      return { session: { ...session.view }, sdp, iceServers: config.iceServers };
    } catch (error) { this.remove(session); throw error; }
    finally { context.signal.removeEventListener('abort', abort); }
  }
  require(id: string, owner: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new DeviceError('SESSION_NOT_FOUND', 'Media session not found');
    if (session.owner !== owner) throw new DeviceError('FORBIDDEN', 'Media session belongs to another client');
    return session;
  }
  answer(id: string, sdp: string, owner: string) {
    const session = this.require(id, owner);
    if (session.answered) throw new DeviceError('INVALID_ARGUMENT', 'Media answer already set');
    try { session.peer.setRemoteDescription(sdp, 'answer'); session.answered = true; }
    catch { this.remove(session); throw new DeviceError('INVALID_ARGUMENT', 'Invalid media answer'); }
    return { session: { ...session.view } };
  }
  candidate(id: string, candidate: string, mid: string, owner: string) {
    const session = this.require(id, owner);
    if (!session.answered || session.remoteCandidates >= 128) throw new DeviceError('INVALID_ARGUMENT', 'ICE candidate state or limit exceeded');
    try { session.peer.addRemoteCandidate(candidate, mid); } catch { throw new DeviceError('INVALID_ARGUMENT', 'Invalid ICE candidate'); }
    session.remoteCandidates++;
    return { accepted: true };
  }
  status(id: string, owner: string) {
    const failure = this.failures.get(id);
    if (failure) {
      if (failure.owner !== owner) throw new DeviceError('FORBIDDEN', 'Media session belongs to another client');
      return { session: failure.view, candidates: [], gatheringComplete: true };
    }
    const session = this.require(id, owner);
    return { session: { ...session.view }, candidates: session.candidates, gatheringComplete: session.gatheringComplete };
  }
  async closeSession(id: string, owner: string) { await this.remove(this.require(id, owner)); return { closed: true }; }
  closeScope(scope: string) { for (const session of this.sessions.values()) if (session.scope === scope) this.remove(session); }
  closeRemote() { this.generation++; for (const session of this.sessions.values()) if (!session.local) this.remove(session); }
  closeOwner(owner: string) { for (const session of this.sessions.values()) if (session.owner === owner) this.remove(session); }
  reset() { this.generation++; for (const session of this.sessions.values()) this.remove(session); }
  permissions(permissions: { video: boolean; audio: boolean }) {
    this.generation++;
    for (const session of this.sessions.values()) if (session.view.tracks.some(kind => !permissions[kind])) this.remove(session);
  }
  close() { clearInterval(this.timer); this.reset(); }
  async drained() { await Promise.all(this.closing); }
  busy(path: string): boolean { return this.resources.has(`video:${canonicalPath(path)}`); }
  private remove(session: Session): Promise<void> {
    if (session.closed) return session.closing ?? Promise.resolve();
    session.closed = true;
    for (const stop of session.stopSources) stop();
    if (session.view.state === 'failed') {
      if (this.failures.size >= 64) this.failures.delete(this.failures.keys().next().value!);
      this.failures.set(session.view.sessionId, { owner: session.owner, view: { ...session.view }, expires: Date.now() + 30000 });
    }
    const closing = session.closing = Promise.all(session.children.map(child => new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000); timer.unref();
      child.once('close', () => { clearTimeout(timer); resolve(); }); child.kill('SIGTERM');
    }))).then(() => { for (const resource of session.resources) this.resources.delete(resource); });
    this.closing.add(closing); void closing.finally(() => this.closing.delete(closing));
    for (const track of session.tracks) track.close();
    session.runtime.release();
    session.peer.close(); this.sessions.delete(session.view.sessionId);
    return closing;
  }
}
function canonicalPath(path: string): string { try { return realpathSync(path); } catch { return resolve(path); } }
function iceServers(config: MediaConfig): Array<string | IceServer> {
  return config.iceServers.flatMap(server => server.urls.map(url => {
    if (url.startsWith('stun:')) return url;
    const parsed = new URL(url.replace(/^(turns?):/, '$1://'));
    return { hostname: parsed.hostname.replace(/^\[|\]$/g, ''), port: Number(parsed.port || (parsed.protocol === 'turns:' ? 5349 : 3478)),
      username: server.username, password: server.credential, relayType: parsed.protocol === 'turns:' ? 'TurnTls' : parsed.searchParams.get('transport') === 'tcp' ? 'TurnTcp' : 'TurnUdp' } as IceServer;
  }));
}
