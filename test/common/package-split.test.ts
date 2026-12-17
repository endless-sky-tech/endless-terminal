import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';

interface PackageJson {
  name: string;
  version: string;
  bin?: Record<string, string>;
  main?: string;
  files?: string[];
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  build?: { directories?: { app?: string }; asarUnpack?: string[] };
}

const read = (path: string): PackageJson => JSON.parse(readFileSync(path, 'utf-8')) as PackageJson;

describe('CLI / SVR 包拆分', () => {
  const cli = read('package.json');
  const svr = read('packages/terminal/package.json');
  const cloud = read('packages/cloud/package.json');

  it('CLI 包仅保留协议、P2P 与命令输出解码所需运行期依赖', () => {
    expect(Object.keys(cli.dependencies ?? {}).sort()).toEqual(['iconv-lite', 'node-datachannel', 'ws', 'zod']);
  });

  it('CLI 包只暴露 endlesst-cli 入口，prepare 只构建 CLI', () => {
    expect(cli.bin).toEqual({ 'endlesst-cli': 'dist/cli/index.js' });
    expect(cli.scripts?.prepare).toBe('npm run build:cli');
    expect(cli.scripts?.['build:svr']).toContain('-w endlesst-terminal');
  });

  it('服务端包保留 endlesst-terminal 名称与 svr 入口', () => {
    expect(svr.name).toBe('endlesst-terminal');
    expect(svr.bin).toEqual({ 'endlesst-terminal': 'dist/terminal/index.js' });
    expect(svr.main).toBe('dist/terminal/electron/main.js');
    expect(Object.keys(svr.dependencies ?? {})).toEqual(
      expect.arrayContaining(['fastify', 'serialport', 'ffmpeg-static']),
    );
    // electron-builder 两包结构要求 app 侧 package.json 不含 build 字段。
    expect(svr.build).toBeUndefined();
  });

  it('Cua Driver 由 Terminal 引入，桌面打包解出 SDK 和原生运行库', () => {
    expect(svr.dependencies?.['@trycua/cua-driver']).toMatch(/^\d+\.\d+\.\d+$/);
    expect(cli.build?.asarUnpack).toEqual(expect.arrayContaining(['node_modules/@trycua/**/*', 'node_modules/@ubjs/**/*']));
  });

  it('cloud 包保持轻量（无原生模块），入口与 svr/cli 版本锁步', () => {
    expect(cloud.name).toBe('endlesst-cloud');
    expect(cloud.bin).toEqual({ 'endlesst-cloud': 'dist/cloud/index.js' });
    expect(Object.keys(cloud.dependencies ?? {}).sort()).toEqual(['@fastify/static', 'fastify', 'jose', 'ws', 'zod']);
    expect(cloud.build).toBeUndefined();
    expect(cloud.version).toBe(cli.version);
    expect(cloud.version).toBe(svr.version);
    expect(cli.scripts?.['build:cloud']).toContain('packages/cloud/tsconfig.json');
  });

  it('两个包版本锁步', () => {
    expect(cli.version).toBe(svr.version);
  });

  it('CLI 包 files 覆盖 cli / common / skills', () => {
    expect(cli.files).toEqual(
      expect.arrayContaining(['dist/cli/**/*', 'dist/common/**/*', 'skills/**/*', 'README.md']),
    );
    expect(existsSync('skills/endlesst-cli/SKILL.md')).toBe(true);
  });
});
