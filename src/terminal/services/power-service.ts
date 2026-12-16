import { randomUUID } from 'node:crypto';
import { request, type IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { DeviceError } from '../../common/device/protocol.js';
import { powerReadings, type PowerTarget, type PowerStatus } from '../../common/device/power.js';

const relayKey = z.union([z.literal(0), z.literal(1)]);
const receipt = z.object({ commandName: z.string(), messageId: z.string(), key: relayKey });
const statistics = receipt.extend(powerReadings);
const maxResponseBytes = 16 * 1024;

async function command(target: PowerTarget, key: 0 | 1 | undefined, signal: AbortSignal) {
  const messageId = randomUUID();
  const body = JSON.stringify(key === undefined ? { type: 'statistic', messageId } : { type: 'event', key, messageId });
  const timeout = AbortSignal.timeout(5000);
  let response: IncomingMessage | undefined;
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        hostname: target.host, port: target.port ?? 80, path: '/command', method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        signal: AbortSignal.any([signal, timeout]),
      }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    if (response.statusCode !== 200) throw new DeviceError('DEVICE_ERROR', 'Plug returned an HTTP error', 502, { status: response.statusCode });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxResponseBytes) throw new DeviceError('DEVICE_ERROR', 'Invalid plug response', 502);
      chunks.push(chunk);
    }
    let value: unknown;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new DeviceError('DEVICE_ERROR', 'Invalid plug response', 502); }
    const parsed = (key === undefined ? statistics : receipt).safeParse(value);
    if (!parsed.success || parsed.data.messageId !== messageId ||
        parsed.data.commandName !== (key === undefined ? 'info-statistic' : 'controller-event') ||
        (key !== undefined && parsed.data.key !== key)) throw new DeviceError('DEVICE_ERROR', 'Invalid plug response', 502);
    return parsed.data;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DeviceError) throw error;
    throw new DeviceError('UNAVAILABLE', timeout.aborted ? 'Plug request timed out' : 'Plug is unreachable', 503);
  } finally { response?.destroy(); }
}

export async function powerStatus(target: PowerTarget, signal: AbortSignal): Promise<PowerStatus> {
  const { key, commandName, messageId, ...readings } = await command(target, undefined, signal);
  return { state: key === 1 ? 'on' : 'off', ...readings };
}

export async function setPower(target: PowerTarget, state: 'on' | 'off', signal: AbortSignal) {
  // 回执丢失时也只回读，不重复触发继电器。
  let missingReceipt = false;
  try { await command(target, state === 'on' ? 1 : 0, signal); }
  catch (error) {
    if (!(error instanceof DeviceError) || error.code !== 'UNAVAILABLE') throw error;
    missingReceipt = true;
  }
  let actual: PowerStatus;
  try {
    actual = await powerStatus(target, signal);
    if (!missingReceipt && actual.state !== state) {
      await delay(1000, undefined, { signal });
      actual = await powerStatus(target, signal);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof DeviceError)) throw error;
    throw new DeviceError(error.code, 'Plug state unconfirmed. Read status before retrying.', 502);
  }
  if (missingReceipt) throw new DeviceError('UNAVAILABLE', 'Plug control receipt missing', 503, actual);
  if (actual.state !== state) throw new DeviceError('DEVICE_ERROR', 'Plug did not reach the requested state', 502, actual);
  return actual;
}
