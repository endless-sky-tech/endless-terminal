import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { filePolicySchema, type FilePolicy } from '../../common/device/files.js';
import iconv from 'iconv-lite';
import { targetSchema, type TargetProfile } from '../../common/targets.js';
import { DeviceError } from '../../common/device/protocol.js';
import { isValidDeviceId } from '../../common/identity.js';
import { getDefaultConfigDir } from '../../common/runtime.js';
import { DEFAULT_MEDIA_CONFIG, mediaConfigSchema, validateMediaConfig, type MediaConfig } from '../../common/device/media.js';

export interface AppConfig {
  files: FilePolicy;
  targets: TargetProfile[];
  commands: unknown[];
  hid: HidConfig;
  calibration: CalibrationConfig;
  serialProfiles: SerialProfilesConfig;
  agent: AgentConfig;
  permissions: CapabilityPermissions;
  media: MediaConfig;
}

export interface CapabilityPermissions {
  serial: boolean;
  hid: boolean;
  video: boolean;
  audio: boolean;
  ssh: boolean;
  host: boolean;
  network: boolean;
  matter: boolean;
  power: boolean;
}

export const DEFAULT_PERMISSIONS: CapabilityPermissions = {
  serial: true,
  hid: true,
  video: true,
  audio: true,
  ssh: true,
  host: true,
  network: true,
  matter: true,
  power: true,
};

/** device-agent 模块：把本机服务以唯一 ID 注册到 endlesst-cloud。 */
export interface AgentConfig {
  enabled: boolean;
  mode: 'official' | 'custom';
  cloudUrl: string;
  registrationToken: string;
  registrationState: 'unpaired' | 'guest' | 'paired';
  guestEnabled: boolean;
  name: string;
}

export interface HidDeviceConfig {
  port: string;
  baudRate: number;
  driver: 'ch9329';
  absoluteWidth?: number;
  absoluteHeight?: number;
}

export interface HidConfig {
  keyboard: HidDeviceConfig;
  mouse: HidDeviceConfig;
}

export interface CalibrationConfig {
  hidMouse?: HidMouseCalibrationProfile;
}

export interface HidMouseCalibrationProfile {
  status: 'calibrated' | 'failed';
  updatedAt: string;
  videoDeviceId?: string;
  screenWidth: number;
  screenHeight: number;
  absoluteWidth?: number;
  absoluteHeight?: number;
  meanErrorPx?: number;
  maxErrorPx?: number;
  message?: string;
}

export type SerialProfileLineEnding = 'none' | 'lf' | 'cr' | 'crlf';

export interface SerialPortProfile {
  defaultLineEnding?: SerialProfileLineEnding;
  defaultPromptPattern?: string;
  cleanOutput?: boolean;
}

export type SerialProfilesConfig = Record<string, SerialPortProfile>;

/** cloud 注册需要在本机显式配置地址与凭据。 */
export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  enabled: false,
  mode: 'official',
  cloudUrl: '',
  registrationToken: '',
  registrationState: 'unpaired',
  guestEnabled: false,
  name: '',
};

/**
 * 新安装默认注册官方云，首次启动前可以通过环境变量关闭自动注册。
 * 只对“从未写过配置”的首次启动生效：`normalizeAgentConfig` 只认显式 `enabled: true`，
 * 已有配置里用户此前的关闭选择不会被回溯成开启。
 */
export const FIRST_RUN_AGENT_CONFIG: AgentConfig = { ...DEFAULT_AGENT_CONFIG, enabled: true };

const DEFAULT_CONFIG: AppConfig = {
  files: { hostRoots: [tmpdir()], sshRoots: ['/tmp'] },
  media: DEFAULT_MEDIA_CONFIG,
  targets: [],
  commands: [],
  hid: {
    keyboard: { port: '', baudRate: 9600, driver: 'ch9329' },
    mouse: { port: '', baudRate: 9600, driver: 'ch9329' },
  },
  calibration: {},
  serialProfiles: {},
  agent: { ...DEFAULT_AGENT_CONFIG },
  permissions: { ...DEFAULT_PERMISSIONS },
};

// 持续采集会频繁读取配置，只复用校验规则，每次仍校验磁盘中的最新档案。
const targetsSchema = targetSchema.array().max(100);

export class AppConfigStore {
  private updates: Promise<void> = Promise.resolve();

  constructor(private readonly configPath: string = getDefaultConfigPath()) {}

  get directory(): string { return dirname(this.configPath); }

  async read(): Promise<AppConfig> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(await readFile(this.configPath, 'utf-8')));
    } catch (err) {
      if (isNotFound(err)) return { ...DEFAULT_CONFIG, agent: { ...(process.env.ENDLESS_TERMINAL_AUTO_REGISTER === '0' ? DEFAULT_AGENT_CONFIG : FIRST_RUN_AGENT_CONFIG) } };
      throw err;
    }

    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG };
    const candidate = parsed as Partial<AppConfig>;
    return {
      files: candidate.files === undefined ? DEFAULT_CONFIG.files : filePolicySchema.parse(candidate.files),
      targets: candidate.targets === undefined ? [] : targetsSchema.parse(candidate.targets),
      commands: normalizeCommandConfig(candidate.commands),
      hid: normalizeHidConfig(candidate.hid),
      calibration: normalizeCalibrationConfig(candidate.calibration),
      serialProfiles: normalizeSerialProfilesConfig(candidate.serialProfiles),
      agent: normalizeAgentConfig(candidate.agent),
      permissions: normalizePermissions(candidate.permissions),
      media: candidate.media === undefined ? DEFAULT_MEDIA_CONFIG : mediaConfigSchema.parse(candidate.media),
    };
  }

  async readCommands(): Promise<unknown[]> {
    const config = await this.read();
    return config.commands;
  }

  async writeFilePolicy(files: FilePolicy): Promise<FilePolicy> {
    return (await this.update(config => ({ ...config, files: filePolicySchema.parse(files) }))).files;
  }

  async writeMedia(config: MediaConfig): Promise<void> {
    validateMediaConfig(config);
    await this.update(current => ({ ...current, media: config }));
  }
  async saveTarget(target: TargetProfile): Promise<TargetProfile> {
    const checked = targetSchema.parse(target);
    await this.update(config => {
      const targets = config.targets.filter(value => value.id !== checked.id);
      if (targets.length >= 100) throw new DeviceError('INVALID_ARGUMENT', 'Target profile limit reached (100)');
      if (targets.some(value => value.name === checked.name)) throw new DeviceError('INVALID_ARGUMENT', 'Target profile name already exists');
      return { ...config, targets: [...targets, checked] };
    });
    return checked;
  }
  async deleteTarget(id: string): Promise<boolean> {
    let removed = false;
    await this.update(config => { const targets = config.targets.filter(value => value.id !== id); removed = targets.length !== config.targets.length; return { ...config, targets }; });
    return removed;
  }

  async writeCommands(commands: unknown[]): Promise<AppConfig> {
    return this.update(config => ({ ...config, commands: normalizeCommandConfig(commands) }));
  }

  async readHidConfig(): Promise<HidConfig> {
    const config = await this.read();
    return config.hid;
  }

  async writeHidConfig(hid: unknown): Promise<AppConfig> {
    return this.update(config => ({ ...config, hid: normalizeHidConfig(hid) }));
  }

  async readSerialProfilesConfig(): Promise<SerialProfilesConfig> {
    const config = await this.read();
    return config.serialProfiles;
  }

  async readAgentConfig(): Promise<AgentConfig> {
    const config = await this.read();
    return config.agent;
  }

  async writeAgentConfig(agent: unknown): Promise<AppConfig> {
    return this.update(config => ({ ...config, agent: normalizeAgentConfig(agent) }));
  }

  async readPermissions(): Promise<CapabilityPermissions> {
    return (await this.read()).permissions;
  }

  async writePermissions(permissions: Partial<CapabilityPermissions>): Promise<CapabilityPermissions> {
    return (await this.update(config => ({ ...config, permissions: normalizePermissions({ ...config.permissions, ...permissions }) }))).permissions;
  }

  /**
   * 迁移辅助：旧版把唯一设备 ID 放在 `agent.deviceId`，现由 svr-identity.json 持有。
   * 返回 undefined 表示没有可迁移的旧值。
   */
  async readLegacyDeviceId(): Promise<string | undefined> {
    try {
      const raw = JSON.parse(stripBom(await readFile(this.configPath, 'utf-8'))) as { agent?: { deviceId?: unknown } } | null;
      const deviceId = raw?.agent?.deviceId;
      return isValidDeviceId(deviceId) ? deviceId : undefined;
    } catch {
      // 配置损坏或不可读时按“没有旧值”处理，身份由 svr-identity.json 决定。
      return undefined;
    }
  }

  /** 迁移完成后归一化重写配置，移除已由身份文件接管的 `agent.deviceId`。 */
  async dropLegacyDeviceId(): Promise<void> {
    await this.update(config => config);
  }

  async readSerialProfile(port: string): Promise<SerialPortProfile> {
    const profiles = await this.readSerialProfilesConfig();
    return profiles[port] ?? {};
  }

  async writeSerialProfilesConfig(serialProfiles: unknown): Promise<AppConfig> {
    return this.update(config => ({ ...config, serialProfiles: normalizeSerialProfilesConfig(serialProfiles) }));
  }

  async writeSerialProfile(port: string, profile: unknown): Promise<AppConfig> {
    const serialProfile = normalizeSerialPortProfile(profile);
    return this.update(config => ({
      ...config,
      serialProfiles: {
        ...config.serialProfiles,
        [port]: serialProfile,
      },
    }));
  }

  async readCalibrationConfig(): Promise<CalibrationConfig> {
    const config = await this.read();
    return config.calibration;
  }

  async writeHidMouseCalibration(profile: HidMouseCalibrationProfile): Promise<AppConfig> {
    const hidMouse = normalizeHidMouseCalibrationProfile(profile);
    if (!hidMouse) {
      throw new Error('invalid HID mouse calibration profile');
    }
    return this.update(config => ({
      ...config,
      calibration: {
        ...config.calibration,
        hidMouse,
      },
    }));
  }

  private update(change: (config: AppConfig) => AppConfig): Promise<AppConfig> {
    const task = this.updates.then(async () => {
      const config = await this.read();
      const next = change(config);
      await this.write(next);
      return next;
    });
    this.updates = task.then(() => {}, () => {});
    return task;
  }

  private async write(config: AppConfig): Promise<void> {
    const temporary = `${this.configPath}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.configPath), { recursive: true, mode: 0o700 });
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, this.configPath);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

export function getDefaultConfigPath(): string {
  return join(getDefaultConfigDir(), 'svr-config.json');
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

function isNotFound(err: unknown): boolean {
  return !!err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT';
}

function normalizeAgentConfig(value: unknown): AgentConfig {
  if (!value || typeof value !== 'object') return { ...DEFAULT_AGENT_CONFIG };
  const input = value as Partial<Record<keyof AgentConfig, unknown>>;
  return {
    enabled: input.enabled === true,
    mode: input.mode === 'official' || input.mode === 'custom'
      ? input.mode
      : (input.cloudUrl ? 'custom' : 'official'),
    cloudUrl: typeof input.cloudUrl === 'string' ? input.cloudUrl.trim() : '',
    registrationToken: typeof input.registrationToken === 'string' ? input.registrationToken.trim() : '',
    registrationState: input.registrationState === 'paired' || input.registrationState === 'guest' ? input.registrationState : 'unpaired',
    guestEnabled: input.guestEnabled === true,
    name: typeof input.name === 'string' ? input.name.trim().slice(0, 128) : '',
  };
}

function normalizePermissions(value: unknown): CapabilityPermissions {
  const input = value && typeof value === 'object' ? value as Partial<CapabilityPermissions> : {};
  return Object.fromEntries(Object.entries(DEFAULT_PERMISSIONS)
    .map(([key, enabled]) => [key, typeof input[key as keyof CapabilityPermissions] === 'boolean'
      ? input[key as keyof CapabilityPermissions] : enabled])) as unknown as CapabilityPermissions;
}

function normalizeHidConfig(value: unknown): HidConfig {
  const input = value && typeof value === 'object'
    ? value as Partial<Record<keyof HidConfig, unknown>>
    : {};

  return {
    keyboard: normalizeHidDeviceConfig(input.keyboard, DEFAULT_CONFIG.hid.keyboard),
    mouse: normalizeHidDeviceConfig(input.mouse, DEFAULT_CONFIG.hid.mouse),
  };
}

function normalizeCommandConfig(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeCommandEntry);
}

function normalizeCommandEntry(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const input = value as Record<string, unknown>;
  if (typeof input.name !== 'string') return value;
  const name = repairGb18030Utf8Mojibake(input.name);
  return name === input.name ? value : { ...input, name };
}

function repairGb18030Utf8Mojibake(value: string): string {
  if (!looksLikeGb18030Utf8Mojibake(value)) return value;
  try {
    const repaired = iconv.decode(iconv.encode(value, 'gb18030'), 'utf8');
    if (!repaired || repaired === value || repaired.includes('\uFFFD')) return value;
    return repaired;
  } catch {
    return value;
  }
}

function looksLikeGb18030Utf8Mojibake(value: string): boolean {
  return /(鍐呯|鏄惧井|閸愬懐顎|閺勬儳浜)/u.test(value) || /[\uE000-\uF8FF]/u.test(value);
}

function normalizeSerialProfilesConfig(value: unknown): SerialProfilesConfig {
  if (!value || typeof value !== 'object') return {};
  const profiles: SerialProfilesConfig = {};
  for (const [port, profile] of Object.entries(value as Record<string, unknown>)) {
    const normalizedPort = port.trim();
    if (!normalizedPort) continue;
    profiles[normalizedPort] = normalizeSerialPortProfile(profile);
  }
  return profiles;
}

function normalizeSerialPortProfile(value: unknown): SerialPortProfile {
  if (!value || typeof value !== 'object') return {};
  const input = value as Partial<SerialPortProfile>;
  return {
    ...(isSerialProfileLineEnding(input.defaultLineEnding) ? { defaultLineEnding: input.defaultLineEnding } : {}),
    ...(typeof input.defaultPromptPattern === 'string' && input.defaultPromptPattern.trim()
      ? { defaultPromptPattern: input.defaultPromptPattern }
      : {}),
    ...(typeof input.cleanOutput === 'boolean' ? { cleanOutput: input.cleanOutput } : {}),
  };
}

function isSerialProfileLineEnding(value: unknown): value is SerialProfileLineEnding {
  return value === 'none' || value === 'lf' || value === 'cr' || value === 'crlf';
}

function normalizeCalibrationConfig(value: unknown): CalibrationConfig {
  if (!value || typeof value !== 'object') return {};
  const input = value as Partial<CalibrationConfig>;
  const hidMouse = normalizeHidMouseCalibrationProfile(input.hidMouse);
  return hidMouse ? { hidMouse } : {};
}

function normalizeHidMouseCalibrationProfile(value: unknown): HidMouseCalibrationProfile | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const input = value as Partial<HidMouseCalibrationProfile>;
  if (input.status !== 'calibrated' && input.status !== 'failed') return undefined;
  const screenWidth = normalizeAbsoluteDimension(input.screenWidth);
  const screenHeight = normalizeAbsoluteDimension(input.screenHeight);
  if (screenWidth === undefined || screenHeight === undefined) return undefined;
  const absoluteWidth = normalizeAbsoluteDimension(input.absoluteWidth);
  const absoluteHeight = normalizeAbsoluteDimension(input.absoluteHeight);
  const meanErrorPx = normalizeNonNegativeNumber(input.meanErrorPx);
  const maxErrorPx = normalizeNonNegativeNumber(input.maxErrorPx);

  return {
    status: input.status,
    updatedAt: typeof input.updatedAt === 'string' ? input.updatedAt : new Date().toISOString(),
    videoDeviceId: typeof input.videoDeviceId === 'string' ? input.videoDeviceId : undefined,
    screenWidth,
    screenHeight,
    ...(absoluteWidth === undefined ? {} : { absoluteWidth }),
    ...(absoluteHeight === undefined ? {} : { absoluteHeight }),
    ...(meanErrorPx === undefined ? {} : { meanErrorPx }),
    ...(maxErrorPx === undefined ? {} : { maxErrorPx }),
    message: typeof input.message === 'string' ? input.message : undefined,
  };
}

function normalizeHidDeviceConfig(value: unknown, fallback: HidDeviceConfig): HidDeviceConfig {
  if (!value || typeof value !== 'object') return { ...fallback };
  const input = value as Partial<HidDeviceConfig>;
  const port = typeof input.port === 'string' ? input.port.trim() : fallback.port;
  const baudRate = Number(input.baudRate);

  return {
    port,
    baudRate: Number.isFinite(baudRate) && baudRate > 0 ? Math.floor(baudRate) : fallback.baudRate,
    driver: input.driver === 'ch9329' ? input.driver : fallback.driver,
    ...normalizeHidAbsoluteDimensions(input),
  };
}

function normalizeHidAbsoluteDimensions(input: Partial<HidDeviceConfig>): Pick<HidDeviceConfig, 'absoluteWidth' | 'absoluteHeight'> {
  const absoluteWidth = normalizeAbsoluteDimension(input.absoluteWidth);
  const absoluteHeight = normalizeAbsoluteDimension(input.absoluteHeight);
  return {
    ...(absoluteWidth === undefined ? {} : { absoluteWidth }),
    ...(absoluteHeight === undefined ? {} : { absoluteHeight }),
  };
}

function normalizeAbsoluteDimension(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue <= 0 || numberValue > 4096) return undefined;
  return Math.floor(numberValue);
}

function normalizeNonNegativeNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue < 0) return undefined;
  return numberValue;
}
