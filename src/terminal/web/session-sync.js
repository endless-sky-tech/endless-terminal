import { DeviceRpcClient, decodeDeviceFrame } from './device-rpc.js';
import { t } from './i18n.js';

/** 会话目录通过 RPC 推送；每个参与端持有自己的订阅与输入序号。 */
export function createSessionSync(workspace) {
  const sessions = new Map(), byStream = new Map(), suppressed = new Set(), writes = new Map();
  let syncing = false, dirty = false, watching = false, checked = false, unsupported = false, reconnectTimer;
  const report = error => workspace.message(error.message);
  const rpc = new DeviceRpcClient({
    onSessionsChanged: () => { void refresh(); },
    onBinary(data) {
      const frame = decodeDeviceFrame(data), session = byStream.get(frame.streamId);
      if (!session || frame.direction !== 'rx') return;
      session.terminal.write(frame.payload, () => {
        if (byStream.has(frame.streamId)) rpc.notify('stream.credit', { streamId: frame.streamId, credits: 1 });
      });
    },
    onAck(event) {
      const write = writes.get(event.payloadId); if (!write) return;
      clearTimeout(write.timer); writes.delete(event.payloadId);
      if (event.error) report(event.error);
      write.resolve(!event.error);
    },
    onClosed(event) {
      const session = byStream.get(event.streamId); if (!session) return;
      byStream.delete(event.streamId); session.streamId = null;
      workspace.changed(session.key, false); void refresh();
    },
    onOverflow(event) { report(new Error(t('Output overflow: {bytes} bytes lost.', { bytes: event.totalDroppedBytes }))); },
    onClose() {
      watching = false; checked = false; byStream.clear();
      for (const session of sessions.values()) { session.streamId = null; workspace.changed(session.key, false); }
      for (const write of writes.values()) { clearTimeout(write.timer); write.resolve(false); } writes.clear();
      clearTimeout(reconnectTimer); reconnectTimer = setTimeout(() => { void refresh(); }, 800);
    },
  });
  async function detach(session, suppress = false) {
    sessions.delete(session.id); if (suppress) suppressed.add(session.id);
    if (session.kind === 'video') return workspace.videos.remove(session.key);
    if (session.streamId) {
      byStream.delete(session.streamId);
      try { await rpc.call('stream.close', { streamId: session.streamId }); }
      catch (error) { if (error.code !== 'STREAM_NOT_FOUND') throw error; }
      session.streamId = null;
    }
    if (session.kind === 'serial') {
      try { await rpc.call('session.close', { sessionId: session.id }); }
      catch (error) { if (error.code !== 'SESSION_NOT_FOUND') throw error; }
    }
  }
  async function attach(entry) {
    const session = { id: entry.sessionId, kind: entry.kind, key: entry.kind === 'serial' ? entry.port : `shared:${entry.sessionId}`, streamId: null, sequence: 0 };
    sessions.set(session.id, session);
    if (entry.kind === 'video') {
      await workspace.videos.refreshDevices();
      session.key = await workspace.videos.open(entry.deviceId, {}, entry.sessionId);
      return;
    }
    session.terminal = workspace.add(session.key, undefined, { kind: entry.kind, label: entry.label, connected: false,
      shared: true, background: true, serverSessionId: entry.sessionId,
      async write(data) {
        if (!session.streamId) return false;
        if (session.kind === 'serial') {
          // 同一物理串口的写入互斥，连续输入排队发送，避免后一次被拒绝为 RESOURCE_BUSY。
          return session.writing = (session.writing ?? Promise.resolve()).then(async () => {
            try { await rpc.call('serial.write', { sessionId: session.id, data, encoding: 'utf8' }); return true; }
            catch (error) { workspace.sendFailed(error); return false; }
          });
        }
        const payloadId = crypto.randomUUID();
        try {
          rpc.sendFrame({ streamId: session.streamId, payloadId, sequence: ++session.sequence, direction: 'tx', payload: new TextEncoder().encode(data) });
          return await new Promise(resolve => {
            const timer = setTimeout(() => { writes.delete(payloadId); resolve(false); }, 30000);
            writes.set(payloadId, { resolve, timer });
          });
        } catch (error) { report(error); return false; }
      },
      resize: session.kind === 'serial' ? undefined : ({ rows, cols }) => { if (session.streamId) void rpc.call('session.resize', { streamId: session.streamId, rows, cols }).catch(report); },
      close: () => detach(session, true),
    });
    await subscribe(session);
    // 会话目录不含波特率，加入后再读取用于标签显示。
    if (session.kind === 'serial') void rpc.call('session.inspect', { sessionId: session.id }).then(state => workspace.detail(session.key, state.baudRate)).catch(() => {});
  }
  async function subscribe(session) {
    const result = await rpc.call('session.join', { sessionId: session.id });
    if (!sessions.has(session.id)) { await rpc.call('stream.close', { streamId: result.streamId }); return; }
    session.sequence = 0; session.streamId = result.streamId; byStream.set(result.streamId, session);
    workspace.changed(session.key, true);
  }
  async function refresh() {
    if (unsupported) return;
    dirty = true; if (syncing) return; syncing = true;
    try {
      if (!checked) {
        const capabilities = await rpc.call('system.capabilities');
        unsupported = !['session.list', 'session.watch', 'session.join', 'session.resize'].every(method => capabilities.methods?.includes(method));
        checked = true;
        if (unsupported) { report(new Error(t('Shared sessions require desktop Terminal 3.1.20 or later.'))); return; }
      }
      do {
        dirty = false;
        const snapshot = await rpc.call(watching ? 'session.list' : 'session.watch'); watching = true;
        const ids = new Set(snapshot.sessions.map(entry => entry.sessionId));
        for (const id of suppressed) if (!ids.has(id)) suppressed.delete(id);
        for (const session of [...sessions.values()]) if (!ids.has(session.id)) {
          await detach(session); workspace.remove(session.key);
        }
        await workspace.reconcileOwnSessions(ids, snapshot.sessions);
        for (const entry of snapshot.sessions) {
          if (entry.status !== 'connected' || suppressed.has(entry.sessionId)) continue;
          const existing = sessions.get(entry.sessionId);
          if (existing) {
            if (!existing.streamId && existing.kind !== 'video') { existing.terminal.clear(); await subscribe(existing); }
            continue;
          }
          if (workspace.hasSession(entry) || (entry.kind === 'video' && workspace.videos.hasActiveDevice(entry.deviceId))) continue;
          try { await attach(entry); }
          catch (error) {
            const failed = sessions.get(entry.sessionId); if (failed) { await detach(failed).catch(() => {}); workspace.remove(failed.key); }
            if (!['SESSION_NOT_FOUND', 'STREAM_NOT_FOUND'].includes(error.code)) report(error);
          }
        }
      } while (dirty);
    } catch { watching = false; clearTimeout(reconnectTimer); reconnectTimer = setTimeout(() => { void refresh(); }, 800); }
    finally { syncing = false; }
  }
  return { start: () => { void refresh(); }, dismiss: id => { if (id) suppressed.add(id); }, refresh };
}
