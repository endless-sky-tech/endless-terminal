import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { generateDeviceId, isValidDeviceId } from '../../common/identity.js';
import { getDefaultConfigDir } from '../../common/runtime.js';

/**
 * 唯一设备身份（默认 `svr-identity.json`，写入采用临时文件原子替换并限制为 0600）。
 * 服务端每次启动都确保身份存在：与 agent、tunnel 是否启用无关，重启后保持不变。
 */
export class IdentityStore {
  private deviceIdValue = '';
  private created = false;
  private readonly path: string;

  constructor(configDir = getDefaultConfigDir()) {
    this.path = join(configDir, 'svr-identity.json');
  }

  current(): string {
    return this.deviceIdValue;
  }

  /** 本次启动是否新建了 deviceId（读不到已持久化身份且没有可迁移的旧值时生成）。 */
  generated(): boolean {
    return this.created;
  }

  /**
   * 读取已持久化身份；文件缺失时回退到旧版配置的 `agent.deviceId`（迁移），
   * 都没有才生成新 ID。损坏的身份文件直接报错，不静默换 ID。
   */
  async ensure(legacyDeviceId?: string): Promise<string> {
    const saved = await this.read();
    if (saved) {
      this.deviceIdValue = saved;
      return saved;
    }
    const deviceId = isValidDeviceId(legacyDeviceId) ? legacyDeviceId : generateDeviceId();
    this.created = !isValidDeviceId(legacyDeviceId);
    await this.persist(deviceId);
    return deviceId;
  }

  private async read(): Promise<string | undefined> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(this.path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const deviceId = (value as { deviceId?: unknown } | null)?.deviceId;
    if (!isValidDeviceId(deviceId)) throw new Error('设备身份文件无效：请检查 svr-identity.json 中的 deviceId。');
    return deviceId;
  }

  private async persist(deviceId: string): Promise<void> {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify({ version: 1, deviceId }) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.path);
      this.deviceIdValue = deviceId;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
