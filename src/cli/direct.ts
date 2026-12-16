import { randomBytes, X509Certificate } from 'node:crypto';
import { Agent, request } from 'node:https';
import { hostname } from 'node:os';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import { accessGrantSchema, decodeInvitation, invitationProof, type DirectEndpoint } from '../common/device-access.js';
import { readRuntimeEndpoint } from '../common/runtime.js';
import type { ServerConfig } from './servers.js';
import { CliError, DeviceClient } from './client.js';

type Entry = ServerConfig['servers'][number];

/** 同时检查证书有效期、IP 和从现场邀请取得的证书，禁止重定向和共享 TLS 会话。 */
function directTls(endpoint: DirectEndpoint) {
  const trusted = new X509Certificate(Buffer.from(endpoint.certificate, 'base64'));
  const agent = new Agent({
    ca: trusted.toString(), rejectUnauthorized: true, maxCachedSessions: 0,
    checkServerIdentity(host: string, cert: PeerCertificate) {
      if (!trusted.raw.equals(cert.raw)) return new Error('Terminal certificate changed');
      return checkServerIdentity(host, cert);
    },
  });
  return { agent };
}

async function redeem(entry: Entry) {
  const credential = entry.access!, invitation = decodeInvitation(entry.pendingInvitation!);
  const challenge = { deviceId: entry.deviceId, nonce: randomBytes(32).toString('hex'), requestId: randomBytes(16).toString('hex') };
  const access = { kind: 'invite' as const, id: credential.id, clientId: credential.clientId };
  const proof = invitationProof(invitation.secret, access, challenge, credential.key, hostname().slice(0, 128) || 'Agent');
  const response = await new Promise<unknown>((resolve, reject) => {
    const req = request(entry.direct!.url + '/pair', { ...directTls(entry.direct!), method: 'POST',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000) }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; if (data.length > 4096) res.destroy(new Error()); });
      res.on('error', reject);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch { reject(new Error()); } });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ request: access, challenge, proof }));
  }).catch(() => { throw new CliError('CONNECTION_FAILED', '直连失败，请核对网络、证书与设备时间。', 3); });
  const parsed = accessGrantSchema.safeParse(response);
  if (!parsed.success) {
    const code = (response as { code?: string })?.code;
    if (code === 'INVITE_USED') return; // 上次回执若丢失，仍须用本地原密钥完成握手。
    throw new CliError(code === 'INVITE_EXPIRED' ? code : 'ACCESS_DENIED', '邀请无效或已过期。', 3);
  }
  if (parsed.data.id !== credential.id || parsed.data.clientId !== credential.clientId)
    throw new CliError('DEVICE_MISMATCH', '直连授权不匹配。', 3);
  return parsed.data;
}

export async function openDirect(entry: Entry) {
  if (!entry.direct || !entry.access) throw new CliError('INVALID_CONFIG', '缺少直连授权。', 2);
  const grant = entry.pendingInvitation ? await redeem(entry) : undefined;
  const client = new DeviceClient(entry.direct.url, entry.access.key, directTls(entry.direct));
  client.clientId = entry.access.clientId;
  client.expectedDeviceId = entry.deviceId;
  client.transport = 'direct';
  try {
    const caps = await client.capabilities();
    if (caps.deviceId !== entry.deviceId) throw new CliError('DEVICE_MISMATCH', '直连设备身份不匹配。', 3);
    return { client, grant, caps };
  } catch (error) { await client.dispose(); throw error; }
}

/** 本机管理只读取当前用户的运行时端点，拒绝把管理命令发送给其他地址。 */
export async function localAdmin() {
  const endpoint = await readRuntimeEndpoint();
  if (!endpoint || endpoint.host !== '127.0.0.1') throw new CliError('UNAVAILABLE', '未找到回环管理端，请确认 Terminal Server 和配置目录。', 3);
  const client = new DeviceClient('http://127.0.0.1:' + endpoint.port);
  client.expectedDeviceId = endpoint.deviceId;
  try {
    if ((await client.capabilities()).deviceId !== endpoint.deviceId) throw new CliError('DEVICE_MISMATCH', '本机设备身份已变化。', 3);
    return client;
  } catch (error) { await client.dispose(); throw error; }
}
