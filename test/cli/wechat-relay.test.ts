import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startServer } from '../../src/terminal/server.js';
import { startCloudDeviceFixture } from '../helpers/cloud-device-fixture.js';

const entry = resolve('src/cli/index.ts');
const token = 'fixture-wechat-bearer-token';
const summary = '明天 10 点验收。请确认日期。\n"; $(fixture)';
const notification = { eventType: 'notification.added', deliveryId: 'delivery-1', id: '17',
  app: 'WeChat', title: '项目群', body: summary, createdAt: '2026-11-22T10:00:00.1234567+08:00' };

let directory: string;
let child: ChildProcess | undefined;
let childClosed: Promise<void> | undefined;
const closeTransport: Array<() => Promise<void>> = [];

beforeEach(async () => { directory = await mkdtemp(resolve('test/.tmp-wechat-relay-')); });
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
  }
  // 等待管道关闭，再回收 Windows 子进程使用的工作目录。
  await childClosed;
  child = undefined;
  childClosed = undefined;
  while (closeTransport.length) await closeTransport.pop()!();
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

async function startWindowsTerminal() {
  const terminal = await startServer({ configDir: join(directory, 'terminal'), capturesDir: join(directory, 'captures'),
    agent: { enabled: false }, noAuth: true, wechatInbox: { token, port: 0 } });
  closeTransport.push(() => terminal.close());
  if (!terminal.wechatInboxPort) throw new Error('Windows Terminal fixture did not start the WeChat inbox');
  return { ...terminal, wechatInboxPort: terminal.wechatInboxPort };
}

async function start(terminal: Awaited<ReturnType<typeof startWindowsTerminal>>, ...args: string[]) {
  let cloud = await startCloudDeviceFixture(join(directory, 'tunnel'), terminal.address, terminal.deviceId);
  closeTransport.push(() => cloud.close());
  const config = join(directory, 'cli-servers.json');
  await writeFile(config, JSON.stringify(cloud.config));
  const processArgs = ['--import', 'tsx', entry, 'wechat', 'relay', '--device', terminal.deviceId,
    '--terminal-port', String(terminal.wechatInboxPort), '--transport', 'relay', '--json', ...args];
  const subprocess = spawn(process.execPath, processArgs, {
    cwd: directory, env: { ...process.env, ENDLESST_WECHAT_RELAY_TOKEN: token,
      ENDLESS_TERMINAL_CLIENT_CONFIG: config, ENDLESS_TERMINAL_CONFIG_DIR: join(directory, 'cli') }, windowsHide: true,
  });
  child = subprocess;
  childClosed = new Promise(resolveClosed => subprocess.once('close', () => resolveClosed()));
  let stderr = '';
  subprocess.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: subprocess.stdout });
  const delivered: string[] = [];
  const states: string[] = [];
  let localEndpoint: string | undefined;
  let ready!: (line: string) => void;
  const watching = new Promise<string>(resolve => { ready = resolve; });
  lines.on('line', line => {
    const result = JSON.parse(line);
    states.push(result.state);
    if (result.state === 'delivered') delivered.push(result.deliveryId);
    if (result.state === 'local_webhook_listening') localEndpoint = result.endpoint;
    if (result.state === 'watching') ready(line);
  });
  const line = await Promise.race([
    watching,
    once(subprocess, 'exit').then(() => { throw new Error(`Relay exited during startup: ${stderr}`); }),
  ]);
  const result = JSON.parse(line);
  expect(line).not.toContain(token);
  expect(result).toMatchObject({ state: 'watching', deviceId: terminal.deviceId, terminalPort: terminal.wechatInboxPort });
  return { target: result.target, delivered, states, localEndpoint, async replaceTunnel() {
    const previous = cloud;
    cloud = await startCloudDeviceFixture(join(directory, 'replacement-tunnel'), terminal.address, terminal.deviceId);
    try { await writeFile(config, JSON.stringify(cloud.config)); } finally { await previous.close(); }
  } };
}

function post(url: string, body: unknown, authorization = `Bearer ${token}`) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: authorization },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
}

it('Windows Terminal 缓存离线来信，Ubuntu CLI 重连并重试本地 Orca 投递', { timeout: 20_000 }, async () => {
  await stubOrca(true);
  const terminal = await startWindowsTerminal();
  const url = `http://127.0.0.1:${terminal.wechatInboxPort}/wechat`;
  expect((await post(url, notification, 'Bearer wrong')).status).toBe(401);
  expect((await post(url, { ...notification, createdAt: 'yesterday' })).status).toBe(400);
  expect((await post(url, { ...notification, body: 'x'.repeat(17_000) })).status).toBe(413);
  expect(await (await post(url, { ...notification, app: 'Other app' })).json()).toEqual({ state: 'ignored_source' });
  expect(await (await post(url, { eventType: 'relay.test' })).json()).toEqual({ state: 'test_received' });

  const concurrent = await Promise.all([post(url, notification), post(url, notification)]);
  expect((await Promise.all(concurrent.map(response => response.json()))).map(item => item.state).sort()).toEqual(['duplicate', 'queued']);
  expect((await post(url, { ...notification, body: 'changed' })).status).toBe(409);
  const { target, delivered, states, replaceTunnel } = await start(terminal, '--orca-bot', '微信收件箱', '--orca-command', process.execPath);
  expect(target).toBe('orca_bot');
  await vi.waitFor(() => expect(delivered).toEqual(['delivery-1']), { timeout: 8000 });
  const expected = { event: 'wechat.notification', deliveryId: 'delivery-1', notificationId: '17',
    app: notification.app, conversation: notification.title, summary, createdAt: notification.createdAt };
  expect((await orcaReceipts()).map(receipt => JSON.parse(receipt.input.split('\n')[1]))).toEqual([expected, expected]);
  expect(await (await post(url, notification)).json()).toEqual({ state: 'duplicate' });
  await replaceTunnel();
  const updated = { ...notification, eventType: 'notification.changed', deliveryId: 'updated', body: '同一会话又有新消息' };
  expect(await (await post(url, updated)).json()).toEqual({ state: 'queued' });
  await vi.waitFor(() => expect(delivered).toEqual(['delivery-1', 'updated']), { timeout: 8000 });
  expect(states).toContain('reconnected');

  const signal = { eventType: 'notification.added', deliveryId: 'signal', id: '18',
    app: notification.app, createdAt: notification.createdAt };
  expect(await (await post(url, signal)).json()).toEqual({ state: 'queued' });
  await vi.waitFor(() => expect(delivered).toEqual(['delivery-1', 'updated', 'signal']), { timeout: 8000 });
  const received = (await orcaReceipts()).map(receipt => JSON.parse(receipt.input.split('\n')[1]));
  expect(received[2]).toMatchObject({ notificationId: notification.id, summary: updated.body });
  expect(received[3]).toEqual({ event: 'wechat.notification', deliveryId: 'signal', notificationId: '18',
    app: notification.app, createdAt: notification.createdAt });
  expect(received.map(event => event.deliveryId)).toEqual(['delivery-1', 'delivery-1', 'updated', 'signal']);
});

async function stubOrca(failFirst = false) {
  await writeFile(join(directory, 'package.json'), '{"type":"commonjs"}');
  await writeFile(join(directory, 'orchestration'), `
const { appendFileSync, existsSync } = require('node:fs');
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  const input = Buffer.concat(chunks).toString('utf8');
  const shouldFail = ${failFirst} && !existsSync('orca-receipt.ndjson');
  appendFileSync('orca-receipt.ndjson', JSON.stringify({ args: process.argv.slice(2), input, gotToken: Boolean(process.env.ENDLESST_WECHAT_RELAY_TOKEN) }) + '\\n');
  if (shouldFail) { process.exitCode = 1; return; }
  console.log('{"ok":true}');
});
`);
}

async function orcaReceipts(): Promise<Array<{ args: string[]; input: string; gotToken: boolean }>> {
  const output = await readFile(join(directory, 'orca-receipt.ndjson'), 'utf8');
  return output.trim().split('\n').map(line => JSON.parse(line));
}

it('来信经过真实 Cloud relay 与 Terminal TCP 转发，再通过 Orca CLI stdin 投递给目标 Bot', { timeout: 20_000 }, async () => {
  await stubOrca();
  const terminal = await startWindowsTerminal();
  const { target, delivered } = await start(terminal, '--orca-command', process.execPath, '--orca-bot', '微信收件箱');
  expect(target).toBe('orca_bot');
  const ingress = `http://127.0.0.1:${terminal.wechatInboxPort}/wechat`;
  expect(await (await post(ingress, { eventType: 'relay.test' })).json()).toEqual({ state: 'test_received' });
  expect(await (await post(ingress, notification)).json()).toEqual({ state: 'queued' });
  await vi.waitFor(() => expect(delivered).toEqual(['delivery-1']), { timeout: 8000 });
  const [receipt] = await orcaReceipts();
  expect(receipt.args).toEqual(['send', '--environment', 'local', '--to', 'bot:微信收件箱', '--type', 'handoff', '--chat', 'new',
    '--subject', 'WeChat notification', '--body-file', '-', '--json']);
  expect(JSON.parse(receipt.input.split('\n')[1])).toMatchObject({ summary });
  expect(receipt.gotToken).toBe(false);
});

it('本地 Webhook 和 Windows 队列的同一事件只投递一次到本机 Bot 主聊天', { timeout: 20_000 }, async () => {
  await stubOrca();
  const terminal = await startWindowsTerminal();
  const { localEndpoint, delivered } = await start(terminal, '--orca-command', process.execPath,
    '--orca-bot', '微信收件箱', '--orca-home-chat', '--local-webhook-port', '0');
  expect(localEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/wechat$/);
  const webhook = localEndpoint!;
  const event = { event: 'wechat.notification', deliveryId: notification.deliveryId, notificationId: notification.id,
    app: notification.app, conversation: notification.title, summary, createdAt: notification.createdAt };
  expect((await post(webhook, event, 'Bearer wrong')).status).toBe(401);
  expect((await post(webhook, { ...event, summary: 'x'.repeat(17_000) })).status).toBe(413);
  expect((await post(webhook, { ...event, createdAt: 'invalid' })).status).toBe(400);
  const results = await Promise.all([post(webhook, event), post(webhook, event)]);
  expect(results.every(response => response.status === 200)).toBe(true);
  expect((await Promise.all(results.map(response => response.json()))).map(item => item.state).sort())
    .toEqual(['delivered', 'duplicate']);
  expect((await post(webhook, { ...event, summary: 'changed' })).status).toBe(409);

  const ingress = `http://127.0.0.1:${terminal.wechatInboxPort}/wechat`;
  expect(await (await post(ingress, notification)).json()).toEqual({ state: 'queued' });
  await vi.waitFor(() => expect(delivered).toEqual([event.deliveryId]), { timeout: 8000 });
  const receipts = await orcaReceipts();
  expect(receipts).toHaveLength(1);
  expect(receipts[0].args).toEqual(['send', '--environment', 'local', '--to', 'bot:微信收件箱', '--type', 'handoff',
    '--subject', 'WeChat notification', '--body-file', '-', '--json']);
  expect(JSON.parse(receipts[0].input.split('\n')[1])).toEqual(event);
});

it('拒绝无目标或无 Bearer 凭据的启动', { timeout: 20_000 }, async () => {
  const env = { ...process.env, ENDLESST_WECHAT_RELAY_TOKEN: '' };
  for (const [args, detail] of [[[], '--orca-bot'], [['--orca-bot', 'test'], 'Bearer']] as const) {
    await new Promise<void>((done, reject) => {
      execFile(process.execPath, ['--import', 'tsx', entry, 'wechat', 'relay', '--json', ...args], { env, timeout: 8000, windowsHide: true },
        (error, stdout) => {
          try {
            expect(error?.code).toBe(2);
            expect(JSON.parse(stdout)).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining(detail) } });
            done();
          } catch (failure) { reject(failure); }
        });
    });
  }
});
