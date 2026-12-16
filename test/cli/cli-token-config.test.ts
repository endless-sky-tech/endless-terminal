import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startCloudDeviceFixture, FIXTURE_DEVICE_ID } from '../helpers/cloud-device-fixture.js';
import { startRpcFixture } from '../helpers/rpc-fixture.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function fixture() {
  const dir = await mkdtemp(resolve('test/.tmp-cli-persist-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'cli-servers.json');
  const fixture = await startRpcFixture({ token: 'first-private-token', deviceId: FIXTURE_DEVICE_ID });
  const url = fixture.url;
  cleanup.push(() => fixture.close());
  const bridge = await startCloudDeviceFixture(dir, url);
  cleanup.push(() => bridge.close());
  await writeFile(config, JSON.stringify({ ...bridge.config, servers: [], default: undefined }));
  const cli = (args: string[], input = '', extraEnv = {}) => new Promise<{ code: number; stdout: string; stderr: string; body: any }>(resolveResult => {
    const env = { ...process.env, ENDLESS_TERMINAL_CLIENT_CONFIG: config, ...extraEnv };
    delete env.ENDLESS_TERMINAL_URL;
    delete env.ENDLESS_TERMINAL_TOKEN;
    const child = execFile(process.execPath, [resolve('dist/cli/index.js'), ...args, '--json'], { env, timeout: 15000 }, (error, stdout, stderr) => {
      resolveResult({ code: error ? Number(error.code) : 0, stdout, stderr, body: JSON.parse(stdout) });
    });
    child.stdin!.end(input);
  });
  return { cli, config, changeToken: (value: string) => { fixture.setToken(value); } };
}

describe('CLI token 持久配置', () => {
  it('跨进程无需环境变量，配置权限受限，所有管理输出脱敏，轮换失败保留原值', async () => {
    const { cli, config, changeToken } = await fixture();
    const added = await cli(['device', 'connect', '--as', 'bench', '--device', FIXTURE_DEVICE_ID, '--cloud', 'fixture', '--transport', 'relay', '--token-stdin'], 'first-private-token\n');
    expect(added.code).toBe(0);
    expect(added.body.device.hasToken).toBe(true);
    expect(added.stdout + added.stderr).not.toContain('first-private-token');
    expect(JSON.parse(await readFile(config, 'utf8')).servers[0].token).toBe('first-private-token');
    if (process.platform !== 'win32') expect((await stat(config)).mode & 0o777).toBe(0o600);
    await cli(['device', 'select', '--name', 'bench']);
    expect((await cli(['device', 'status'])).code).toBe(0);
    for (const args of [['device', 'list'], ['device', 'select', '--name', 'bench']]) {
      const result = await cli(args);
      expect(result.code).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('first-private-token');
      expect(result.body.device ?? result.body.devices[0]).toMatchObject({ name: 'bench', hasToken: true });
    }
    const failed = await cli(['device', 'set-key', '--name', 'bench', '--token-stdin'], 'wrong-private-token');
    expect(failed.body.error.code).toBe('AUTH_FAILED');
    expect(failed.stdout + failed.stderr).not.toContain('wrong-private-token');
    expect((await cli(['device', 'status'])).code).toBe(0);
    changeToken('second-private-token');
    expect((await cli(['device', 'status'])).body.error.code).toBe('AUTH_FAILED');
    const updated = await cli(['device', 'set-key', '--name', 'bench', '--token-stdin'], 'second-private-token\r\n');
    expect(updated.code).toBe(0);
    expect(updated.stdout + updated.stderr).not.toContain('second-private-token');
    expect((await cli(['device', 'status', '--device', FIXTURE_DEVICE_ID])).code).toBe(0);
    expect((await cli(['device', 'remove', '--name', 'bench'])).body).toEqual({ removed: 'bench' });
    expect(await readFile(config, 'utf8')).not.toContain('second-private-token');
  }, process.platform === 'win32' ? 40_000 : 20_000);

  it('拒绝空值及输入方式冲突，支持从环境变量读取并持久保存设备秘钥', async () => {
    const { cli, config } = await fixture();
    expect((await cli(['device', 'connect', '--as', 'bench', '--device', FIXTURE_DEVICE_ID, '--cloud', 'fixture', '--transport', 'relay', '--token-stdin'], 'first-private-token')).code).toBe(0);
    await cli(['device', 'select', '--name', 'bench']);
    for (const input of ['', '\n', 'with space', 'x'.repeat(4099)]) {
      const rejected = await cli(['device', 'set-key', '--name', 'bench', '--token-stdin'], input);
      expect(rejected.body.error.code).toBe('INVALID_TOKEN');
    }
    expect((await cli(['device', 'set-key', '--name', 'bench', '--token-prompt', '--token-stdin'])).body.error.code).toBe('INVALID_ARGUMENT');
    expect((await cli(['device', 'set-key', '--name', 'bench', '--token-prompt'])).body.error.code).toBe('TOKEN_INPUT_REQUIRED');
    expect((await cli(['device', 'set-key', '--name', 'bench', '--token-stdin'], 'first-private-token')).code).toBe(0);
    const saved = JSON.parse(await readFile(config, 'utf8')).servers[0];
    expect(saved.token).toBe('first-private-token');
    const fromEnv = await cli(['device', 'set-key', '--name', 'bench', '--token-env', 'FIXTURE_AUTH'], '', { FIXTURE_AUTH: 'first-private-token' });
    expect(fromEnv.code).toBe(0);
    expect(fromEnv.stdout).not.toContain('first-private-token');
    expect((await cli(['device', 'status'])).code).toBe(0);
  }, process.platform === 'win32' ? 40_000 : 20_000);
});
