import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createGatewayHarness, createStreamSink } from '../helpers/gateway-harness.js';

const gateways: Awaited<ReturnType<typeof createGatewayHarness>>[] = [];
afterEach(async () => { for (const harness of gateways.splice(0)) await harness.close(); });
const frame = (streamId: string, sequence: number, command: string) => ({ streamId, sequence, payloadId: randomUUID(), direction: 'tx' as const, payload: Buffer.from(command) });
const text = (sink: ReturnType<typeof createStreamSink>) => Buffer.concat(sink.frames.map(frame => frame.payload)).toString();
async function wait(check: () => boolean) { for (let count = 0; count < 100; count++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error('Timed out waiting for shared output'); }

describe('共享会话目录与双方控制', () => {
  it('双方独立输入序号并收到同一输出，创建者退出后另一方仍可控制', async () => {
    const h = await createGatewayHarness(); gateways.push(h);
    const created = await h.gateway.invoke('host.shell.open', {}, { actor: 'local:cli' }) as { streamId: string };
    const creator = createStreamSink(); h.gateway.attachStream(created.streamId, 'local:cli', creator.sink);
    await h.gateway.writeStreamFrame(frame(created.streamId, 1, 'echo BEFORE_JOIN\r'), 'local:cli');
    await wait(() => text(creator).includes('BEFORE_JOIN'));
    const snapshot = await h.gateway.invoke('session.list', {}, { actor: 'local:ui' }) as { sessions: Array<{ sessionId: string; kind: string }> };
    expect(snapshot.sessions).toContainEqual(expect.objectContaining({ sessionId: created.streamId, kind: 'host' }));
    const joined = await h.gateway.invoke('session.join', { sessionId: created.streamId }, { actor: 'local:ui' }) as { streamId: string };
    const ui = createStreamSink(); h.gateway.attachStream(joined.streamId, 'local:ui', ui.sink);
    expect(text(ui)).toContain('BEFORE_JOIN');
    await Promise.all([
      h.gateway.writeStreamFrame(frame(created.streamId, 2, 'echo FROM_CLI\r'), 'local:cli'),
      h.gateway.writeStreamFrame(frame(joined.streamId, 1, 'echo FROM_UI\r'), 'local:ui'),
    ]);
    await wait(() => text(ui).includes('FROM_CLI') && text(creator).includes('FROM_UI'));
    await h.gateway.invoke('host.shell.close', { streamId: created.streamId }, { actor: 'local:cli' });
    expect(h.gateway.getStream(created.streamId)).toBeDefined();
    await h.gateway.writeStreamFrame(frame(joined.streamId, 2, 'echo STILL_SHARED\r'), 'local:ui');
    await wait(() => text(ui).includes('STILL_SHARED'));
    await h.gateway.invoke('stream.close', { streamId: joined.streamId }, { actor: 'local:ui' });
    expect(h.gateway.getStream(created.streamId)).toBeUndefined();
  });

  it('同一客户端重载后接管失联参与端，显式退出不会留下幽灵会话', async () => {
    const h = await createGatewayHarness(); gateways.push(h);
    const created = await h.gateway.invoke('host.shell.open', {}, { actor: 'local:ui' }) as { streamId: string };
    h.gateway.attachStream(created.streamId, 'local:ui', createStreamSink().sink);
    h.gateway.releaseStream(created.streamId);
    const joined = await h.gateway.invoke('session.join', { sessionId: created.streamId }, { actor: 'local:ui' }) as { streamId: string };
    h.gateway.attachStream(joined.streamId, 'local:ui', createStreamSink().sink);
    await h.gateway.invoke('stream.close', { streamId: joined.streamId }, { actor: 'local:ui' });
    expect(h.gateway.getStream(created.streamId)).toBeUndefined();
  });

  it('独立 credit、禁止未加入者输入，并且目录不包含连接凭据', async () => {
    const h = await createGatewayHarness(); gateways.push(h);
    const created = await h.gateway.invoke('host.shell.open', {}, { actor: 'token:cli' }) as { streamId: string };
    const joined = await h.gateway.invoke('session.join', { sessionId: created.streamId }, { actor: 'local:ui' }) as { streamId: string };
    const creator = createStreamSink(), ui = createStreamSink();
    h.gateway.attachStream(created.streamId, 'token:cli', creator.sink); h.gateway.attachStream(joined.streamId, 'local:ui', ui.sink);
    h.gateway.broker.stream(joined.streamId)!.credits = 0;
    await h.gateway.writeStreamFrame(frame(created.streamId, 1, 'echo CREDIT_BOUNDARY\r'), 'token:cli');
    await wait(() => text(creator).includes('CREDIT_BOUNDARY'));
    h.gateway.broker.creditStream(joined.streamId, 'local:ui', 10);
    await wait(() => text(ui).includes('CREDIT_BOUNDARY'));
    await expect(h.gateway.writeStreamFrame(frame(created.streamId, 2, 'bad\r'), 'token:other')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const snapshot = await h.gateway.invoke('session.list', {}, { actor: 'token:other', isLocal: false });
    expect(JSON.stringify(snapshot)).not.toContain('token:cli');
    await h.gateway.invoke('config.permissions.set', { permissions: { serial: true, hid: true, video: true, audio: true, ssh: true, network: true, host: false, matter: true } }, { actor: 'local:admin' });
    expect(h.gateway.getStream(created.streamId)).toBeUndefined();
    await expect(h.gateway.invoke('session.join', { sessionId: created.streamId }, { actor: 'local:ui' })).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  });
});
