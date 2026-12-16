import { checkBinding } from './services/access-policy.js';
import { startDirect, type DirectOptions } from './api/direct.js';
import { TokenStore } from './config/token-store.js';
import { IdentityStore } from './config/identity-store.js';
import { registerTokenRoutes } from './api/token.js';
import { isLocalAddress } from './api/auth.js';
import type { Socket } from 'node:net';
import { createRequire } from 'node:module';
import Fastify from 'fastify';
import { MAX_REQUEST_BODY_BYTES } from '../common/limits.js';
import { connectableHost, getDefaultConfigDir, removeRuntimeEndpoint, writeRuntimeEndpoint } from '../common/runtime.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SerialManager } from './serial/manager.js';
import { setupDeviceRpc } from './api/device-rpc.js';
import { AppConfigStore } from './config/store.js';
import { VideoManager } from './video/manager.js';
import { registerAgentRoutes } from './api/agent-rest.js';
import { AgentManager } from './agent/manager.js';
import { RpcRuntime } from './services/audit.js';
import { RpcGateway } from './services/rpc-gateway.js';
import { WindowsDesktopService } from './windows-desktop/service.js';
import { ResidentDesktopWorker } from './windows-desktop/worker.js';
import type { MatterService } from './services/matter-service.js';
import type { TerminalUpdateService } from './services/terminal-updater.js';
import { officialCloudUrl } from '../common/cloud/official.js';
import { TerminalAccountService } from './services/account-service.js';
import { MemberGrants } from '../common/cloud/member-access.js';
import { DeviceAccessService } from './services/device-access.js';
import { AccessError } from '../common/device-access.js';
import { startWeChatInbox, windowsWeChatInboxOptions, type WeChatInboxOptions } from './services/wechat-inbox.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// 测试期解析到仓库根 package.json，运行期（dist/terminal）解析到 packages/terminal/package.json，版本锁步一致。
const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

export interface ServerOptions {
  offline?: boolean;
  monitor?: string;
  direct?: DirectOptions;
  /** 模拟设备测试注入；生产由 gateway 创建内置 Matter 服务。 */
  matter?: MatterService;
  /** 桌面运行时注入的版本检查与下载服务。 */
  updates?: TerminalUpdateService;
  desktop?: import('./electron/preferences.js').DesktopSettings;
  port?: number;
  host?: string;
  /** 显式指定远程访问秘钥并持久化（等价 ENDLESS_TERMINAL_TOKEN）。 */
  token?: string;
  /** 显式启用并持久化局域网免密模式；与 token 互斥。 */
  noAuth?: boolean;
  capturesDir?: string;
  webDir?: string;
  configDir?: string;
  wechatInbox?: WeChatInboxOptions;
  /** 启动参数注入的 agent 覆盖项（写入配置后生效）。 */
  agent?: { enabled?: boolean; mode?: 'official' | 'custom'; cloudUrl?: string; registrationToken?: string };
}

export interface RunningServer {
  address: string;
  port: number;
  deviceId: string;
  wechatInboxPort?: number;
  /** 远程连接是否要求 bearer 秘钥；本机管理界面轮换后立即生效。 */
  readonly authRequired: boolean;
  /** 本次启动新生成的秘钥；仅首次生成时存在，不打印到日志。 */
  generatedToken?: string;
  manager: SerialManager;
  videoManager: VideoManager;
  agent: AgentManager;
  close: () => Promise<void>;
}

export async function startServer(options: ServerOptions = {}): Promise<RunningServer> {
  // 默认随机端口（0）：避免与其他软件抢占固定端口；实际端口写入运行时端点文件供本机 CLI 发现。
  const port = options.port ?? 0;
  // 默认只绑回环：远程访问经 Cloud P2P 或 relay。
  const host = options.host ?? '127.0.0.1';
  if ((options.direct || options.offline) && (!isLocalAddress(host) || options.noAuth)) throw new Error('离线与直连模式要求管理端仅监听回环并启用鉴权。');
  if (options.offline && options.agent) throw new Error('离线模式不能指定 Cloud 参数。');
  const capturesDir = options.capturesDir ?? join(process.cwd(), 'captures');
  const webDir = options.webDir ?? join(__dirname, 'web');
  const configDir = options.configDir ?? getDefaultConfigDir();
  const tokenStore = new TokenStore(configDir);
  await tokenStore.initialize({ token: options.token, noAuth: options.noAuth });
  if ((options.offline || options.direct) && !tokenStore.authRequired()) throw new Error('请先在本机启用设备鉴权。');
  const token = tokenStore.current;
  const manager = new SerialManager();
  const videoManager = new VideoManager(capturesDir);
  const configStore = new AppConfigStore(options.configDir ? join(options.configDir, 'svr-config.json') : undefined);
  const runtime = new RpcRuntime();
  // 身份与 agent 是否启用无关：启动时始终确保唯一 deviceId，并迁移旧版 agent.deviceId。
  const identityStore = new IdentityStore(configDir);
  const legacyDeviceId = await configStore.readLegacyDeviceId();
  const deviceId = await identityStore.ensure(legacyDeviceId);
  if (legacyDeviceId) await configStore.dropLegacyDeviceId();
  if (identityStore.generated()) console.log(`已生成本机唯一 deviceId 并持久化：${deviceId}`);
  const rpcGateway = new RpcGateway(manager, configStore, videoManager, runtime, version, {
    deviceId,
    authRequired: tokenStore.authRequired,
  }, options.matter);
  if (process.platform === 'win32') rpcGateway.windowsDesktop = new WindowsDesktopService(new ResidentDesktopWorker(), rpcGateway.reliable);
  rpcGateway.updates = options.updates;
  rpcGateway.desktop = options.desktop;
  const app = Fastify({ bodyLimit: MAX_REQUEST_BODY_BYTES });

  await app.register(import('@fastify/static'), { root: webDir, prefix: '/' });
  // HTTP 只保留静态 Web UI、本机引导、token 和 agent 管理；设备能力全部走 /ws RPC。

  let actualPort = port;
  let direct: Awaited<ReturnType<typeof startDirect>> | undefined;
  const memberGrants = new MemberGrants(grant => {
    const actor = `token:${grant.tokenHash.slice(0, 16)}:client:${grant.clientId}`;
    deviceRpc.invalidateActor(actor);
    rpcGateway.jobs.closeMatching(job => job.owner === actor);
    void rpcGateway.releaseSessionsForOwner(actor).catch(() => {});
  });
  const access = new DeviceAccessService(configDir, deviceId, (grant, code) => {
    const actor = `token:${grant.tokenHash.slice(0, 16)}:client:${grant.clientId}`;
    deviceRpc.invalidateActor(actor);
    rpcGateway.jobs.closeMatching(job => job.owner === actor);
    void rpcGateway.releaseSessionsForOwner(actor).catch(() => {});
    rpcGateway.control.release(actor);
    direct?.rpc.invalidateActor(actor);
    agent.revokeAccess(grant.id, code as 'ACCESS_REVOKED' | 'ACCESS_EXPIRED');
  });
  await access.load();
  const agent = new AgentManager({
    offline: options.offline,
    access,
    memberGrants,
    configStore,
    tokenStore,
    deviceId,
    mainPort: () => actualPort,
    version,
    capabilities: () => [...rpcGateway.methods()],
  });
  registerAgentRoutes(app, agent, token);

  const remoteConnections = new Set<Socket>();
  app.server.on('connection', socket => {
    if (isLocalAddress(socket.remoteAddress ?? '')) return;
    remoteConnections.add(socket);
    socket.once('close', () => remoteConnections.delete(socket));
  });
  let deviceRpc: ReturnType<typeof setupDeviceRpc>;
  const invalidateRemote = async () => {
    // 轮换使远程连接与远程持有的 session 失效；本机回环连接和会话不受影响。
    await rpcGateway.invalidateRemoteSessions();
    deviceRpc.invalidateRemote();
    direct?.rpc.invalidateRemote();
    for (const socket of remoteConnections) socket.destroy();
  };
  registerTokenRoutes(app, tokenStore, invalidateRemote, deviceId);
  const agentConfig = async () => {
    const config = await agent.readConfig();
    return { agent: { enabled: config.enabled, guestEnabled: config.guestEnabled, cloudUrl: config.mode === 'official' ? officialCloudUrl() : config.cloudUrl, name: config.name, paired: config.registrationState === 'paired' }, status: { ...agent.status(), deviceId } };
  };
  rpcGateway.management = {
    agentGet: agentConfig,
    agentSet: async input => {
      const current = await agent.readConfig();
      await agent.configure({ ...input, ...(current.mode === 'official' && input.cloudUrl === officialCloudUrl() ? { mode: 'official' as const } : {}) });
      return agentConfig();
    },
    rotate: async () => {
      const token = await tokenStore.rotate();
      await invalidateRemote();
      return { token, authRequired: true };
    },
  };
  if (!options.offline) rpcGateway.account = new TerminalAccountService({ configDir, deviceId, agentGet: agentConfig,
    enable: async repair => { const current = await agent.readConfig(); if (!current.enabled || repair) await agent.configure({ enabled: true, ...(repair ? { registrationState: 'unpaired' as const } : {}) }); } });

  rpcGateway.access = { service: access, prepare: async () => {
    if (options.offline) throw new AccessError('OFFLINE');
    if (!tokenStore.authRequired()) throw new AccessError('AUTH_REQUIRED');
    const current = await agent.readConfig();
    if (!current.enabled) await agent.configure({ enabled: true, ...(current.mode === 'official' ? { guestEnabled: true } : {}) });
    return current.mode === 'official' ? officialCloudUrl() : current.cloudUrl;
  } };
  deviceRpc = setupDeviceRpc(app.server, rpcGateway, token, memberGrants, access);
  const address = await app.listen({ port, host });
  if (options.direct) {
    try {
      direct = await startDirect(options.direct, access, rpcGateway);
      rpcGateway.access.direct = direct.endpoint;
    } catch (error) {
      await deviceRpc.close(); await app.close(); rpcGateway.close(); throw error;
    }
  }
  if (options.monitor) {
    try {
      const profile = (await configStore.read()).targets.find(item => item.id === options.monitor);
      if (!profile?.serial) throw new Error('找不到指定的串口档案。');
      await checkBinding(profile.serial, manager);
      await rpcGateway.invoke('session.open', { port: profile.serial.port, baudRate: profile.serial.baudRate },
        { actor: 'local:monitor', isLocal: true });
    } catch (error) {
      await direct?.close(); await deviceRpc.close(); await app.close(); rpcGateway.close(); throw error;
    }
  }
  access.start();

  const serverAddress = app.server.address();
  actualPort = typeof serverAddress === 'object' && serverAddress ? serverAddress.port : port;

  // 运行时端点只供本机管理与附着，直连客户端使用邀请中的 TLS 端点。
  await writeRuntimeEndpoint({
    version: 1,
    port: actualPort,
    host: connectableHost(host),
    pid: process.pid,
    deviceId,
    startedAt: new Date().toISOString(),
  }, configDir).catch((error: unknown) => console.warn('运行时端点文件写入失败：', error instanceof Error ? error.message : error));

  if (options.agent) {
    const current = await configStore.readAgentConfig();
    await configStore.writeAgentConfig({
      ...current,
      ...(options.agent.enabled !== undefined ? { enabled: options.agent.enabled } : {}),
      ...(options.agent.mode ? { mode: options.agent.mode } : options.agent.cloudUrl ? { mode: 'custom' } : {}),
      ...(options.agent.cloudUrl ? { cloudUrl: options.agent.cloudUrl } : {}),
      ...(options.agent.registrationToken ? { registrationToken: options.agent.registrationToken, registrationState: 'paired' as const } : {}),
    });
  }
  await agent.start().catch((error: unknown) => console.warn('cloud agent 启动失败：', error instanceof Error ? error.message : error));
  await rpcGateway.matter.setEnabled((await configStore.readPermissions()).matter)
    .catch(() => console.warn('Matter controller restore failed'));
  const wechatOptions = options.wechatInbox ?? windowsWeChatInboxOptions();
  const wechatInbox = wechatOptions && await startWeChatInbox(wechatOptions).catch(() => {
    console.warn('WeChat inbox failed to start. Check its settings and listen port.');
  });
  if (wechatInbox) console.log(`WeChat inbox listening at http://127.0.0.1:${wechatInbox.port}/wechat`);

  return {
    address,
    port: actualPort,
    deviceId,
    wechatInboxPort: wechatInbox?.port,
    get authRequired() { return tokenStore.authRequired(); },
    ...(tokenStore.generatedToken ? { generatedToken: tokenStore.generatedToken } : {}),
    manager,
    videoManager,
    agent,
    close: async () => {
      await wechatInbox?.close().catch(() => console.warn('WeChat inbox failed to close.'));
      access.close();
      await direct?.close();
      await agent.stop().catch(() => {});
      videoManager.stopAllStreams();
      await deviceRpc.close();
      rpcGateway.close();
      await rpcGateway.jobs.drained();
      await rpcGateway.media.drained();
      await rpcGateway.matter.close();
      for (const session of manager.listSessions()) {
        await manager.disconnect(session.config.port);
      }
      await app.close();
      await removeRuntimeEndpoint(process.pid, configDir);
    },
  };
}
