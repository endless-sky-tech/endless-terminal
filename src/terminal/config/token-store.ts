import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { generateAuthToken, isValidAuthToken } from '../../common/identity.js';
import { getDefaultConfigDir } from '../../common/runtime.js';

/** token：远程连接必须携带 `Authorization: Bearer <秘钥>`；none：显式的局域网免密模式。 */
export type AuthMode = 'token' | 'none';

export interface AuthInitOptions {
  /** 显式指定秘钥（--token 或 ENDLESS_TERMINAL_TOKEN）：启用并持久化该秘钥。 */
  token?: string;
  /** 显式免密（--no-auth）：持久化为免密模式，不再自动生成秘钥。 */
  noAuth?: boolean;
}

interface AuthFile {
  mode: AuthMode;
  token?: string;
}

/** 旧版文件只保存秘钥，等价于 token 模式；新版显式记录模式，避免“未配置”和“免密”混淆。 */
function parseAuthFile(value: unknown): AuthFile {
  const input = value as { version?: unknown; mode?: unknown; token?: unknown } | null;
  if (input && typeof input === 'object') {
    if (input.version === 1 && isValidAuthToken(input.token)) return { mode: 'token', token: input.token };
    if (input.version === 2 && input.mode === 'none') return { mode: 'none' };
    if (input.version === 2 && input.mode === 'token' && isValidAuthToken(input.token)) return { mode: 'token', token: input.token };
  }
  throw new Error('服务端鉴权配置无效：请删除 svr-auth.json 后重新生成秘钥。');
}

/**
 * 持久化鉴权状态（默认 `svr-auth.json`，写入采用临时文件原子替换并限制为 0600）。
 * 未配置时首次启动生成 64 位 hex 秘钥并持久化，重启保持不变；`--no-auth` 写入明确免密状态。
 * 秘钥只在首次生成、显式轮换或本机管理界面生成时返回，不写入日志。
 */
export class TokenStore {
  private authMode: AuthMode = 'none';
  private token?: string;
  private rotating = false;
  /** 是否已存在持久化状态（token 或免密）；已配置时不覆盖用户选择。 */
  private configured = false;
  private readonly path: string;
  /** 本次启动新生成的秘钥；只在首次生成时非空，供终端入口打印一次。 */
  generatedToken?: string;

  constructor(configDir = getDefaultConfigDir()) {
    this.path = join(configDir, 'svr-auth.json');
  }

  readonly current = (): string | undefined => (this.authMode === 'token' ? this.token : undefined);

  readonly authRequired = (): boolean => this.authMode === 'token' && Boolean(this.token);

  readonly mode = (): AuthMode => this.authMode;

  async load(): Promise<void> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(this.path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const file = parseAuthFile(value);
    this.authMode = file.mode;
    this.token = file.token;
    this.configured = true;
  }

  /** 启动时确定鉴权状态：命令行显式选项优先，其次已持久化状态，最后首次生成秘钥。 */
  async initialize(options: AuthInitOptions = {}): Promise<void> {
    if (options.token !== undefined && options.noAuth) throw new Error('--token 与 --no-auth 不能同时使用。');
    if (options.token !== undefined && !isValidAuthToken(options.token)) {
      throw new Error('--token 无效：秘钥不能为空、不能包含空白或控制字符，且最多 4096 字符。');
    }
    await this.load();
    if (options.noAuth) {
      await this.persist({ mode: 'none' });
      return;
    }
    if (options.token !== undefined) {
      await this.persist({ mode: 'token', token: options.token });
      return;
    }
    // 已持久化的 token 或免密状态都保持原样，只有从未配置过才生成新秘钥。
    if (this.configured) return;
    const token = generateAuthToken();
    await this.persist({ mode: 'token', token });
    this.generatedToken = token;
  }

  async rotate(): Promise<string> {
    if (this.rotating) throw new Error('正在生成 token，请稍后再试。');
    this.rotating = true;
    try {
      const token = generateAuthToken();
      // persist 先落盘再更新内存：持久化失败时保留原状态，不静默降级为无鉴权。
      await this.persist({ mode: 'token', token });
      return token;
    } finally {
      this.rotating = false;
    }
  }

  private async persist(file: AuthFile): Promise<void> {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify({ version: 2, ...file }) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.path);
      this.authMode = file.mode;
      this.token = file.token;
      this.configured = true;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
