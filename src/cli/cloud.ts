import { CliError } from './client.js';
import { resolveDirect, cloudConnection, openCloudDevice, publicDevice, readServers, resolveClient, saveDeviceGrant, stunServerSchema, writeServers, type CloudEntry, type ServerConfig } from './servers.js';
import { randomBytes, createHash } from 'node:crypto';
import { AccessError, decodeInvitation } from '../common/device-access.js';
import { readToken } from './token-input.js';
import { isValidDeviceId } from '../common/identity.js';
import { CLOUD_PROTOCOL_VERSION, normalizeCloudUrl } from '../common/cloud/protocol.js';
import { officialCloudUrl } from '../common/cloud/official.js';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { memberClientSchema } from '../common/cloud/member-access.js';

interface CloudDeviceInfo {
  deviceId: string;
  name: string;
  online: boolean;
  version: string;
  capabilities: string[];
  p2p: boolean;
  firstSeen?: string;
  lastSeen?: string;
}

const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function cloudHttpBase(wsUrl: string): string {
  return wsUrl.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:').replace(/\/+$/, '');
}

async function cloudRequest(cloud: CloudEntry, path: string, timeoutMs = 8000, body?: unknown): Promise<unknown> {
  const connection = await cloudConnection(cloud);
  let response: Response;
  try {
    response = await fetch(`${cloudHttpBase(connection.url)}${path}`, {
      redirect: 'error',
      method: body ? 'POST' : 'GET',
      headers: { ...(connection.token ? { authorization: `Bearer ${connection.token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new CliError('CONNECTION_FAILED', '无法连接 cloud，请检查 --url 与网络。', 3);
  }
  if (response.status === 401) {
    await response.body?.cancel();
    throw new CliError('AUTH_FAILED', 'Cloud 凭据无效；会员云请执行 cloud login。', 3);
  }
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { error?: string };
    throw new CliError(result.error ?? 'CLOUD_REQUEST_FAILED', `Cloud 请求失败（${result.error ?? `HTTP ${response.status}`}）。`, 3);
  }
  return response.json();
}

async function fetchDevices(cloud: CloudEntry): Promise<CloudDeviceInfo[]> {
  const payload = await cloudRequest(cloud, '/api/devices') as { devices?: CloudDeviceInfo[] };
  return Array.isArray(payload.devices) ? payload.devices : [];
}

function requireCloud(config: ServerConfig, name: string): CloudEntry {
  const cloud = config.clouds?.find(item => item.name === name);
  if (!cloud) throw new CliError('UNKNOWN_SERVER', `未添加 cloud ${name}，请先 cloud add。`, 2);
  return cloud;
}

function validateCloudUrl(value: string): string {
  try { normalizeCloudUrl(value); }
  catch (error) { throw new CliError('INVALID_URL', (error as Error).message, 2); }
  return value.replace(/\/+$/, '');
}

/** 处理云账号、云目录和设备接入。 */
export async function cloudCommand(command: string, values: Record<string, unknown>): Promise<unknown> {
  const config = await readServers();
  const name = String(values.name ?? (command === 'cloud login' ? 'cloud' : command === 'cloud logout' && config.clouds?.length === 1 ? config.clouds[0].name : ''));
  const cloudName = String(values.cloud ?? (config.clouds?.length === 1 ? config.clouds[0].name : ''));

  if (command === 'device connect' && values['invite-stdin'] === true) {
    const conflicting = ['token-stdin', 'token-prompt', 'token-env', 'url', 'official', 'cloud', 'device', 'device-name', 'stun-server']
      .find(flag => values[flag] !== undefined);
    if (conflicting) throw new CliError('INVALID_ARGUMENT', `Invitation mode does not accept --${conflicting}.`, 2);
    let input = '';
    for await (const chunk of process.stdin) { input += chunk.toString(); if (input.length > 8194) throw new CliError('INVITE_INVALID', 'Invitation is too long.', 2); }
    const encoded = input.trim();
    let invitation;
    try { invitation = decodeInvitation(encoded); } catch (error) { throw new CliError(error instanceof AccessError ? error.code : 'INVITE_INVALID', 'Invalid invitation.', 2); }
    const direct = invitation.direct;
    if (direct && values.transport !== undefined) throw new CliError('INVALID_ARGUMENT', '直连邀请不接受 --transport。', 2);
    const url = direct?.url ?? validateCloudUrl(invitation.cloudUrl);
    let serverName = String(values.as ?? invitation.deviceId);
    if (!NAME_PATTERN.test(serverName)) throw new CliError('INVALID_ARGUMENT', 'Invalid device name.', 2);
    if (values.as === undefined && config.servers.some(value => value.name === serverName && value.access?.id !== invitation.id)) serverName = `${invitation.deviceId}-${invitation.id.slice(0, 8)}`;
    let entry = config.servers.find(value => value.name === serverName);
    if (entry && (entry.deviceId !== invitation.deviceId || entry.access?.id !== invitation.id)) throw new CliError('SERVER_EXISTS', 'A different authorization is already saved. Use --as with another name or remove the saved entry with device remove.', 2);
    if (entry && (entry.direct?.url !== direct?.url || entry.direct?.certificate !== direct?.certificate))
      throw new CliError('DEVICE_MISMATCH', '已保存的直连端点不匹配。', 3);
    if (!entry) {
      if (invitation.expiresAt <= Date.now()) throw new CliError('INVITE_EXPIRED', 'Invitation expired. Create a new invitation in Terminal.', 2);
      const cloudName = `access-${createHash('sha256').update(url).digest('hex').slice(0, 16)}`;
      if (!direct) {
        config.clouds ??= [];
        if (!config.clouds.some(value => value.name === cloudName)) config.clouds.push({ name: cloudName, url });
        else if (config.clouds.find(value => value.name === cloudName)?.url !== url) throw new CliError('INVALID_CONFIG', 'Cloud URL does not match.', 2);
      }
      entry = { name: serverName, direct, cloud: direct ? 'direct-' + invitation.id : cloudName, deviceId: invitation.deviceId, pendingInvitation: encoded,
        access: { id: invitation.id, clientId: randomBytes(16).toString('hex'), key: randomBytes(32).toString('hex'), mode: invitation.mode,
          expiresAt: null } };
      if (values.transport !== undefined) {
        if (!['auto', 'relay', 'p2p', 'turn'].includes(String(values.transport))) throw new CliError('INVALID_ARGUMENT', 'Invalid transport.', 2);
        entry.transport = values.transport as 'auto' | 'relay' | 'p2p' | 'turn';
      }
      config.servers.push(entry);
      // 先保存新密钥，设备消费邀请后即使回执丢失仍能用同一授权恢复。
      await writeServers(config);
    }
    if (entry.direct) {
      const { client, caps } = await resolveDirect(entry);
      try {
        const latest = await readServers();
        latest.default = serverName; await writeServers(latest);
        return { device: publicDevice(latest.servers.find(value => value.name === serverName)!), deviceName: caps.name, version: caps.version, transport: 'direct' };
      } finally { await client.dispose(); }
    }
    const opened = await openCloudDevice({ cloudUrl: url, cloudToken: '', deviceId: invitation.deviceId, accessCredential: entry.access,
      invitation: entry.pendingInvitation ? invitation : undefined, clientName: hostname().slice(0, 128) || 'Agent',
      transport: entry.transport ?? 'auto', onAuthorized: grant => saveDeviceGrant(serverName, grant) });
    try {
      const caps = await opened.client.capabilities(), latest = await readServers();
      latest.default = serverName; await writeServers(latest);
      const saved = latest.servers.find(value => value.name === serverName)!;
      return { device: publicDevice(saved), deviceName: caps.name, version: caps.version, transport: opened.transport };
    } finally { await opened.close(); }
  }

  if (command === 'cloud login') {
    if (!NAME_PATTERN.test(name)) throw new CliError('INVALID_ARGUMENT', '需要 --name。', 2);
    const saved = config.clouds?.find(item => item.name === name);
    if (saved && (values.url || values.official)) throw new CliError('INVALID_ARGUMENT', '已保存的 Cloud 直接用 --name 登录，不再指定地址。', 2);
    if (!saved && values.official && values.url) throw new CliError('INVALID_ARGUMENT', '--official 与 --url 互斥。', 2);
    const entry: CloudEntry = saved ?? (!values.url ? { name, official: true } : { name, url: validateCloudUrl(String(values.url)) });
    const url = entry.official ? officialCloudUrl() : entry.url!;
    // 登录入口不使用共享令牌，也不会把用户密码发给 Cloud。
    const request = async (path: string, body: unknown): Promise<unknown> => {
      let response: Response;
      try { response = await fetch(`${cloudHttpBase(url)}/api/account/login/${path}`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) }); }
      catch { throw new CliError('CONNECTION_FAILED', '无法连接会员云。', 3); }
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new CliError(result.error ?? 'LOGIN_FAILED', '会员登录未完成，请重试。', 3);
      return result;
    };
    const start = z.object({ pollCode: z.string(), verificationUrl: z.string().url(), userCode: z.string(), expiresIn: z.number().positive().max(3600), interval: z.number().positive().max(60) }).parse(await request('start', { kind: 'cli', clientName: hostname().slice(0, 128) || 'CLI' }));
    console.error(`Open ${start.verificationUrl}\nAuthorization code: ${start.userCode}`);
    const until = Date.now() + start.expiresIn * 1000;
    let interval = start.interval;
    while (Date.now() < until) {
      await delay(interval * 1000);
      const result = await request('poll', { pollCode: start.pollCode }) as { pending?: boolean; interval?: number };
      if (result.pending) { interval = Math.min(Math.max(result.interval ?? interval, 1), 60); continue; }
      const auth = z.object({ accessToken: z.string().min(1).max(4096), refreshToken: z.string().min(1).max(4096).optional(), expiresAt: z.number().int().positive() }).parse(result);
      const client = memberClientSchema.parse((result as { client?: unknown }).client);
      const authenticated: CloudEntry = { ...entry, auth, client }; delete authenticated.token;
      const latest = await readServers();
      latest.clouds = [...(latest.clouds ?? []).filter(item => item.name !== name), authenticated];
      await writeServers(latest);
      return { cloud: name, authenticated: true, expiresAt: auth.expiresAt };
    }
    throw new CliError('LOGIN_EXPIRED', '授权已过期，请重新执行 cloud login。', 3);
  }
  if (command === 'cloud logout') {
    const entry = requireCloud(config, name);
    if (entry.auth && entry.client) {
      const connection = await cloudConnection(entry);
      const response = await fetch(`${cloudHttpBase(connection.url)}/api/account/clients/${entry.client.id}`, { method: 'DELETE', redirect: 'error', headers: { authorization: `Bearer ${connection.token}` }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new CliError('LOGOUT_FAILED', '无法撤销客户端访问，请检查网络后重试。', 3);
    }
    delete entry.auth; delete entry.client;
    await writeServers(config);
    return { cloud: name, authenticated: false };
  }
  if (command === 'cloud account') return cloudRequest(requireCloud(config, cloudName), '/api/account/me');
  if (command === 'cloud claim') {
    const deviceId = String(values.device ?? '');
    const pairingCode = String(values['pairing-code'] ?? '').toUpperCase();
    if (!isValidDeviceId(deviceId) || !/^[0-9A-F]{8}$/.test(pairingCode)) throw new CliError('INVALID_ARGUMENT', '需要 --device 与八位 --pairing-code。', 2);
    return cloudRequest(requireCloud(config, cloudName), '/api/account/devices/claim', 8000, { deviceId, pairingCode });
  }

  if (command === 'cloud add') {
    if (!NAME_PATTERN.test(name)) throw new CliError('INVALID_ARGUMENT', '需要 --name，名称仅允许 1–64 位字母、数字、下划线和连字符。', 2);
    if (config.clouds?.some(item => item.name === name)) throw new CliError('SERVER_EXISTS', '同名 cloud 已存在，请先移除或使用其他名称。', 2);
    const official = values.official === true;
    if (official && (values.url || values['token-prompt'] || values['token-stdin'])) throw new CliError('INVALID_ARGUMENT', '官方 Cloud 不接受 --url 或 Cloud Token 输入。', 2);
    if (!official && !values.url) throw new CliError('INVALID_ARGUMENT', '添加自定义 Cloud 需要 --url。', 2);
    const token = !official && (values['token-prompt'] || values['token-stdin']) ? await readToken(values['token-stdin'] === true) : undefined;
    const url = official ? undefined : validateCloudUrl(String(values.url));
    const entry: CloudEntry = official ? { name, official: true } : { name, url, ...(token ? { token } : {}) };
    // 验证连通性与鉴权（通过 HTTP 网关语义访问 /api/cloud/info）。
    const info = await cloudRequest(entry, '/api/cloud/info') as { name?: string; protocol?: number };
    if (info.name !== 'endlesst-cloud' || info.protocol !== CLOUD_PROTOCOL_VERSION) {
      throw new CliError('INCOMPATIBLE_SERVER', '该地址不是 endlesst-cloud（或协议版本不兼容）。', 3);
    }
    config.clouds = [...(config.clouds ?? []), entry];
    await writeServers(config);
    return { cloud: { name, ...(official ? { official: true } : { url }), hasToken: Boolean(token) } };
  }

  if (command === 'cloud list') {
    if (values.cloud !== undefined) throw new CliError('INVALID_ARGUMENT', '--cloud requires device list to query devices.', 2);
    return { clouds: (config.clouds ?? []).map(({ token, auth, client, ...cloud }) => ({ ...cloud, hasToken: Boolean(token || auth), ...(auth ? { authenticated: true, expiresAt: auth.expiresAt } : {}), ...(client ? { clientId: client.id } : {}) })) };
  }

  if (command === 'device list') {
    if (!NAME_PATTERN.test(cloudName)) throw new CliError('INVALID_ARGUMENT', '--cloud requires a saved Cloud name.', 2);
    const cloud = requireCloud(config, cloudName);
    const guest = !cloud.auth && !cloud.token;
    const devices = guest ? config.servers.filter(server => server.cloud === cloud.name).map(({ deviceId }) => ({ deviceId })) : await fetchDevices(cloud);
    return { cloud: cloud.name, devices, ...(guest ? { guest: true } : {}) };
  }

  if (command === 'cloud remove') {
    if (!NAME_PATTERN.test(name)) throw new CliError('INVALID_ARGUMENT', '需要 --name。', 2);
    if (!config.clouds?.some(item => item.name === name)) throw new CliError('UNKNOWN_SERVER', `未添加 cloud ${name}。`, 2);
    config.clouds = config.clouds.filter(item => item.name !== name);
    await writeServers(config);
    return { removed: name };
  }

  if (command === 'device connect') {
    if (!NAME_PATTERN.test(cloudName)) throw new CliError('INVALID_ARGUMENT', '需要 --cloud <已保存的 cloud 名称>。', 2);
    const cloud = requireCloud(config, cloudName);
    let deviceId = String(values.device ?? '');
    if (!deviceId && !values['device-name'] && cloud.auth) {
      const devices = await fetchDevices(cloud);
      if (devices.length === 1) deviceId = devices[0].deviceId;
      else if (!devices.length) throw new CliError('DEVICE_UNKNOWN', '账号中还没有设备，请先在 Terminal 菜单栏“平台 → 账号”登录。', 2);
      else if (process.stdin.isTTY && !values.json) {
        devices.forEach((device, index) => console.error(`${index + 1}. ${device.name} (${device.online ? 'online' : 'offline'})`));
        const prompt = createInterface({ input: process.stdin, output: process.stderr });
        try {
          const selected = Number(await prompt.question('Select a device: '));
          if (!Number.isInteger(selected) || selected < 1 || selected > devices.length) throw new CliError('INVALID_ARGUMENT', '请选择列表中的设备序号。', 2);
          deviceId = devices[selected - 1].deviceId;
        } finally { prompt.close(); }
      } else throw new CliError('DEVICE_REQUIRED', `请选择 --device-name <设备名称>：${devices.map(device => device.name).join('、')}`, 2);
    }
    if (values['device-name']) {
      if (values.device) throw new CliError('INVALID_ARGUMENT', '--device 与 --device-name 只能选择一种。', 2);
      if (!cloud.auth && !cloud.token) throw new CliError('AUTH_FAILED', '按设备名称选择需要先登录账号。', 3);
      const matches = (await fetchDevices(cloud)).filter(item => item.name === values['device-name']);
      if (matches.length !== 1) throw new CliError(matches.length ? 'AMBIGUOUS_DEVICE' : 'DEVICE_UNKNOWN', matches.length ? '同名设备不止一台，请在 Terminal 修改设备名称。' : '账号中没有这个设备名称。', 2);
      deviceId = matches[0].deviceId;
    }
    if (!isValidDeviceId(deviceId)) throw new CliError('INVALID_ARGUMENT', '需要 --device-name <设备名称>，或 --device <设备 ID>。', 2);
    const transportValue = String(values.transport ?? 'auto');
    if (!['auto', 'relay', 'p2p', 'turn'].includes(transportValue)) throw new CliError('INVALID_ARGUMENT', '--transport 仅支持 auto|relay|p2p|turn。', 2);
    const transport = transportValue as 'auto' | 'relay' | 'p2p' | 'turn';
    const stunServer = values['stun-server'] === undefined ? undefined : String(values['stun-server']);
    if (stunServer !== undefined && !stunServerSchema.safeParse(stunServer).success) {
      throw new CliError('INVALID_ARGUMENT', '--stun-server 必须是有效的主机名或 IP 与端口，例如 stun.example.com:3478。', 2);
    }
    let defaultName = config.servers.find(server => server.deviceId === deviceId && server.cloud === cloudName)?.name;
    if (!defaultName && cloud.auth) {
      defaultName = 'terminal';
      for (let suffix = 2; config.servers.some(server => server.name === defaultName); suffix++) defaultName = `terminal-${suffix}`;
    }
    const serverName = String(values.as ?? defaultName ?? deviceId);
    if (!NAME_PATTERN.test(serverName)) throw new CliError('INVALID_ARGUMENT', '--as 名称仅允许 1–64 位字母、数字、下划线和连字符。', 2);
    const existing = config.servers.find(server => server.name === serverName);
    if (existing && (existing.deviceId !== deviceId || existing.cloud !== cloudName)) throw new CliError('SERVER_EXISTS', '同名服务端条目已存在，请使用 --as 指定其他名称。', 2);
    if (existing?.access) {
      if (values['token-prompt'] || values['token-stdin']) throw new CliError('INVALID_ARGUMENT', 'Saved device authorization does not require a master key.', 2);
      const client = await resolveClient({ device: existing.name, cloud: cloudName, transport, ...(stunServer ? { 'stun-server': stunServer } : {}) });
      try {
        const caps = await client.capabilities(), latest = await readServers(); latest.default = serverName;
        const saved = latest.servers.find(value => value.name === serverName)!;
        saved.transport = transport; if (stunServer) saved.stunServer = stunServer;
        await writeServers(latest);
        return { device: publicDevice(saved), deviceName: caps.name, version: caps.version, transport: client.transport };
      } finally { await client.dispose(); }
    }
    if (cloud.auth && (values['token-prompt'] || values['token-stdin'])) throw new CliError('INVALID_ARGUMENT', 'Account devices use the signed-in client authorization.', 2);
    const deviceToken = values['token-prompt'] || values['token-stdin'] ? await readToken(values['token-stdin'] === true) : existing?.token;
    let device: { name: string; version: string };
    if (!cloud.auth && !cloud.token) {
      if (!deviceToken) throw new CliError('TOKEN_REQUIRED', '游客连接需要 --token-prompt 或 --token-stdin 输入设备访问秘钥。', 2);
      const connection = await cloudConnection(cloud);
      const opened = await openCloudDevice({ cloudUrl: connection.url, cloudToken: '', deviceId, deviceToken, transport, ...(stunServer ? { stunServer } : {}) });
      try {
        opened.client.expectedDeviceId = deviceId;
        const caps = await opened.client.capabilities();
        device = { name: caps.name, version: caps.version };
      } finally { await opened.close(); }
    } else {
      const found = (await fetchDevices(cloud)).find(item => item.deviceId === deviceId);
      if (!found) throw new CliError('DEVICE_UNKNOWN', `设备 ${deviceId} 未在 cloud 注册过。`, 2);
      if (!found.online) throw new CliError('DEVICE_OFFLINE', `设备 ${deviceId} 当前不在线（lastSeen：${found.lastSeen ?? '未知'}）。`, 2);
      device = found;
      if (cloud.auth) {
        if (!cloud.client) throw new CliError('LOGIN_REQUIRED', '请执行 cloud login，授权当前客户端。', 3);
        const connection = await cloudConnection(cloud);
        const opened = await openCloudDevice({ cloudUrl: connection.url, cloudToken: connection.token!, memberClient: connection.client, deviceId, transport, ...(stunServer ? { stunServer } : {}) });
        try { await opened.client.capabilities(); } finally { await opened.close(); }
      }
    }
    const latest = await readServers();
    latest.servers = latest.servers.filter(server => server.name !== serverName);
    latest.default = serverName;
    const saved = {
      name: serverName,
      cloud: cloudName,
      deviceId,
      ...(deviceToken ? { token: deviceToken } : {}),
      transport,
      ...(stunServer ? { stunServer } : {}),
    };
    latest.servers.push(saved);
    await writeServers(latest);
    return { device: publicDevice(saved), deviceName: device.name, version: device.version };
  }

  throw new CliError('UNKNOWN_COMMAND', '未知 cloud 管理命令。', 2);
}
