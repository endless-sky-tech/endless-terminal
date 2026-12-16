import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DeviceError } from '../../common/device/protocol.js';

const preferencesSchema = z.object({ keepRunning: z.boolean(), openAtLogin: z.boolean(), language: z.enum(['zh', 'en']).optional() }).strict();
export type DesktopPreferencesValue = z.infer<typeof preferencesSchema>;
export interface DesktopSettings {
  get(): DesktopPreferencesValue & { canStartAtLogin: boolean };
  set(value: DesktopPreferencesValue): Promise<ReturnType<DesktopSettings['get']>>;
}
interface Integration {
  canStartAtLogin: boolean;
  openAtLogin(): boolean;
  setOpenAtLogin(enabled: boolean): void;
  keepRunning(enabled: boolean): void;
  language?(value: 'zh' | 'en' | undefined): void;
}

/** 桌面生命周期设置独立保存；系统启动项变更失败时恢复此前设置。 */
export class DesktopPreferences implements DesktopSettings {
  private value: DesktopPreferencesValue = { keepRunning: false, openAtLogin: false };
  constructor(private readonly path: string, private readonly integration: Integration) {}
  async load(): Promise<void> {
    try { this.value = preferencesSchema.parse(JSON.parse(await readFile(this.path, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.integration.language?.(this.value.language);
    this.integration.keepRunning(this.value.keepRunning);
  }
  get(): ReturnType<DesktopSettings['get']> {
    return { keepRunning: this.value.keepRunning, openAtLogin: this.integration.canStartAtLogin && this.integration.openAtLogin(), canStartAtLogin: this.integration.canStartAtLogin,
      ...(this.value.language ? { language: this.value.language } : {}) };
  }
  async set(input: DesktopPreferencesValue): Promise<ReturnType<DesktopSettings['get']>> {
    const next = preferencesSchema.parse({ ...input, language: input.language ?? this.value.language }), before = this.get();
    if (next.openAtLogin && !this.integration.canStartAtLogin) throw new DeviceError('UNAVAILABLE', '当前运行方式不支持开机启动。');
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(temporary, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx' });
      this.integration.keepRunning(next.keepRunning);
      if (this.integration.canStartAtLogin) this.integration.setOpenAtLogin(next.openAtLogin);
      await rename(temporary, this.path);
      this.value = next;
      this.integration.language?.(next.language);
      return this.get();
    } catch (error) {
      this.integration.keepRunning(before.keepRunning);
      if (this.integration.canStartAtLogin) this.integration.setOpenAtLogin(before.openAtLogin);
      throw error;
    } finally { await rm(temporary, { force: true }); }
  }
}
