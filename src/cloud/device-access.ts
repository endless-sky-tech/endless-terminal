import { randomBytes, randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { AccessError, type AccessGrant, type AccessProof, type AccessRequest } from '../common/device-access.js';

const codes = new Set(['INVITE_INVALID', 'INVITE_USED', 'INVITE_EXPIRED', 'ACCESS_DENIED', 'ACCESS_NOT_FOUND', 'ACCESS_REVOKED', 'ACCESS_EXPIRED', 'ACCESS_UNAVAILABLE', 'DEVICE_AUTH_TIMEOUT']);
interface Challenge {
  cli: WebSocket; agent: WebSocket; deviceId: string; access: AccessRequest; nonce: string; sent: boolean;
  timer: NodeJS.Timeout; complete(grant?: AccessGrant, code?: string): void;
}

/** Cloud 只转发一次性挑战与加密凭据；设备决定授权期限，账号归属不覆盖设备授权。 */
export class DeviceAccessAuthenticator {
  private readonly pending = new Map<string, Challenge>();
  authenticate(cli: WebSocket, agent: WebSocket, deviceId: string, access: AccessRequest): Promise<AccessGrant> {
    return new Promise((resolve, reject) => {
      const requestId = randomUUID(), nonce = randomBytes(32).toString('hex');
      const complete = (grant?: AccessGrant, code?: string) => {
        const item = this.pending.get(requestId); if (!item) return;
        this.pending.delete(requestId); clearTimeout(item.timer);
        if (grant && grant.id === access.id && grant.clientId === access.clientId) resolve(grant);
        else reject(new AccessError(code && codes.has(code) ? code : 'ACCESS_DENIED'));
      };
      this.pending.set(requestId, { cli, agent, deviceId, access, nonce, sent: false, complete,
        timer: setTimeout(() => complete(undefined, 'DEVICE_AUTH_TIMEOUT'), 8000) });
      cli.send(JSON.stringify({ type: 'access.challenge', requestId, deviceId, nonce }));
    });
  }
  prove(cli: WebSocket, requestId: string, proof: AccessProof): void {
    const item = this.pending.get(requestId);
    if (!item || item.cli !== cli || item.sent) return;
    item.sent = true;
    if (item.agent.readyState !== item.agent.OPEN) { item.complete(undefined, 'ACCESS_UNAVAILABLE'); return; }
    item.agent.send(JSON.stringify({ type: 'access.verify', requestId, deviceId: item.deviceId, access: item.access, nonce: item.nonce, proof }));
  }
  verified(agent: WebSocket, requestId: string, grant?: AccessGrant, code?: string): void {
    const item = this.pending.get(requestId);
    if (item?.agent === agent && item.sent) item.complete(grant, code);
  }
  disconnect(conn: WebSocket): void {
    for (const item of [...this.pending.values()]) if (item.cli === conn || item.agent === conn) item.complete(undefined, 'ACCESS_UNAVAILABLE');
  }
}
