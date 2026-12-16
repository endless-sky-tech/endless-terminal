import { z } from 'zod';
import { relayUsageSchema } from './protocol.js';
import { iceCandidatePairSchema } from '../ice.js';

/** 诊断信息不包含 Cloud/设备凭据、IP、SDP 或 RPC 载荷。 */
export const connectionDiagnosticsSchema = z.object({
  source: z.enum(['inline', 'daemon']),
  requestedTransport: z.enum(['auto', 'relay', 'p2p', 'turn']),
  transport: z.enum(['relay', 'p2p', 'turn']),
  p2pAttempts: z.number().int().nonnegative(),
  turnAttempts: z.number().int().nonnegative(),
  iceCandidates: iceCandidatePairSchema.nullable(),
  fallbackReason: z.enum(['P2P_UNAVAILABLE', 'SIGNAL_TIMEOUT', 'ICE_TIMEOUT', 'P2P_FAILED', 'TURN_FAILED']).nullable(),
  establishmentMs: z.number().nonnegative(),
  relayUsage: relayUsageSchema.nullable(),
});
export type ConnectionDiagnostics = z.infer<typeof connectionDiagnosticsSchema>;
