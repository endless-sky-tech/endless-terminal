import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isValidDeviceId } from './identity.js';

// 独立 CLI 沿用既有发行目录。源码和开发服务使用单独目录，避免读取已安装客户端的授权。
export const configDirectoryName = process.getBuiltinModule('node:sea')?.isSea()
  ? 'endlesst-terminal' : 'endlesst-terminal-source';

export function getDefaultConfigDir(): string {
  if (process.env.ENDLESS_TERMINAL_CONFIG_DIR) {
    return process.env.ENDLESS_TERMINAL_CONFIG_DIR;
  }

  if (process.platform === 'win32' && process.env.APPDATA) {
    return join(process.env.APPDATA, configDirectoryName);
  }

  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', configDirectoryName);
  }

  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), configDirectoryName);
}

export const RUNTIME_ENDPOINT_FILE = 'svr-runtime.json';

/** 运行时端点文件内容：只含连接信息与身份，不含任何秘钥。 */
export interface RuntimeEndpoint {
  version: 1;
  port: number;
  host: string;
  pid: number;
  deviceId: string;
  startedAt: string;
}

export function runtimeEndpointPath(configDir = getDefaultConfigDir()): string {
  return join(configDir, RUNTIME_ENDPOINT_FILE);
}

/** 通配绑定地址在端点文件中改写为回环：0.0.0.0/:: 本身不可作为连接目标。 */
export function connectableHost(host: string): string {
  return host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host;
}

export async function writeRuntimeEndpoint(endpoint: RuntimeEndpoint, configDir = getDefaultConfigDir()): Promise<void> {
  const path = runtimeEndpointPath(configDir);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(endpoint, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** 读取并校验运行时端点文件；不存在或格式不符时返回 undefined。 */
export async function readRuntimeEndpoint(configDir = getDefaultConfigDir()): Promise<RuntimeEndpoint | undefined> {
  try {
    const raw = JSON.parse(await readFile(runtimeEndpointPath(configDir), 'utf-8')) as Partial<RuntimeEndpoint>;
    if (raw.version !== 1) return undefined;
    if (!Number.isInteger(raw.port) || (raw.port ?? 0) < 1 || (raw.port ?? 0) > 65535) return undefined;
    if (typeof raw.host !== 'string' || !raw.host) return undefined;
    if (!Number.isInteger(raw.pid)) return undefined;
    if (!isValidDeviceId(raw.deviceId)) return undefined;
    if (typeof raw.startedAt !== 'string') return undefined;
    return raw as RuntimeEndpoint;
  } catch {
    return undefined;
  }
}

/** 仅在端点文件属于指定 pid 时删除，避免清理掉其他实例的端点。 */
export async function removeRuntimeEndpoint(pid: number, configDir = getDefaultConfigDir()): Promise<void> {
  try {
    const current = await readRuntimeEndpoint(configDir);
    if (current && current.pid !== pid) return;
    await rm(runtimeEndpointPath(configDir), { force: true });
  } catch {
    // 端点文件清理失败不影响关闭流程。
  }
}
