import { createHmac, timingSafeEqual } from 'node:crypto';

/** 游客证明只用于本次 Cloud 挑战；设备访问秘钥仍只在 Terminal 校验。 */
export function guestProof(token: string, deviceId: string, requestId: string, nonce: string): string {
  return createHmac('sha256', token).update(`endlesst-guest/1\n${deviceId}\n${requestId}\n${nonce}`).digest('hex');
}

export function verifyGuestProof(token: string | undefined, deviceId: string, requestId: string, nonce: string, proof: string): boolean {
  return Boolean(token && /^[0-9a-f]{64}$/.test(proof)
    && timingSafeEqual(Buffer.from(guestProof(token, deviceId, requestId, nonce), 'hex'), Buffer.from(proof, 'hex')));
}

export function relayPeriod(now = new Date()): string { return now.toISOString().slice(0, 7); }
