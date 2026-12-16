import { DeviceError } from '../../common/device/protocol.js';
import type { AppConfigStore, CapabilityPermissions, SerialPortProfile } from '../config/store.js';

type LineEnding = 'none' | 'lf' | 'cr' | 'crlf';

/** config.* 方法的实现：命令库与串口默认值。 */
export class ConfigService {
  constructor(private readonly store: AppConfigStore) {}

  async commands(): Promise<{ commands: unknown[] }> {
    return { commands: await this.store.readCommands() };
  }

  async setCommands(commands: unknown[]): Promise<{ commands: unknown[] }> {
    return { commands: (await this.store.writeCommands(commands)).commands };
  }

  async permissions(): Promise<{ permissions: CapabilityPermissions }> {
    return { permissions: await this.store.readPermissions() };
  }

  async setPermissions(permissions: CapabilityPermissions): Promise<{ permissions: CapabilityPermissions }> {
    return { permissions: await this.store.writePermissions(permissions) };
  }

  async serialProfile(port: string): Promise<{ port: string; profile: SerialPortProfile | undefined }> {
    return { port, profile: await this.store.readSerialProfile(port) };
  }

  async setSerialProfile(
    port: string,
    profile: { defaultLineEnding?: LineEnding; defaultPromptPattern?: string; cleanOutput?: boolean },
  ): Promise<{ port: string; profile: SerialPortProfile }> {
    if (profile.defaultPromptPattern !== undefined) {
      try {
        new RegExp(profile.defaultPromptPattern);
      } catch {
        throw new DeviceError('INVALID_ARGUMENT', 'defaultPromptPattern 不是有效的正则表达式。');
      }
    }
    const config = await this.store.writeSerialProfile(port, profile);
    return { port, profile: config.serialProfiles[port] ?? {} };
  }
}
