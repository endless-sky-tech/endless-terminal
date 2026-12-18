import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { stats } from './measure.js';
import { launchBrowser } from './browser.js';
import { SerialPortMock } from 'serialport';
import { expect, it, onTestFinished, vi } from 'vitest';
import { target } from '../helpers/direct-bench.js';
import { lab, output } from './lab.js';

// 两个系统边界使用替身。浏览器只响应从模拟串口实际收到的 CH9329 报文。
it('板卡授权通过直连 CLI 选启动项、点击设置、持续读串口，三轮输入均有回帧', async () => {
  const ns = process.env.ENDLESST_TEST_LAN_PID;
  const { cli, pair, dir, server, admin, setFrame, feed, mock } = await lab(ns);
  const browser = await launchBrowser();
  onTestFinished(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  const hid = { port: '/dev/mockHID', baudRate: 9600, serialNumber: '3' };
  SerialPortMock.binding.createPort(hid.port, { record: true });
  await admin.call('config.targets.save', { target: { ...target, hid: { keyboard: hid, mouse: hid } } });
  const { invitation } = await admin.call<{ invitation: string }>('access.invite.create', {
    mode: 'session', direct: true, policy: { targetId: target.id, durationMs: 120000,
      actions: ['video.capture', 'video.stream', 'hid.control', 'serial.write'] },
  });
  await pair('agent', true, invitation);
  await pair('viewer');
  const as = (args: string[], code = 0) => cli('agent', [...args, '--device', 'lab'], '', code);
  const run = (op: string, ...args: string[]) => as(['computer', op, '--target', target.id, ...args]);
  const list = await as(['computer','list']);
  expect(list.computers).toMatchObject([{ target: target.id, kind: 'dut', status: { mouse: 'available', keyboard: 'available' } }]);
  expect((await as(['computer','capture','--target','host'], 3)).error.code).toBe('FORBIDDEN');
  expect((await cli('viewer', ['computer','key','--target',target.id,'--key','enter'], '', 3)).error.code).toBe('FORBIDDEN');
  expect((await as(['computer','key','--target',target.id,'--key','enter'], 3)).error.code).toBe('FORBIDDEN');
  await as(['bench','claim','--id',target.id,'--duration-ms','90000']);
  const session = await server.manager.connect(hid);
  const port = (session as unknown as { port: SerialPortMock }).port.port!;
  const send = session.writeBytes.bind(session);
  const file = join(dir, 'hdmi.png');
  const render = async () => { await page.screenshot({ path: file }); await setFrame(file); };
  let pressed = false;
  vi.spyOn(session, 'writeBytes').mockImplementation(async (data, signal) => {
    const count = await send(data, signal);
    const packet = port.recording.subarray(-count);
    expect(packet[packet.length - 1]).toBe(packet.subarray(0, -1).reduce((a, b) => a + b, 0) & 255);
    if (packet[3] === 2 && packet[7]) {
      await page.keyboard.press(({ 81: 'ArrowDown', 40: 'Enter' } as Record<number, string>)[packet[7]]);
    }
    if (packet[3] === 4) {
      await page.mouse.move(packet.readUInt16LE(7) * 960 / 4096, packet.readUInt16LE(9) * 540 / 4096);
      if (packet[6] && !pressed) await page.mouse.down();
      if (!packet[6] && pressed) await page.mouse.up();
      pressed = !!packet[6];
    }
    if (!pressed) await render();
    return count;
  });
  const images = join(output, 'kvm');
  await mkdir(images, { recursive: true });
  const serial = ['--port',target.serial.port];
  for (let i = 1; i <= 3; i++) {
    await page.goto('about:blank');
    const chinese = process.env.ENDLESST_TEST_MAA === '1' && i === 2;
    const button = chinese ? '打开设置' : 'Open settings';
    const title = chinese ? '系统设置' : 'Settings';
    await page.setContent(`<style>
      body{background:#102238;color:#eaf4ff;font:22px Arial;margin:60px 84px}
      small{font:bold 16px Arial;letter-spacing:2px;color:#62dac2}
      h1{margin:28px 0;font-size:42px}
      p{padding:20px 25px;background:#1c354f;border-radius:9px}
      .on,button{color:#07243b;background:#65dec9}
      button{position:absolute;left:84px;top:240px;font:bold 24px Arial;border:none;border-radius:8px;width:320px;height:88px}
    </style><small>ENDLESS TERMINAL &nbsp; / &nbsp; SIMULATED DUT &nbsp; / &nbsp; RUN 0${i}</small>
    <main><h1>Boot menu</h1><p class="on">01 &nbsp; Diagnostics</p><p>02 &nbsp; Test system</p></main>
    <script>
      const main=document.querySelector('main'), rows=document.querySelectorAll('p');
      document.onkeydown=e=>{
        if(e.key==='ArrowDown'){rows[0].className='';rows[1].className='on'}
        if(e.key==='Enter'&&rows[1].className==='on'){
          main.innerHTML='<h1>${chinese ? '系统就绪' : 'System ready'}</h1><button>${button}</button>';
          document.querySelector('button').onclick=()=>{main.innerHTML='<h1>${title}</h1><p class="on">${chinese ? '输入验证通过' : 'Input check passed'}</p><p>Display &nbsp; 960 × 540</p>'};
        }
      }
    </script>`);
    await render();
    const prior = await as(['serial','read',...serial,'--source','rx']);
    await feed('boot ' + i + '\n');
    const capture = await run('capture');
    expect(await readFile(capture.filePath)).toEqual(await readFile(file));
    const down = await run('key','--key','Down','--frame-id',capture.frameId,'--after-capture');
    const ready = await run('key','--key','Enter','--frame-id',down.frameId,'--after-capture');
    await feed('ready ' + i + '\n');
    let click = ['--frame-id',ready.frameId,'--x','250','--y','285'];
    if (process.env.ENDLESST_TEST_MAA === '1') {
      const options: string[] = [];
      if (i === 3) {
        process.env.ENDLESST_MAA_TEMPLATES = dir;
        await page.locator('button').screenshot({ path: join(dir, 'settings.png') });
        options.push('--template', 'settings.png');
      }
      const view = await run('snapshot', ...options);
      const item = view.elements.find((e: { name: string }) => /^(open\s*settings|打开设置|settings\.png)$/i.test(e.name));
      expect(item, JSON.stringify(view.elements)).toMatchObject({ actionable: true });
      await writeFile(join(images, i + '-match.json'), JSON.stringify({ name: item.name, bounds: item.bounds, score: item.score }));
      click = i === 2 ? ['--text',button] : ['--ref',item.ref];
    }
    const clicked = await run('click',...click,'--after-capture');
    if (process.env.ENDLESST_TEST_MAA === '1') expect((await run('wait','--text',title)).matched).toBe(true);
    expect(await page.locator('h1').innerText()).toBe(title);
    expect(await readFile(clicked.filePath)).toEqual(await readFile(file));
    expect(clicked.capture.sha256).not.toBe(ready.capture.sha256);
    expect((await as(['computer','click','--target',target.id,'--frame-id',ready.frameId,'--x','250','--y','285'], 2)).error.code).toBe('INVALID_ARGUMENT');
    await as(['serial','write',...serial,'--data','ping' + i]);
    expect(mock.port!.recording.toString()).toContain('ping' + i);
    await feed('pong ' + i + '\n');
    const waited = await as(['serial','wait',...serial,'--source','rx','--cursor',prior.nextCursor,'--pattern','pong ' + i,'--timeout-ms','1000']);
    expect(waited.matched).toBe(true);
    const received = await as(['serial','read',...serial,'--source','rx','--cursor',prior.nextCursor]);
    expect(received.data).toBe('boot ' + i + '\nready ' + i + '\npong ' + i + '\n');
    for (const [name, result] of Object.entries({ capture, down, ready, clicked }))
      await copyFile(result.filePath, join(images, i + '-' + name + '.png'));
    console.log('回合', i, '已验证按键、点击和串口连续性，点击写入耗时（含模拟设备渲染）', clicked.applyMs);
  }
  if (process.env.ENDLESST_TEST_KVM_SAMPLES === '100') {
    await as(['bench','claim','--id',target.id,'--duration-ms','90000']);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.setContent('<style>body{background:#173654}button{font:80px monospace;width:960px;height:540px}</style><button onclick="this.textContent=Number(this.textContent)+1">0</button>');
    await render();
    let last = await run('capture');
    const samples: number[] = [];
    for (let n = 1; n <= 100; n++) {
      const start = performance.now();
      const next = await run('click','--frame-id',last.frameId,'--x','360','--y','280','--after-capture');
      samples.push(performance.now() - start);
      expect(await page.locator('button').innerText()).toBe(String(n));
      expect(next.capture.sha256).not.toBe(last.capture.sha256);
      expect(await readFile(next.filePath)).toEqual(await readFile(file));
      last = next;
    }
    await writeFile(join(images,'samples.json'), JSON.stringify(samples));
    console.log('1080p，CLI 启动至收到回帧并落盘，毫秒', stats(samples));
    await as(['bench','claim','--id',target.id,'--duration-ms','90000']);
    const args = [process.execPath, resolve('test/regression/kvm-client.mjs')];
    if (ns) args.unshift('nsenter', '-t', ns, '-n');
    const config = join(dir, 'agent');
    const { stdout } = await promisify(execFile)(args[0], args.slice(1), { timeout: 60000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: config,
        ENDLESS_TERMINAL_CONFIG_DIR: config, ENDLESS_TERMINAL_AUTO_REGISTER: '0', ENDLESST_NO_UPDATE_CHECK: '1' } });
    const warm = JSON.parse(stdout);
    expect(warm).toHaveLength(100);
    expect(await page.locator('button').innerText()).toBe('200');
    console.log('1080p，复用直连至完整回帧并校验，毫秒', stats(warm));
    await writeFile(join(images,'warm.json'), JSON.stringify(warm));
  }
  await as(['bench','release','--id',target.id]);
  expect((await as(['computer','key','--target',target.id,'--key','enter'], 3)).error.code).toBe('FORBIDDEN');
}, 180000);
