import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CliError, DeviceClient } from './client.js';
import { readToken, validateToken } from './token-input.js';
import { deviceIdSchema, isValidDeviceId } from '../common/identity.js';
import { getDefaultConfigDir } from '../common/runtime.js';
import { officialCloudUrl } from '../common/cloud/official.js';
import { memberClientSchema, memberDeviceToken, type MemberClient } from '../common/cloud/member-access.js';
import { openDirect } from './direct.js';
import { directEndpointSchema, accessCredentialSchema, decodeInvitation, type AccessGrant } from '../common/device-access.js';

const nameSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const tokenSchema = z.string().min(1).max(4096).regex(/^[^\s\x00-\x1f\x7f]+$/);
let cloudTransportLoaded = false;
export async function openCloudDevice(options: import('./cloud-tunnel.js').CloudDeviceOptions) {
  cloudTransportLoaded = true;
  const { createCloudDeviceClient } = await import('./cloud-tunnel.js');
  if (options.invitation) {
    try { return await createCloudDeviceClient({ ...options, invitation: undefined }); }
    catch (error) { if (!(error instanceof CliError) || error.code !== 'ACCESS_NOT_FOUND') throw error; }
  }
  return createCloudDeviceClient(options);
}

/** CLI 单次命令结束后释放 node-datachannel 的全局原生线程。 */
export async function shutdownCloudRuntime(): Promise<void> {
  if (!cloudTransportLoaded) return;
  const { shutdownP2PRuntime } = await import('../common/cloud/p2p.js');
  await shutdownP2PRuntime();
}
export const stunServerSchema = z.string().max(255).regex(/^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+):[1-9][0-9]{0,4}$/)
  .refine(value => Number(value.slice(value.lastIndexOf(':') + 1)) <= 65535);
const serverEntrySchema = z.object({
  name: nameSchema,
  token: tokenSchema.optional(),
  access: accessCredentialSchema.optional(),
  direct: directEndpointSchema.optional(),
  pendingInvitation: z.string().max(8192).optional(),
  cloud: nameSchema,
  deviceId: deviceIdSchema,
  transport: z.enum(['auto', 'relay', 'p2p', 'turn']).optional(),
  stunServer: stunServerSchema.optional(),
}).strict();
const schema = z.object({
  version: z.literal(1),
  default: z.string().optional(),
  servers: z.array(serverEntrySchema),
  clouds: z.array(z.object({ name: nameSchema, official: z.literal(true).optional(), url: z.string().optional(), token: tokenSchema.optional(), client: memberClientSchema.optional(),
    auth: z.object({ accessToken: tokenSchema, refreshToken: tokenSchema.optional(), expiresAt: z.number().int().positive() }).optional() })
    .refine(cloud => cloud.official ? !cloud.url && !cloud.token : Boolean(cloud.url), { message: 'cloud 必须选择官方预置或提供自定义地址。' })).optional(),
});
export type ServerConfig = z.infer<typeof schema>;
export type CloudEntry = NonNullable<ServerConfig['clouds']>[number];

interface CloudConnection { url: string; token?: string; client?: MemberClient }
export function deviceCloudConnection(cloud: CloudEntry): CloudConnection {
  const url = cloud.official ? officialCloudUrl() : cloud.url;
  if (!url) throw new CliError('INVALID_CONFIG', 'Cloud URL is missing.', 2);
  return { url };
}
export async function saveDeviceGrant(name: string, grant: AccessGrant): Promise<void> {
  const config = await readServers(), entry = config.servers.find(value => value.name === name);
  if (!entry?.access || entry.access.id !== grant.id || entry.access.clientId !== grant.clientId) throw new CliError('INVALID_CONFIG', 'Device authorization changed during connection.', 2);
  if (!entry.pendingInvitation && entry.access.expiresAt === grant.expiresAt) return;
  entry.access = { ...entry.access, ...grant }; delete entry.pendingInvitation;
  await writeServers(config);
}
const refreshingClouds = new Map<string, Promise<CloudConnection>>();
export async function cloudConnection(cloud: CloudEntry): Promise<CloudConnection> {
  if (cloud.auth) {
    if (cloud.auth.expiresAt <= Date.now() + 30_000) {
      const saved = (await readServers()).clouds?.find(item => item.name === cloud.name);
      if (saved?.auth && saved.client?.id === cloud.client?.id && saved.url === cloud.url && saved.official === cloud.official) cloud.auth = saved.auth;
    }
    const url = cloud.official ? officialCloudUrl() : cloud.url;
    if (!url) throw new CliError('INVALID_CONFIG', 'Cloud 缺少地址。', 2);
    if (cloud.auth.expiresAt > Date.now() + 30_000) return { url, token: cloud.auth.accessToken, client: cloud.client };
    const key = `${configPath()}:${cloud.name}`;
    const previous = refreshingClouds.get(key); if (previous) return previous;
    const refresh = (async () => {
      if (!cloud.auth?.refreshToken) throw new CliError('LOGIN_REQUIRED', '会员登录已过期，请执行 cloud login。', 3);
      const base = url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/+$/, '');
      let response: Response;
      try {
        response = await fetch(`${base}/api/account/refresh`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refreshToken: cloud.auth.refreshToken }), signal: AbortSignal.timeout(8000) });
      } catch { throw new CliError('CONNECTION_FAILED', '无法刷新会员登录，请检查网络。', 3); }
      if (!response.ok) { await response.body?.cancel(); throw new CliError('LOGIN_REQUIRED', '会员登录已过期，请执行 cloud login。', 3); }
      const next = z.object({ accessToken: tokenSchema, refreshToken: tokenSchema.optional(), expiresAt: z.number().int().positive() }).parse(await response.json());
      const config = await readServers();
      const saved = config.clouds?.find(item => item.name === cloud.name);
      if (!saved?.auth || saved.auth.refreshToken !== cloud.auth.refreshToken) throw new CliError('LOGIN_REQUIRED', '登录状态已改变，请重新执行命令。', 3);
      saved.auth = next;
      await writeServers(config);
      cloud.auth = next;
      return { url, token: next.accessToken, client: cloud.client };
    })();
    refreshingClouds.set(key, refresh);
    try { return await refresh; } finally { refreshingClouds.delete(key); }
  }
  if (cloud.official) {
    return { url: officialCloudUrl() };
  }
  if (!cloud.url) throw new CliError('INVALID_CONFIG', '自定义 Cloud 缺少地址。', 2);
  return { url: cloud.url, token: cloud.token };
}
/** CLI 凭据与服务端数据共用平台配置目录（ENDLESS_TERMINAL_CONFIG_DIR），本文件可单独覆盖。 */
export function configPath(): string { return process.env.ENDLESS_TERMINAL_CLIENT_CONFIG ?? join(getDefaultConfigDir(), 'cli-servers.json'); }
export async function persistentClientId(): Promise<string> {
  const path = join(dirname(configPath()), 'cli-client-id.json');
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { clientId?: unknown };
    if (typeof parsed.clientId !== 'string' || !/^[0-9a-f]{32}$/.test(parsed.clientId)) throw new Error('Invalid client ID');
    return parsed.clientId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new CliError('INVALID_CONFIG', '客户端身份文件无效。', 2);
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const clientId = randomBytes(16).toString('hex');
  try { await writeFile(path, JSON.stringify({ clientId }) + '\n', { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return persistentClientId();
    throw error;
  }
  return clientId;
}
export async function readServers(): Promise<ServerConfig> {
  try {
    const config = schema.parse(JSON.parse(await readFile(configPath(), 'utf8')));
    if (new Set(config.servers.map(server => server.name)).size !== config.servers.length || (config.default && !config.servers.some(server => server.name === config.default))) throw new Error();
    return config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, servers: [] };
    throw new CliError('INVALID_CONFIG', `客户端服务端配置无效，请检查 ${configPath()}（可用 ENDLESS_TERMINAL_CLIENT_CONFIG 覆盖）。`, 2);
  }
}
export async function writeServers(config: ServerConfig): Promise<void> {
  schema.parse(config);
  const path = configPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}
export async function resolveDirect(entry: ServerConfig['servers'][number]) {
  const opened = await openDirect(entry);
  if (entry.pendingInvitation) {
    try {
      const { id, clientId, mode, expiresAt } = entry.access!;
      await saveDeviceGrant(entry.name, opened.grant ?? { id, clientId, mode, expiresAt });
    } catch (error) { await opened.client.dispose(); throw error; }
  }
  return opened;
}

/** 显式直连条目不进入 Cloud、常驻隧道或中继回落。 */
export async function resolveClient(values: Record<string, unknown>): Promise<DeviceClient> {
  if (values.url !== undefined || values.server !== undefined) throw new CliError('INVALID_ARGUMENT', '设备连接仅接受 --device <deviceId> 与可选 --cloud；不接受地址或服务端别名。', 2);
  const config = await readServers();
  const named = !isValidDeviceId(values.device) ? config.servers.find(item => item.name === values.device && (values.cloud === undefined || item.cloud === values.cloud)) : undefined;
  if (values.device !== undefined && !isValidDeviceId(values.device) && !named) throw new CliError('INVALID_ARGUMENT', '--device 需要已保存的设备名称或设备 ID。', 2);
  const selected = config.servers.find(item => item.name === config.default && (values.device === undefined || values.device === item.deviceId));
  const deviceId = named?.deviceId ?? values.device ?? selected?.deviceId;
  if (!deviceId) throw new CliError('DEVICE_REQUIRED', 'Use device connect --invite-stdin with an invitation from Terminal, or cloud login and device connect for account devices.', 2);
  const candidates = config.servers.filter(item => item.deviceId === deviceId && (values.cloud === undefined || item.cloud === values.cloud));
  if (candidates.length > 1 && !named && (!selected || values.device !== undefined && new Set(candidates.map(item => item.cloud)).size > 1)) throw new CliError('INVALID_ARGUMENT', '该 deviceId 配置了多个 Cloud，请同时指定 --cloud。', 2);
  const saved = named ?? (selected && candidates.includes(selected) ? selected : candidates[0]);
  if (!saved) throw new CliError('DEVICE_NOT_PAIRED', 'Accept an invitation from Terminal with device connect --invite-stdin, or select an account device with device connect.', 2);
  if (saved.direct) {
    if (values.transport || values.cloud || values['stun-server']) throw new CliError('INVALID_ARGUMENT', '直连设备不能指定 Cloud 传输参数。', 2);
    return (await resolveDirect(saved)).client;
  }
  const cloud = config.clouds?.find(item => item.name === saved.cloud);
  if (!cloud) throw new CliError('UNKNOWN_SERVER', `设备引用的 Cloud ${saved.cloud} 不存在，请先 cloud login 或 cloud add。`, 2);
  if (values.transport === undefined && values['stun-server'] === undefined) {
    const attached = await attachDaemonTunnel(saved.name, saved.deviceId, saved.access?.key ?? (cloud.client ? memberDeviceToken(cloud.client, saved.deviceId) : saved.token), saved.access?.clientId ?? cloud.client?.id);
    if (attached) return attached;
  }
  const connection = saved.access ? deviceCloudConnection(cloud) : await cloudConnection(cloud);
  const transport = values.transport ?? saved.transport ?? 'auto';
  if (!['auto', 'relay', 'p2p', 'turn'].includes(String(transport))) throw new CliError('INVALID_ARGUMENT', '--transport 仅支持 auto|relay|p2p|turn。', 2);
  const stunServer = values['stun-server'] ?? saved.stunServer;
  if (stunServer !== undefined && !stunServerSchema.safeParse(String(stunServer)).success) throw new CliError('INVALID_ARGUMENT', '--stun-server 必须是有效的主机名或 IP 与端口。', 2);
  cloudTransportLoaded = true;
  const device = await openCloudDevice({
    cloudUrl: connection.url, cloudToken: connection.token ?? '', deviceId: saved.deviceId,
    memberClient: connection.client,
    accessCredential: saved.access, invitation: saved.pendingInvitation ? decodeInvitation(saved.pendingInvitation) : undefined,
    onAuthorized: grant => saveDeviceGrant(saved.name, grant),
    deviceToken: saved.token, transport: transport as 'auto' | 'relay' | 'p2p' | 'turn',
    clientId: await persistentClientId(), ...(stunServer ? { stunServer: String(stunServer) } : {}),
  });
  device.client.dispose = device.close;
  device.client.transport = device.transport;
  device.client.expectedDeviceId = saved.deviceId;
  return device.client;
}

/**
 * 附着常驻隧道：状态文件里的本机监听端点直连 gateway（隧道由 connection 启动的进程持有）。
 * 探活失败或条目不匹配时返回 undefined，回落到内联建立。
 */
async function attachDaemonTunnel(name: string, deviceId: string, token?: string, memberClientId?: string): Promise<DeviceClient | undefined> {
  const { readDaemonState, daemonPidAlive } = await import('./daemon.js');
  const state = await readDaemonState();
  if (!state || !daemonPidAlive(state.pid)) return undefined;
  const tunnel = state.tunnels[name];
  if (!tunnel || tunnel.deviceId !== deviceId) return undefined;
  const client = new DeviceClient(tunnel.url, tunnel.token);
  client.clientId = memberClientId ?? await persistentClientId();
  client.expectedDeviceId = deviceId;
  client.transport = tunnel.transport;
  client.connectionDiagnostics = () => tunnel.diagnostics;
  try {
    await client.capabilities(3000);
    return client;
  } catch {
    await client.dispose().catch(() => { /* 探活失败的连接直接丢弃 */ });
    return undefined;
  }
}
export function publicDevice({ token, access, pendingInvitation, direct, ...device }: ServerConfig['servers'][number]) {
  return { ...device, ...(direct ? { transport: 'direct', url: direct.url, cloud: undefined } : {}), hasToken: Boolean(token),
    ...(access ? { authorization: { id: access.id, mode: access.mode, expiresAt: access.expiresAt, pending: Boolean(pendingInvitation) } } : {}) };
}

export async function deviceCommand(command: string, values: Record<string, unknown>): Promise<unknown> {
  const inputToken = values['token-prompt'] || values['token-stdin'];
  if ([values['token-prompt'], values['token-stdin'], values['token-env']].filter(Boolean).length > 1) throw new CliError('INVALID_ARGUMENT', 'token 输入方式只能选择一种。', 2);
  if (inputToken && command !== 'device set-key') throw new CliError('INVALID_ARGUMENT', 'Key input requires device set-key.', 2);
  if (values.url !== undefined) throw new CliError('INVALID_ARGUMENT', '设备连接不接受地址，请使用 deviceId。', 2);
  if (command === 'device status' || command === 'device audit') {
    const client = await resolveClient(values);
    try {
      if (command === 'device audit') {
        const limit = Number(values.limit ?? 100);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new CliError('INVALID_ARGUMENT', '--limit must be an integer between 1 and 500.', 2);
        return await client.history(limit);
      }
      const started = performance.now();
      const capabilities = await client.capabilities();
      const status = { ...capabilities, transport: client.transport, rpcLatencyMs: Math.round(performance.now() - started), connection: client.connectionDiagnostics?.() };
      if (!values.detail) return status;
      if (!capabilities.methods.includes('config.files.get') || !capabilities.methods.includes('config.permissions.get'))
        return { ...status, health: await client.health() };
      const [health, permissions, transferRoots] = await Promise.all([
        client.health(), client.call<{ permissions: unknown }>('config.permissions.get'), client.call<{ files: unknown }>('config.files.get'),
      ]);
      return { ...status, health, permissions: permissions.permissions, transferRoots: transferRoots.files };
    } finally { await client.dispose?.(); }
  }
  const config = await readServers();
  if (command === 'device list') return { devices: config.servers.map(publicDevice), default: config.default };
  const name = String(values.name ?? '');
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new CliError('INVALID_ARGUMENT', '需要 --name，名称仅允许 1–64 位字母、数字、下划线和连字符。', 2);
  const saved = config.servers.find(server => server.name === name);
  if (command === 'device set-key') {
    if (!saved) throw new CliError('UNKNOWN_SERVER', `未添加服务端 ${name}。`, 2);
    if (values.device || values.cloud) throw new CliError('INVALID_ARGUMENT', '更新 token 使用 --name 选择已保存的设备条目。', 2);
    const cloud = config.clouds?.find(item => item.name === saved.cloud);
    if (!cloud) throw new CliError('INVALID_CONFIG', '设备条目缺少 Cloud 配置。', 2);
    if (cloud.auth || saved.access) throw new CliError('INVALID_ARGUMENT', 'Device authorizations do not use the device master key. Request a new invitation to replace access.', 2);
    const token = values['token-env']
      ? validateToken(process.env[String(values['token-env'])] ?? '')
      : await readToken(values['token-stdin'] === true);
    const connection = await cloudConnection(cloud);
    cloudTransportLoaded = true;
    const { createCloudDeviceClient } = await import('./cloud-tunnel.js');
    const device = await createCloudDeviceClient({ cloudUrl: connection.url, cloudToken: connection.token ?? '', deviceId: saved.deviceId, deviceToken: token, transport: 'relay' });
    try {
      device.client.expectedDeviceId = saved.deviceId;
      await device.client.capabilities();
    } finally { await device.close(); }
    saved.token = token;
    await writeServers(config);
    return { device: publicDevice(saved) };
  } else if (command === 'device select' || command === 'device remove') {
    if (!saved) throw new CliError('UNKNOWN_SERVER', `未添加服务端 ${name}。`, 2);
    if (command === 'device select') {
      config.default = name;
      await writeServers(config);
      return { device: publicDevice(saved) };
    }
    config.servers = config.servers.filter(server => server.name !== name);
    if (config.default === name) delete config.default;
    await writeServers(config);
    return { removed: name };
  }
  throw new CliError('UNKNOWN_COMMAND', 'Unknown device command.', 2);
}
