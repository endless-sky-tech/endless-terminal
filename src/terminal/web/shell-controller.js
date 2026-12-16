import { DeviceRpcClient, decodeDeviceFrame } from './device-rpc.js';
import { t } from './i18n.js';

/** SSH、Telnet、本机 Shell 共用相同的 stream 生命周期和工作区。 */
export function createShellController(workspace) {
  const sessions = new Map();
  const pending = new Map();
  let reconnecting = false;
  const report = error => workspace.message(error.message);
  const rpc = new DeviceRpcClient({
    onBinary(data) {
      const frame = decodeDeviceFrame(data), session = sessions.get(frame.streamId);
      if (!session || frame.direction !== 'rx') return;
      session.terminal.write(frame.payload, () => {
        if (sessions.has(frame.streamId)) void rpc.call('stream.credit', { streamId: frame.streamId, credits: 1 }).catch(report);
      });
    },
    onOverflow(event) { if (sessions.has(event.streamId)) workspace.message(t('Output overflow: {bytes} bytes lost.', { bytes: event.totalDroppedBytes })); },
    onAck(event) {
      const write = pending.get(event.payloadId);
      if (!write) return;
      clearTimeout(write.timer); pending.delete(event.payloadId);
      if (event.error) {
        report(event.error); write.resolve(false);
        const session = sessions.get(write.streamId);
        if (session) {
          sessions.delete(write.streamId); session.streamId = undefined; finishPending(write.streamId);
          workspace.changed(session.key, false);
          void rpc.call(`${session.kind}.shell.close`, { streamId: write.streamId }).catch(() => {});
        }
      } else write.resolve(true);
    },
    onClosed(event) {
      const session = sessions.get(event.streamId);
      if (!session) return;
      sessions.delete(event.streamId); session.streamId = undefined;
      finishPending(event.streamId);
      session.terminal.write(`\r\n[${t('Session closed')}]\r\n`);
      workspace.changed(session.key, false);
    },
    onClose() {
      if (!sessions.size || reconnecting) return;
      const uncertain = new Set([...pending.values()].map(write => write.streamId));
      for (const id of uncertain) finishPending(id);
      reconnecting = true;
      setTimeout(async () => {
        try {
          await rpc.connect();
          for (const [id, session] of sessions) {
            try {
              if (uncertain.has(id)) {
                await rpc.call(`${session.kind}.shell.close`, { streamId: id });
                throw new Error(t('Input confirmation was interrupted. Open a new session to continue.'));
              }
              await rpc.call(`${session.kind}.shell.attach`, { streamId: id });
            }
            catch (error) {
              sessions.delete(id); session.streamId = undefined;
              workspace.changed(session.key, false); report(error);
            }
          }
        } catch (error) {
          for (const session of sessions.values()) { session.streamId = undefined; workspace.changed(session.key, false); }
          sessions.clear(); report(error);
        } finally { reconnecting = false; }
      }, 800);
    },
  });
  function finishPending(streamId) {
    for (const [id, write] of pending) if (write.streamId === streamId) { clearTimeout(write.timer); pending.delete(id); write.resolve(false); }
  }
  return {
    isBusy: () => sessions.size > 0,
    async open(kind, params, label) {
      const key = `${kind}:${crypto.randomUUID()}`;
      const session = { key, kind, sequence: 0, streamId: undefined, terminal: undefined };
      const terminal = workspace.add(key, undefined, {
        kind, label, connected: false,
        write(data) {
          if (!session.streamId || reconnecting || pending.size >= 128) return false;
          try {
            const payloadId = crypto.randomUUID();
            rpc.sendFrame({ streamId: session.streamId, payloadId, sequence: ++session.sequence,
              direction: 'tx', payload: new TextEncoder().encode(data) });
            return new Promise(resolve => {
              const timer = setTimeout(() => { pending.delete(payloadId); workspace.message(t('Input confirmation timed out. Check the connection.')); resolve(false); }, 30000);
              pending.set(payloadId, { streamId: session.streamId, resolve, timer });
            });
          } catch (error) { report(error); return false; }
        },
        resize({ rows, cols }) {
          if (session.streamId) void rpc.call(`${kind}.shell.resize`, { streamId: session.streamId, rows, cols }).catch(report);
        },
        async close() {
          workspace.dismiss?.(session.streamId);
          const id = session.streamId;
          if (id) {
            try { await rpc.call(`${kind}.shell.close`, { streamId: id }); }
            catch (error) { if (error.code !== 'STREAM_NOT_FOUND') throw error; }
            sessions.delete(id); session.streamId = undefined;
            finishPending(id);
          }
        },
      });
      session.terminal = terminal;
      try {
        const result = await rpc.call(`${kind}.shell.open`, { ...params, rows: terminal.rows, cols: terminal.cols });
        session.streamId = result.streamId; workspace.bindSession(key, result.streamId); sessions.set(result.streamId, session);
        workspace.changed(key, true);
        setTimeout(() => terminal.focus(), 0);
      } catch (error) { workspace.remove(key); throw error; }
    },
  };
}
