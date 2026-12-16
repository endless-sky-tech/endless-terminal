import { randomBytes, randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';

interface Challenge {
  cli: WebSocket; agent: WebSocket; deviceId: string; nonce: string;
  sent: boolean; timer: NodeJS.Timeout; complete(result: 'ok' | 'AUTH_FAILED' | 'DEVICE_AUTH_TIMEOUT' | 'AGENT_UNAVAILABLE'): void;
}

/** 挑战绑定当前 CLI 与已鉴权的 agent；Cloud 只转发证明，不持有设备访问秘钥。 */
export class GuestAuthenticator {
  private readonly pending = new Map<string, Challenge>();

  authenticate(cli: WebSocket, agent: WebSocket, deviceId: string): Promise<'ok' | 'AUTH_FAILED' | 'DEVICE_AUTH_TIMEOUT' | 'AGENT_UNAVAILABLE'> {
    return new Promise(resolve => {
      const requestId = randomUUID(), nonce = randomBytes(32).toString('hex');
      const complete: Challenge['complete'] = result => {
        const item = this.pending.get(requestId);
        if (!item) return;
        this.pending.delete(requestId); clearTimeout(item.timer); resolve(result);
      };
      this.pending.set(requestId, { cli, agent, deviceId, nonce, sent: false,
        timer: setTimeout(() => complete('DEVICE_AUTH_TIMEOUT'), 8000), complete });
      cli.send(JSON.stringify({ type: 'guest.challenge', requestId, deviceId, nonce }));
    });
  }

  prove(cli: WebSocket, requestId: string, proof: string): void {
    const item = this.pending.get(requestId);
    if (!item || item.cli !== cli || item.sent) return;
    item.sent = true;
    if (item.agent.readyState !== item.agent.OPEN) { item.complete('AGENT_UNAVAILABLE'); return; }
    item.agent.send(JSON.stringify({ type: 'guest.verify', requestId, deviceId: item.deviceId, nonce: item.nonce, proof }));
  }

  verified(agent: WebSocket, requestId: string, ok: boolean): void {
    const item = this.pending.get(requestId);
    if (item?.agent === agent && item.sent) item.complete(ok ? 'ok' : 'AUTH_FAILED');
  }

  disconnect(conn: WebSocket): void {
    for (const item of [...this.pending.values()]) if (item.cli === conn || item.agent === conn) item.complete('AGENT_UNAVAILABLE');
  }
}
