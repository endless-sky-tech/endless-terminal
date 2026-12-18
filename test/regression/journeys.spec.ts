import { createServer } from 'node:http';
import { join } from 'node:path';
import { launchBrowser } from './browser.js';
import { expect, it, onTestFinished } from 'vitest';
import { readRun } from '../../src/cli/bench.js';
import { startBenchView } from '../../src/cli/bench-view.js';
import { resolveClient } from '../../src/cli/servers.js';
import { target } from '../helpers/direct-bench.js';
import { lab, board } from './lab.js';
import { verifyScreenshot } from './visual.js';

it('界面签发限权邀请，CLI 配对和复测，浏览器查看基线后撤销访问', async () => {
  const { server, admin, cli, dir, feed, pair, setFrame } = await lab();
  const browser = await launchBrowser();
  onTestFinished(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, locale: 'en-US', timezoneId: 'UTC' });
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.name));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.hostname === '127.0.0.1' ? route.continue() : route.abort();
  });
  const platform = async (item: string) => {
    await page.click('#app-menu-button');
    await page.click('#platform-menu-button');
    await page.click('#platform-' + item);
  };
  await page.goto(server.address);
  await platform('agent-pairing');
  await page.selectOption('#access-scope', 'observe');
  await page.selectOption('#access-target', target.id);
  await page.check('#access-direct');
  await page.mouse.move(0, 0);
  await page.locator('#access-direct').blur();
  const dialog = page.locator('#device-access-modal .modal-card');
  expect(await dialog.locator('h2').innerText()).toBe('Let Agent connect');
  expect(await dialog.locator('#access-invitation').isHidden()).toBe(true);
  // 固定截图字体，避免开发机和 CI 的 system-ui 字体度量差异。
  const style = 'body { font-family: "Noto Sans", sans-serif !important } pre { font-family: "DejaVu Sans Mono", monospace !important }';
  await verifyScreenshot(browser, 'observe', await dialog.screenshot({ animations: 'disabled', style }));
  await page.click('#access-create');
  await page.waitForSelector('#access-invite-text');
  const invite = (await page.inputValue('#access-invite-text')).split('\n').find(line => line.startsWith('endlesst-invite:'));
  if (!invite) throw new Error('未生成邀请');
  await page.click('#device-access-modal .modal-close');
  await pair('observer', false, invite);
  const status = await cli('observer', ['device', 'status', '--device', 'lab']);
  expect(status.transport).toBe('direct');
  expect(status.methods).not.toContain('serial.write');
  // 两帧故意不同，交换基线与复测图时像素比对必须失败。
  const display = await browser.newPage({ viewport: { width: 384, height: 216 } });
  const frame = join(dir, 'display.png');
  await display.setContent('<body style="margin:0;background:#080c10">');
  await display.screenshot({ path: frame });
  await setFrame(frame);
  await feed('display init failed\n');
  const baseline = await cli('observer', ['bench', 'capture', ...board, '--output', join(dir, 'samples')]);
  await admin.call('config.targets.save', { target: { ...target, firmware: 'v2' } });
  await display.setContent('<body style="margin:0;background:linear-gradient(to right,#cbd5e1 14%,#fcd34d 14% 28%,#22d3ee 28% 42%,#4ade80 42% 56%,#e879f9 56% 70%,#fb7185 70% 84%,#3b82f6 84%)">');
  await display.screenshot({ path: frame });
  await display.close();
  await setFrame(frame);
  await feed('display ready\n');
  const after = await cli('observer', ['bench', 'check', ...board, '--input', baseline.file, '--output', join(dir, 'samples'),
    '--expect', 'display ready', '--pattern', 'display init failed', '--require-frame']);
  expect(after.status).toBe('passed');
  const report = await cli('observer', ['bench', 'compare', '--input', baseline.file, '--to', after.file, '--pattern', 'display init failed']);
  expect(report).toMatchObject({ serial: 'no-longer-observed', video: 'review-required', firmwareChanged: true });
  const client = await resolveClient({ device: 'lab' });
  onTestFinished(() => client.dispose());
  const view = await startBenchView(client, target.id, await readRun(baseline.file));
  onTestFinished(() => view.close());
  await page.goto(view.url);
  expect(await page.locator('article pre').allTextContents()).toEqual(['display init failed\n', 'display ready\n']);
  expect(await page.locator('article img').evaluateAll(images => images.map(img => (img as HTMLImageElement).naturalWidth))).toEqual([384, 384]);
  await verifyScreenshot(browser, 'comparison', await page.screenshot({ style, mask: [page.locator('time')], maskColor: '#1c2732' }));

  await page.goto(server.address);
  await platform('authorized-clients');
  await page.click('#access-clients button');
  await page.locator('#access-clients small').filter({ hasText: 'Revoked' }).waitFor();
  const revoked = await cli('observer', ['device', 'status', '--device', 'lab'], '', 3);
  expect(revoked.error.code).toBe('AUTH_FAILED');
  expect((await page.goto(view.url))?.status()).toBe(503);
  expect(errors).toEqual([]);
});

it('独立 Agent 竞争与移交控制权，观察者持续复测，异常只通知本机', async () => {
  const { cli, dir, feed, mock, pair } = await lab();
  // 现场签发写同一份授权记录，依次完成后再并行访问设备。
  await pair('first', true); await pair('second', true); await pair('observer');
  const claim = ['bench', 'claim', ...board];
  const write = ['serial', 'write', '--device', 'lab', '--port', target.serial.port, '--data'];
  expect((await cli('observer', claim, '', 3)).error.code).toBe('FORBIDDEN');
  await cli('first', claim);
  await cli('first', [...write, 'a']);
  await feed('boot\n');
  const [before, blocked] = await Promise.all([
    cli('observer', ['bench', 'capture', ...board, '--output', dir]), cli('second', claim, '', 1),
  ]);
  expect(blocked.error.code).toBe('RESOURCE_BUSY');
  await cli('first', ['bench', 'release', ...board]);
  await cli('second', claim);
  expect((await cli('first', [...write, 'late'], '', 1)).error.code).toBe('RESOURCE_BUSY');
  await cli('second', [...write, 'b']);
  await cli('second', ['bench', 'release', ...board]);
  expect(mock.port!.recording.toString()).toBe('ab');

  const received: unknown[] = [];
  const inbox = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/regression') { res.writeHead(404).end(); return; }
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body));
    res.writeHead(received.length === 1 ? 204 : 503).end();
  });
  await new Promise<void>((resolve, reject) => inbox.once('error', reject).listen(0, '127.0.0.1', resolve));
  onTestFinished(() => { inbox.close(); });
  const port = (inbox.address() as { port: number }).port;
  const check = ['bench', 'check', ...board, '--output', dir, '--expect', 'ready', '--pattern', 'fault', '--notify-port', String(port)];
  await feed('fault, ready\n');
  const failed = await cli('observer', [...check, '--input', before.file], '', 1);
  expect(failed).toMatchObject({ status: 'failed', reason: 'fault-observed', notification: 'delivered' });
  expect(received).toEqual([{ event: 'endlesst.bench.check', checkId: failed.checkId, status: 'failed', reason: 'fault-observed' }]);
  const empty = await cli('observer', [...check, '--input', failed.file], '', 1);
  expect(empty).toMatchObject({ status: 'inconclusive', reason: 'serial-incomplete', notification: 'failed' });
  await feed('ready\n');
  expect((await cli('observer', [...check, '--input', empty.file])).notification).toBe('not-needed');
  expect(received).toHaveLength(2);
});
