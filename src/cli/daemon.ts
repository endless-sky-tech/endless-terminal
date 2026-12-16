import { spawn } from 'node:child_process';
import { cliProcessArgs } from './runtime.js';
import { appendFileSync, mkdirSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CliError } from './client.js';
import { configPath, cloudConnection, deviceCloudConnection, openCloudDevice, readServers, persistentClientId, saveDeviceGrant } from './servers.js';
import { decodeInvitation, type AccessCredential, type AccessInvitation } from '../common/device-access.js';
import { isValidDeviceId } from '../common/identity.js';
import type { CloudDeviceClient } from './cloud-tunnel.js';
import { connectionDiagnosticsSchema } from '../common/cloud/diagnostics.js';
import { startRpcMultiplexer } from './rpc-multiplexer.js';

/**
 * cloud 常驻连接：后台进程持有 cloud 隧道（含 P2P 打洞结果），把本机监听端点
 * 写入状态文件；普通命令优先附着该端点，省去每条命令的重复建连。
 * 状态文件与日志都在 CLI 配置目录，与 cli-servers.json 同级。
 */

const tunnelInfoSchema = z.object({
  token: z.string().min(1),
  url: z.string().min(1),
  transport: z.enum(['relay', 'p2p', 'turn']),
  cloud: z.string().min(1),
  deviceId: z.string().min(1),
  establishedAt: z.string().min(1),
  diagnostics: connectionDiagnosticsSchema,
});
const daemonStateSchema = z.object({
  version: z.literal(3),
  pid: z.number().int().positive(),
  startedAt: z.string().min(1),
  tunnels: z.record(z.string(), tunnelInfoSchema),
  errors: z.record(z.string(), z.object({ code: z.string(), message: z.string(), data: z.unknown().optional(), at: z.string() })).optional(),
});
export type DaemonState = z.infer<typeof daemonStateSchema>;

export function daemonStatePath(): string {
  return join(dirname(configPath()), 'cloud-daemon.json');
}

export async function readDaemonState(): Promise<DaemonState | undefined> {
  try {
    return daemonStateSchema.parse(JSON.parse(await readFile(daemonStatePath(), 'utf8')));
  } catch {
    return undefined;
  }
}

export function daemonPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function writeDaemonState(state: DaemonState): Promise<void> {
  const path = daemonStatePath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** 管理 CLI 复用的设备连接。 */
export async function daemonCommand(command: string, values: Record<string, unknown>): Promise<unknown> {
  if (command === 'connection start') return daemonStart(values);
  if (command === 'connection stop') return daemonStop();
  if (command === 'connection status') return daemonStatusView();
  throw new CliError('UNKNOWN_COMMAND', 'Unknown connection command.', 2);
}

async function daemonStart(values: Record<string, unknown>): Promise<unknown> {
  const config = await readServers();
  const cloudEntries = config.servers.filter(server => !server.direct && server.cloud && server.deviceId);
  let names: string[];
  if (values.device !== undefined) {
    const selector = isValidDeviceId(values.device) ? 'deviceId' : 'name';
    names = cloudEntries.filter(server => server[selector] === values.device && (values.cloud === undefined || server.cloud === values.cloud)).map(server => server.name);
    if (!names.length) throw new CliError('UNKNOWN_SERVER', 'No paired device matches --device and --cloud.', 2);
  } else {
    names = cloudEntries.filter(server => values.cloud === undefined || server.cloud === values.cloud).map(server => server.name);
  }
  if (!names.length) throw new CliError('INVALID_ARGUMENT', 'No paired devices. Run device connect before starting the daemon.', 2);

  const existing = await readDaemonState();
  if (existing && daemonPidAlive(existing.pid)) {
    throw new CliError('DAEMON_ALREADY_RUNNING', `The connection worker is already running (PID ${existing.pid}). Use connection stop before restarting it.`, 2);
  }
  await rm(daemonStatePath(), { force: true });

  // 与调用方脱离进程组；配置目录通过环境变量继承，状态文件与常驻进程保持一致。
  const child = spawn(process.execPath, cliProcessArgs(['__connection-worker', ...names]), {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();

  // 建立隧道含 ICE 打洞，可能需要数十秒；轮询状态文件直到全部条目就绪。
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await delay(200);
    const state = await readDaemonState();
    const failure = names.map(name => state?.errors?.[name]).find(Boolean);
    if (failure) throw new CliError(failure.code, failure.message, 3, failure.data);
    if (state && names.every(name => state.tunnels[name])) {
      if (!daemonPidAlive(state.pid)) throw new CliError('DAEMON_START_FAILED', '常驻进程写入状态后退出，详见配置目录 cloud-daemon.log。', 3);
      return daemonView(state);
    }
    if (state && !daemonPidAlive(state.pid)) {
      throw new CliError('DAEMON_START_FAILED', '常驻进程启动后异常退出，详见配置目录 cloud-daemon.log。', 3);
    }
  }
  throw new CliError('DAEMON_START_TIMEOUT', `常驻连接 ${names.join(' ')} 60 秒内未就绪，详见配置目录 cloud-daemon.log。`, 3);
}

async function daemonStop(): Promise<unknown> {
  const state = await readDaemonState();
  if (!state) return { running: false, stopped: true };
  if (!daemonPidAlive(state.pid)) {
    await rm(daemonStatePath(), { force: true });
    return { running: false, stopped: true, cleanedStaleState: true };
  }
  // Windows 无法投递 POSIX 信号：写停止标记，由常驻进程轮询后优雅退出。
  const marker = `${daemonStatePath()}.stop`;
  await writeFile(marker, `${JSON.stringify({ pid: state.pid })}\n`, { mode: 0o600 });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && daemonPidAlive(state.pid)) await delay(100);
  if (daemonPidAlive(state.pid)) {
    try { process.kill(state.pid); } catch { /* 已退出 */ }
    await delay(200);
  }
  await rm(marker, { force: true });
  await rm(daemonStatePath(), { force: true });
  return { running: false, stopped: true };
}

async function daemonStatusView(): Promise<unknown> {
  const state = await readDaemonState();
  if (!state) return { running: false };
  const alive = daemonPidAlive(state.pid);
  return { running: alive, pid: state.pid, startedAt: state.startedAt, tunnels: publicTunnels(state), errors: state.errors ?? {}, ...(alive ? {} : { staleState: true }) };
}

function daemonView(state: DaemonState): unknown {
  return { running: true, pid: state.pid, startedAt: state.startedAt, tunnels: publicTunnels(state), errors: state.errors ?? {} };
}
function publicTunnels(state: DaemonState) { return Object.fromEntries(Object.entries(state.tunnels).map(([name, { token, ...info }]) => [name, info])); }

interface EntrySnapshot {
  name: string;
  cloud: string;
  deviceId: string;
  token?: string;
  transport: 'auto' | 'relay' | 'p2p' | 'turn';
  stunServer?: string;
  cloudUrl: string;
  cloudToken?: string;
  memberClient?: import('../common/cloud/member-access.js').MemberClient;
  access?: AccessCredential;
  invitation?: AccessInvitation;
}

async function loadEntry(name: string): Promise<EntrySnapshot | undefined> {
  const config = await readServers();
  const saved = config.servers.find(server => server.name === name);
  if (!saved?.cloud || saved.direct || !saved.deviceId) return undefined;
  const cloud = config.clouds?.find(item => item.name === saved.cloud);
  if (!cloud) return undefined;
  const connection = saved.access ? deviceCloudConnection(cloud) : await cloudConnection(cloud);
  return {
    name,
    cloud: saved.cloud,
    deviceId: saved.deviceId,
    ...(saved.token ? { token: saved.token } : {}),
    transport: saved.transport ?? 'auto',
    ...(saved.stunServer ? { stunServer: saved.stunServer } : {}),
    cloudUrl: connection.url,
    memberClient: connection.client,
    access: saved.access, invitation: saved.pendingInvitation ? decodeInvitation(saved.pendingInvitation) : undefined,
    ...(connection.token ? { cloudToken: connection.token } : {}),
  };
}

/** 常驻进程主体：为每个条目维护隧道，断开自动重连，条目删除后停止。 */
export async function runDaemon(names: string[]): Promise<void> {
  const logPath = join(dirname(configPath()), 'cloud-daemon.log');
  const log = (message: string): void => {
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, `${new Date().toISOString()} [pid ${process.pid}] ${message}\n`);
    } catch { /* 日志失败不影响运行 */ }
  };
  // 单实例锁：独占创建，持有者退出时删除；并发 start 只有一个常驻进程存活。
  const lockPath = `${daemonStatePath()}.lock`;
  try {
    await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
    await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
  } catch {
    const holder = Number((await readFile(lockPath, 'utf8').catch(() => '')).trim());
    if (Number.isInteger(holder) && holder > 0 && daemonPidAlive(holder) && holder !== process.pid) {
      log(`已有常驻连接在运行（pid ${holder}），退出。`);
      process.exit(0);
    }
    // 锁持有者已死亡：清掉陈旧锁后重试一次。
    await rm(lockPath, { force: true });
    await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
  }
  const startedAt = new Date().toISOString();
  const tunnels: DaemonState['tunnels'] = {};
  const errors: NonNullable<DaemonState['errors']> = {};
  const supervisors = new Map<string, Promise<void>>();
  const stopping = new Set<string>();
  let running = true;
  let shuttingDown = false;

  const persist = async (): Promise<void> => {
    try {
      await writeDaemonState({ version: 3, pid: process.pid, startedAt, tunnels: { ...tunnels }, errors: { ...errors } });
    } catch (error) {
      log(`写入状态文件失败：${(error as Error).message}`);
    }
  };

  const shutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    running = false;
    log(`正在退出：${reason}`);
    void (async () => {
      await Promise.allSettled([...supervisors.values()]);
      if (Object.keys(errors).length) await persist();
      else await rm(daemonStatePath(), { force: true }).catch(() => { /* 状态文件清理失败不影响退出 */ });
      await rm(lockPath, { force: true }).catch(() => { /* 锁清理失败由陈旧锁回收兜底 */ });
      process.exit(0);
    })();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  const supervise = async (name: string): Promise<void> => {
    let attempt = 0;
    while (running && !stopping.has(name)) {
      try {
        const snapshot = await loadEntry(name);
        if (!snapshot) {
          delete tunnels[name];
          await persist();
          log(`条目 ${name} 已不存在或不可用，停止其常驻隧道。`);
          return;
        }
        let disconnected = false;
        const device: CloudDeviceClient = await openCloudDevice({
          cloudUrl: snapshot.cloudUrl,
          cloudToken: snapshot.cloudToken ?? '',
          deviceId: snapshot.deviceId,
          memberClient: snapshot.memberClient,
          accessCredential: snapshot.access, invitation: snapshot.invitation, onAuthorized: grant => saveDeviceGrant(name, grant),
          ...(snapshot.token ? { deviceToken: snapshot.token } : {}),
          transport: snapshot.transport,
          clientId: await persistentClientId(),
          ...(snapshot.stunServer ? { stunServer: snapshot.stunServer } : {}),
          onDisconnected: () => { disconnected = true; },
        });
        attempt = 0;
        const proxy = await startRpcMultiplexer(device.client);
        delete errors[name];
        tunnels[name] = {
          url: proxy.url,
          token: proxy.token,
          transport: device.transport,
          cloud: snapshot.cloud,
          deviceId: snapshot.deviceId,
          establishedAt: new Date().toISOString(),
          diagnostics: { ...device.client.connectionDiagnostics!(), source: 'daemon' },
        };
        await persist();
        log(`隧道就绪：${name} → ${tunnels[name].url}（${device.transport}）`);
        let nextSnapshot = Date.now() + 10_000;
        while (running && !stopping.has(name) && !disconnected) {
          await delay(200);
          if (Date.now() >= nextSnapshot) {
            tunnels[name].diagnostics = { ...device.client.connectionDiagnostics!(), source: 'daemon' };
            await persist(); nextSnapshot = Date.now() + 10_000;
          }
        }
        await proxy.close();
        await device.close().catch(() => { /* 关闭失败也继续走重连逻辑 */ });
        delete tunnels[name];
        await persist();
        if (!running || stopping.has(name)) return;
        log(`隧道断开：${name}，准备重连。`);
      } catch (error) {
        delete tunnels[name];
        const failure = error instanceof CliError ? error : new CliError('CONNECTION_FAILED', error instanceof Error ? error.message : String(error), 3);
        errors[name] = { code: failure.code, message: failure.message, data: failure.data, at: new Date().toISOString() };
        await persist().catch(() => { /* 状态写入失败不阻断重连 */ });
        if (!running || stopping.has(name)) return;
        log(`Tunnel failed: ${name} [${failure.code}]: ${failure.message}`);
        if (error instanceof CliError && ['ACCESS_REVOKED', 'ACCESS_EXPIRED', 'ACCESS_DENIED', 'ACCESS_NOT_FOUND', 'INVITE_EXPIRED', 'INVITE_USED', 'INVITE_INVALID'].includes(error.code)) return;
      }
      const backoff = Math.min(1000 * 2 ** attempt, 15_000);
      attempt += 1;
      const deadline = Date.now() + backoff;
      while (running && !stopping.has(name) && Date.now() < deadline) await delay(100);
    }
  };

  // 巡检发现停止标记或设备条目已移除时，停止对应连接。
  const housekeeping = setInterval(() => {
    if (!running) return;
    void (async () => {
      try {
        const marker = `${daemonStatePath()}.stop`;
        const content = await readFile(marker, 'utf8').catch(() => undefined);
        if (content !== undefined) {
          await rm(marker, { force: true });
          const request = JSON.parse(content) as { pid?: unknown };
          if (request.pid === process.pid) shutdown('收到设备连接停止请求');
          return;
        }
        const config = await readServers();
        for (const name of supervisors.keys()) {
          const saved = config.servers.find(server => server.name === name);
          if (!saved?.cloud || saved.direct || !saved.deviceId) stopping.add(name);
        }
      } catch { /* 配置暂时不可读时保持现状 */ }
    })();
  }, 1000);

  for (const name of names) {
    const task = supervise(name).finally(() => {
      supervisors.delete(name);
      if (supervisors.size === 0) shutdown('所有常驻条目均已停止');
    });
    supervisors.set(name, task);
  }

  // 常驻直到 shutdown；上层 main() 不会走到这里之后。
  await new Promise<void>(() => { /* 由 process.exit 结束 */ });
  clearInterval(housekeeping);
}
