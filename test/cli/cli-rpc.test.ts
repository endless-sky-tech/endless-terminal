import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEVICE_PROTOCOL,
  decodeDeviceDataFrame,
  rpcRequest,
  type RpcResponse,
} from '../../src/common/device/protocol.js';
import { MAX_REQUEST_BODY_BYTES } from '../../src/common/limits.js';
import { DeviceClient, operationBudget } from '../../src/cli/client.js';
import { setupDeviceRpc } from '../../src/terminal/api/device-rpc.js';
import { WebSocket } from 'ws';
import { startCloudDeviceFixture, FIXTURE_DEVICE_ID } from '../helpers/cloud-device-fixture.js';
import { createGatewayHarness, type GatewayHarness } from '../helpers/gateway-harness.js';
import { startPowerPlug } from '../helpers/power-plug.js';
import { WindowsDesktopService } from '../../src/terminal/windows-desktop/service.js';
import { mockCuaDriver } from '../helpers/cua-driver.js';
import { MatterService } from '../../src/terminal/services/matter-service.js';
import { MatterFixtureDriver, MATTER_FIXTURE_NODE } from '../helpers/matter-fixture.js';

const serialPorts = vi.hoisted(() => new Map<string, { emitData: (data: string) => void; writes: Buffer[] }>());

function createMockSerialPort() {
  const ctor = function MockSerialPort(this: any, options: { path: string }) {
    const handlers = new Map<string, (...args: any[]) => void>();
    this.path = options.path;
    this.writes = [];
    this.isOpen = true;
    this.open = (cb: (err?: Error | null) => void) => cb(null);
    this.close = (cb: () => void) => { this.isOpen = false; cb(); };
    this.write = (data: Buffer, cb: (err?: Error | null) => void) => {
      this.writes.push(Buffer.from(data));
      cb(null);
      const text = data.toString('utf8');
      if (text.includes('status')) this.emitData('board=fixture\r\nsh> ');
    };
    this.on = (event: string, handler: (...args: unknown[]) => void) => { handlers.set(event, handler); };
    this.removeListener = () => {};
    this.emitData = (data: string) => { handlers.get('data')?.(Buffer.from(data, 'utf-8')); };
    serialPorts.set(this.path, { emitData: this.emitData, writes: this.writes });
  } as any;
  ctor.list = () => Promise.resolve([{ path: 'COM3', manufacturer: 'FTDI' }]);
  return ctor;
}

vi.mock('serialport', () => ({ SerialPort: createMockSerialPort() }));

describe('CLI canonical RPC', () => {
  let harness: GatewayHarness;
  let app: ReturnType<typeof Fastify>;
  let url: string;
  let rpcTransport: ReturnType<typeof setupDeviceRpc>;
  let dir: string;
  let bridge: Awaited<ReturnType<typeof startCloudDeviceFixture>> | undefined;

  beforeEach(async () => {
    serialPorts.clear();
    harness = await createGatewayHarness({ deviceId: FIXTURE_DEVICE_ID });
    app = Fastify({ forceCloseConnections: true });
    await app.listen({ host: '127.0.0.1', port: 0 });
    url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    rpcTransport = setupDeviceRpc(app.server, harness.gateway, undefined);
    dir = await mkdtemp(join(tmpdir(), 'endlesst-cli-rpc-'));
  });

  afterEach(async () => {
    await bridge?.close(); bridge = undefined;
    await rpcTransport.close();
    await app.close();
    await harness.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    vi.restoreAllMocks();
  });

  function runDesktop(args: string[], config: string, group = 'desktop') {
    return new Promise<{ code: number; result: any }>((done, reject) => execFile(process.execPath,
      ['--import', 'tsx', resolve('src/cli/index.ts'), group, ...args, '--json'],
      { cwd: resolve('.'), windowsHide: true, timeout: 10000, env: { ...process.env, ENDLESS_TERMINAL_CLIENT_CONFIG: config } },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') return reject(error);
        try { done({ code: error?.code ?? 0, result: JSON.parse(stdout) }); }
        catch { reject(new Error(`Desktop CLI did not return JSON: ${stderr}`)); }
      }));
  }

  it('返回 canonical 能力表并在同一连接内复用，身份变化后重新探活', async () => {
    const client = new DeviceClient(url);
    const invoke = vi.spyOn(harness.gateway, 'invoke');
    const probes = () => invoke.mock.calls.filter(([method]) => method === 'system.capabilities');
    try {
      const capabilities = await client.capabilities();
      expect(capabilities.protocol).toBe('endlesst.device/1');
      expect(capabilities.methods).toContain('session.open');
      expect(capabilities.methods).not.toContain('serial_list');
      await client.requireCapabilities(['media.session.open']);
      expect(probes()).toHaveLength(1);
      client.clientId = 'a'.repeat(32);
      await client.requireCapabilities(['media.session.open']);
      expect(probes()).toHaveLength(2);
      await client.capabilities();
      expect(probes()).toHaveLength(3);
    } finally { await client.dispose(); }
  });

  it('CLI 经 Cloud 在现场读取和控制 HTTP 电源开关', async () => {
    const plug = await startPowerPlug();
    try {
      bridge = await startCloudDeviceFixture(join(dir, 'power-cloud'), url);
      const config = join(dir, 'servers.json');
      await writeFile(config, JSON.stringify(bridge.config));
      const run = (args: string[]) => new Promise<any>((done, reject) => execFile(process.execPath,
        ['--import', 'tsx', resolve('src/cli/index.ts'), 'power', ...args,
          '--host', plug.target.host, '--port', String(plug.target.port), '--json'],
        { env: { ...process.env, ENDLESS_TERMINAL_CLIENT_CONFIG: config }, timeout: 15000 },
        (error, stdout) => error ? reject(error) : done(JSON.parse(stdout))));
      expect(await run(['status'])).toMatchObject({ state: 'off' });
      expect(await run(['set', '--state', 'on'])).toMatchObject({ state: 'on', power: 0 });
      expect(await run(['set', '--state', 'off'])).toMatchObject({ state: 'off' });
      expect(plug.requests.map(req => req.type)).toEqual(['statistic', 'event', 'statistic', 'event', 'statistic']);
    } finally { await plug.close(); }
  }, 30000);

  it('Matter CLI 经本机 Cloud fixture 使用真实 RPC，保持 64 位身份并控制实际端点', async () => {
    Object.assign(harness.gateway, { matter: new MatterService(join(dir, 'matter'), async () => new MatterFixtureDriver()) });
    bridge = await startCloudDeviceFixture(join(dir, 'matter-cloud'), url);
    const config = join(dir, 'servers.json');
    await writeFile(config, JSON.stringify(bridge.config));
    const run = (args: string[]) => new Promise<any>((done, reject) => execFile(process.execPath,
      ['--import', 'tsx', resolve('src/cli/index.ts'), ...args, '--json'],
      { cwd: resolve('.'), timeout: 30000, env: { ...process.env, ENDLESS_TERMINAL_CLIENT_CONFIG: config } },
      (error, stdout, stderr) => error ? reject(new Error(stderr)) : done(JSON.parse(stdout))));
    const pairing = join(dir, 'pairing.json');
    await writeFile(pairing, JSON.stringify({ pairingCode: '12345678901', name: 'CLI plug' }), { mode: 0o600 });
    await run(['matter', 'pair', '--input', pairing]);
    const listed = await run(['matter', 'list']);
    expect(JSON.stringify(listed)).toContain(MATTER_FIXTURE_NODE);
    await run(['matter', 'invoke', '--node-id', MATTER_FIXTURE_NODE, '--endpoint-id', '7', '--cluster-id', '6', '--command-id', '1']);
    const result = await run(['matter', 'read', '--node-id', MATTER_FIXTURE_NODE, '--endpoint-id', '7', '--cluster-id', '6', '--attribute-id', '0']);
    expect(JSON.stringify(result)).toContain('"value":true');
  }, 30000);

  it('桌面 CLI 经 Cloud 查询窗口、截图、按图点击及滚动后回帧', async () => {
    const image = Buffer.alloc(76_000, 0x82);
    const bounds = { x: 50, y: 100, width: 640, height: 440 };
    const target = { processId: 42, threadId: 43, monitor: 'DISPLAY3', dpi: 144 };
    const info = { windowId: '43012', bounds, windowBounds: bounds, width: 320, height: 220, mimeType: 'image/jpeg', captureMs: 8, encodeMs: 2, target };
    const { driver } = mockCuaDriver(target.processId, info.windowId, 638, 438);
    const rpc = vi.spyOn(harness.gateway, 'invoke');
    const invoke = vi.fn(async (method: string, args: { waitFor?: { equals: string }; afterCapture?: boolean }, _signal: AbortSignal) => {
      if (method === 'windows') return { value: { windows: [{ windowId: '43012', bounds, ...target, process: 'Fixture', title: 'Test', foreground: false, minimized: false }], truncated: false } };
      if (method === 'capture') return { value: info, image };
      if (method === 'inspect') return { value: { windowId: info.windowId, bounds, target, title: 'Test', elements: [], truncated: false } };
      if (method === 'confirm') return { value: { matched: args.waitFor?.equals === 'Ready', elapsedMs: 8, actual: 'Ready' } };
      throw new Error('不应调用前台输入');
    });
    harness.gateway.windowsDesktop = new WindowsDesktopService({ invoke, close() {} }, harness.gateway.reliable);
    bridge = await startCloudDeviceFixture(join(dir, 'desktop-cloud'), url);
    const config = join(dir, 'servers.json');
    await writeFile(config, JSON.stringify(bridge.config));
    const windows = await runDesktop(['windows', '--process', 'Fixture'], config);
    expect(windows).toMatchObject({ code: 0, result: { windows: [{ windowId: '43012', foreground: false, monitor: 'DISPLAY3', dpi: 144 }] } });
    const output = join(dir, 'screen.jpg');
    const screenshot = await runDesktop(['capture', '--max-edge', '320', '--output', output], config);
    expect(screenshot.code).toBe(0);
    const { capture, filePath } = screenshot.result;
    expect(filePath).toBe(output);
    expect(await readFile(output)).toEqual(image);
    const action = { kind: 'click', captureId: capture.captureId, x: 10, y: 5 };
    const waitFor = { automationId: 'status', property: 'name', equals: 'Ready' };
    const input = await runDesktop(['input', '--window-id', capture.windowId, '--action', JSON.stringify(action),
      '--wait-for', JSON.stringify(waitFor), '--after-capture', '--output', join(dir, 'clicked.jpg')], config);
    expect(input).toMatchObject({ code: 0, result: { effect: 'confirmed', confirmation: { matched: true } } });
    expect(rpc.mock.calls.find(([method]) => method === 'desktop.input')?.[1]).toMatchObject({ delivery: 'background' });
    expect(driver.click.mock.calls[0][0]).toMatchObject({ position: { inner: { x: 20, y: 10 } }, deliveryMode: 0 });
    const unmatched = await runDesktop(['input', '--window-id', capture.windowId, '--action', '{"kind":"type","text":"hello"}',
      '--capture-id', input.result.capture.captureId, '--wait-for', JSON.stringify({ ...waitFor, equals: 'Done' }),
      '--timeout-ms', '50', '--after-capture', '--output', join(dir, 'typed.jpg')], config);
    expect(unmatched).toMatchObject({ code: 1, result: { applied: true, confirmation: { matched: false, actual: 'Ready' } } });
    const afterPath = join(dir, 'after.jpg');
    expect(driver.typeText.mock.calls[0][0]).toMatchObject({ text: 'hello', target: { inner: { pid: 42, windowId: 43012n } } });
    const scroll = await runDesktop(['input', '--window-id', capture.windowId, '--capture-id', unmatched.result.capture.captureId,
      '--x', '10', '--y', '5', '--ticks', '-3', '--after-capture', '--output', afterPath], config);
    expect(scroll).toMatchObject({ code: 0, result: { applied: true, filePath: afterPath, capture: { windowId: '43012' } } });
    expect(scroll.result.capture.captureId).not.toBe(capture.captureId);
    expect(await readFile(afterPath)).toEqual(image);
    expect(driver.scroll.mock.calls[0][0]).toMatchObject({ x: 20, y: 10, direction: 1, amount: 3n, deliveryMode: 0 });
    const exists = await runDesktop(['key', '--target', 'host', '--frame-id', scroll.result.capture.captureId,
      '--key', 'Enter', '--after-capture', '--output', afterPath], config, 'computer');
    expect(exists).toMatchObject({ code: 1, result: { applied: true, captureError: { code: 'LOCAL_ERROR' } } });
    expect(rpc.mock.calls.find(([method]) => method === 'computer.key')?.[1]).toMatchObject({ delivery: 'background' });
    expect(invoke.mock.calls.some(([method]) => method === 'input')).toBe(false);
    expect(await readFile(afterPath)).toEqual(image);
  }, 30_000);

  it.each([
    { args: ['input', '--action', '{"kind":"type","text":"hello"}'], field: '--window-id' },
    { args: ['capture', '--region', '{"x":0,"y":0,"w":640,"h":480}'], field: '--region.width' },
    { args: ['capture', '--scope', 'desktop', '--window-id', '43012'], field: 'Select either the desktop or a window' },
    { args: ['input', '--window-id', '43012', '--action', '{"kind":"key","key":13}', '--output', 'after.jpg'], field: '--after-capture' },
  ])('桌面 CLI 连接前报告无效参数 $field', async ({ args, field }) => {
    const answer = await runDesktop(args, join(dir, 'missing-config.json'));
    expect(answer).toMatchObject({ code: 2, result: { ok: false, error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining(field) } } });
  }, 15_000);

  it('目标缺少桌面 RPC 时提示用 device status 检查 Windows Terminal', async () => {
    bridge = await startCloudDeviceFixture(join(dir, 'desktop-cloud'), url);
    const config = join(dir, 'servers.json');
    await writeFile(config, JSON.stringify(bridge.config));
    const answer = await runDesktop(['inspect'], config);
    expect(answer).toMatchObject({ code: 3, result: { ok: false, error: { code: 'INCOMPATIBLE_SERVER',
      message: expect.stringMatching(/desktop\.inspect.*Windows Terminal.*endlesst-cli device status/) } } });
  }, 15_000);

  it('能力缺失时提示共享会话要求，停止创建会话', async () => {
    const client = new DeviceClient(url);
    vi.spyOn(client, 'capabilities').mockResolvedValue({ name: 'native', version: '3.1.20', apiVersion: 1,
      protocol: 'endlesst.device/1', methods: ['session.open'] });
    await expect(client.requireCapabilities(['session.list', 'session.join'])).rejects.toMatchObject({
      code: 'INCOMPATIBLE_SERVER', exitCode: 3, message: expect.stringContaining('provides shared sessions'),
    });
    await client.dispose();
  });

  // 多次真实 WebSocket RPC 与连接清理共用总预算，应覆盖单次 RPC 的 10 秒期限。
  it('单次进程内的多次与并发 RPC 复用同一条连接（issue 2026-09-29 #1）', async () => {
    let sockets = 0;
    app.server.on('connection', () => { sockets += 1; });
    const client = new DeviceClient(url);
    await client.capabilities();
    await client.call('port.list');
    await client.call('port.list');
    const concurrent = await Promise.all([client.call('port.list'), client.call<{ ports: unknown[] }>('port.list'), client.capabilities()]);
    expect(concurrent).toHaveLength(3);
    expect(sockets).toBe(1);
    await client.dispose();
    await expect(client.call('port.list')).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
  }, 15000);

  it('串口命令按 canonical 方法解析 session 并保留原始字节', async () => {
    const client = new DeviceClient(url);
    const ports = await client.call<{ ports: Array<{ path: string }> }>('port.list');
    expect(ports.ports[0].path).toBe('COM3');

    const opened = await client.call<{ sessionId: string }>('session.open', { port: 'COM3', baudRate: 115200 });
    client.rememberSession('COM3', opened.sessionId);
    expect(await client.resolveSession('COM3')).toBe(opened.sessionId);

    const write = await client.call<{ bytesWritten: number; txCursor: string }>('serial.write', {
      sessionId: opened.sessionId,
      data: Buffer.from([0x7e, 0x00, 0xff, 0x7e]).toString('base64'),
      encoding: 'base64',
    });
    expect(write.bytesWritten).toBe(4);
    expect(write.txCursor).toContain(':');
    expect(Buffer.concat(serialPorts.get('COM3')!.writes)).toEqual(Buffer.from([0x7e, 0x00, 0xff, 0x7e]));

    const exec = await client.call<{ matched: boolean; output: string }>('terminal.exec', {
      sessionId: opened.sessionId,
      command: 'status',
      expect: 'sh>',
      timeoutMs: 2000,
    });
    expect(exec.matched).toBe(true);
    expect(exec.output).toContain('board=fixture');
    await client.dispose();
  });

  it('未连接会话的命令返回可映射的退出码', async () => {
    const client = new DeviceClient(url);
    await expect(client.resolveSession('COM_UNKNOWN')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND', exitCode: 1 });
    await expect(client.call('session.inspect', { sessionId: '11111111-1111-4111-8111-111111111111' }))
      .rejects.toMatchObject({ code: 'SESSION_NOT_FOUND', exitCode: 1 });
    await expect(client.call('session.open', { port: 'COM3' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', exitCode: 2 });
    await client.dispose();
  });

  it('CLI 按需观察并加入其他客户端打开的串口', async () => {
    const local = new DeviceClient(url);
    const cli = new DeviceClient(url);
    const opened = await local.call<{ sessionId: string }>('session.open', { port: 'COM3', baudRate: 115200 });
    expect(await cli.resolveSession('COM3', 'observer')).toBe(opened.sessionId);
    await expect(cli.call('serial.write', { sessionId: opened.sessionId, data: 'denied' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await cli.resolveSession('COM3', 'writer')).toBe(opened.sessionId);
    await cli.call('serial.write', { sessionId: opened.sessionId, data: 'shared' });
    serialPorts.get('COM3')!.emitData('shared-reply');
    const localRead = await local.call<{ data: string }>('serial.read', { sessionId: opened.sessionId, source: 'all' });
    expect(localRead.data).toContain('shared');
    expect(localRead.data).toContain('shared-reply');
    await cli.call('session.close', { sessionId: opened.sessionId });
    expect(await local.call('session.inspect', { sessionId: opened.sessionId })).toMatchObject({ mode: 'owner', status: 'connected' });
    await local.dispose();
    await cli.dispose();
  });

  it('watch 使用 stream.open/credit/close，并输出 base64 载荷', async () => {
    const client = new DeviceClient(url);
    const opened = await client.call<{ sessionId: string }>('session.open', { port: 'COM3', baudRate: 115200 });
    client.rememberSession('COM3', opened.sessionId);
    const events: Array<Record<string, unknown>> = [];
    const watching = client.watch('COM3', 1000, event => events.push(event as Record<string, unknown>));
    // 模拟持续输出，避免用固定延迟猜测订阅连接何时就绪。
    const producer = setInterval(() => serialPorts.get('COM3')!.emitData('boot ok'), 25);
    try { await watching; } finally { clearInterval(producer); }
    const frameEvent = events.find(event => typeof event.dataBase64 === 'string');
    expect(frameEvent).toBeDefined();
    expect(Buffer.from(String(frameEvent!.dataBase64), 'base64').toString('utf8')).toContain('boot ok');
    expect(frameEvent!.direction).toBe('rx');
    expect(String(frameEvent!.cursor)).toContain(':');
    await client.dispose();
  });

  it('watch 的 credit 补充让超过初始额度的帧也能收到', async () => {
    const socket = new WebSocket(clientSocketUrl(url), DEVICE_PROTOCOL);
    const frames: Buffer[] = [];
    let nextId = 1;
    let sessionOpenId = '', streamOpenId = '';
    const send = (method: string, params: unknown) => {
      const id = String(nextId++);
      socket.send(JSON.stringify(rpcRequest(id, method, params)));
      return id;
    };
    await new Promise(resolve => socket.once('open', resolve));
    let streamId = '';
    socket.on('message', (raw, isBinary) => {
      if (isBinary) {
        const frame = decodeDeviceDataFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        frames.push(Buffer.from(frame.payload));
        send('stream.credit', { streamId, credits: 1 });
        return;
      }
      const value = JSON.parse(String(raw)) as RpcResponse;
      if (value.id === sessionOpenId && value.result && typeof value.result === 'object' && 'sessionId' in value.result) {
        streamOpenId = send('stream.open', { sessionId: (value.result as { sessionId: string }).sessionId, source: 'rx', credits: 2 });
      }
      if (value.id === streamOpenId && value.result && typeof value.result === 'object' && 'streamId' in value.result) {
        streamId = String((value.result as { streamId: string }).streamId);
      }
    });
    sessionOpenId = send('session.open', { port: 'COM3', baudRate: 115200 });
    try {
      // 等待真实 stream.open 响应，避免慢速构建机还没打开串口就发送数据。
      await expect.poll(() => streamId, { timeout: 3000 }).not.toBe('');
      for (let index = 0; index < 5; index++) serialPorts.get('COM3')!.emitData(`chunk-${index};`);
      await expect.poll(() => Buffer.concat(frames).toString('utf8'), { timeout: 3000 })
        .toBe('chunk-0;chunk-1;chunk-2;chunk-3;chunk-4;');
    } finally {
      const closed = new Promise(resolve => socket.once('close', resolve));
      socket.close();
      await closed;
    }
  });

  it('超限载荷在上传前被拒绝，不建立连接', async () => {
    const client = new DeviceClient(url);
    await expect(client.call('serial.write', { sessionId: '11111111-1111-4111-8111-111111111111', data: 'x'.repeat(MAX_REQUEST_BODY_BYTES + 1) }))
      .rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE', exitCode: 2 });
  });

  it('拒绝含凭据的 URL，关闭的服务端口返回通信错误', async () => {
    expect(() => new DeviceClient('http://user:pass@localhost:1234')).toThrow('不包含凭据');
    const server = Fastify();
    await server.listen({ host: '127.0.0.1', port: 0 });
    const closedUrl = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
    await server.close();
    await expect(new DeviceClient(closedUrl).call('port.list', {}, 500)).rejects.toMatchObject({ code: 'CONNECTION_FAILED', exitCode: 3 });
  });

  it('长等待的请求预算覆盖服务端执行时间', () => {
    expect(operationBudget('serial.wait', { timeoutMs: 120000 })).toBeGreaterThan(120000);
    expect(operationBudget('port.list', {})).toBeGreaterThanOrEqual(30000);
  });

  it('真实 CLI 进程通过 RPC 工作，且超限文件在本地被拒绝', { timeout: 30000 }, async () => {
    bridge = await startCloudDeviceFixture(dir, url);
    await writeFile(join(dir, 'client.json'), JSON.stringify(bridge.config));
    const run = (args: string[]) => new Promise<{ code: number; stdout: string }>(done => {
      execFile(process.execPath, ['--import', 'tsx', resolve('src/cli/index.ts'), ...args], {
        timeout: 20000,
        windowsHide: true,
        env: { ...process.env, ENDLESS_TERMINAL_CLIENT_CONFIG: join(dir, 'client.json') },
      }, (error, stdout) => done({ code: (error?.code as number) ?? 0, stdout }));
    });

    const listed = await run(['serial', 'list', '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout).ports[0].path).toBe('COM3');

    // 本机 UI 相当于另一个客户端，CLI 首次执行命令时直接加入它的会话。
    const local = new DeviceClient(url);
    const opened = await local.call<{ sessionId: string }>('session.open', { port: 'COM3', baudRate: 115200 });
    const execRun = await run(['serial', 'exec', '--port', 'COM3', '--command', 'status', '--expect', 'sh>', '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(execRun.code).toBe(0);
    expect(JSON.parse(execRun.stdout)).toMatchObject({ matched: true, source: 'rx' });
    expect(await local.call('serial.read', { sessionId: opened.sessionId, source: 'rx' }))
      .toMatchObject({ data: expect.stringContaining('board=fixture') });

    // CLI 跨进程使用同一持久客户端身份续用共享写入会话。
    const connected = await run(['serial', 'connect', '--port', 'COM3', '--baud-rate', '115200', '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(connected.code).toBe(0);

    const readRun = await run(['serial', 'read', '--port', 'COM3', '--source', 'rx', '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(readRun.code).toBe(0);
    expect(JSON.parse(readRun.stdout).data).toContain('board=fixture');

    const oversized = join(dir, 'huge.bin');
    await writeFile(oversized, Buffer.alloc(16 * 1024 * 1024, 0xff));
    const rejected = await run(['serial', 'write', '--port', 'COM3', '--binary-file', oversized, '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(rejected.code).toBe(2);
    expect(JSON.parse(rejected.stdout).error.code).toBe('PAYLOAD_TOO_LARGE');

    const doctor = await run(['device', 'status', '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(doctor.code).toBe(0);
    expect(JSON.parse(doctor.stdout).protocol).toBe('endlesst.device/1');

    const disconnected = await run(['serial', 'disconnect', '--port', 'COM3', '--device', FIXTURE_DEVICE_ID, '--json']);
    expect(disconnected.code).toBe(0);
    expect(JSON.parse(disconnected.stdout).status).toBe('detached');
    expect(await local.call('session.inspect', { sessionId: opened.sessionId }))
      .toMatchObject({ mode: 'owner', status: 'connected' });
    await local.dispose();
  });
});

function clientSocketUrl(base: string): string {
  const parsed = new URL('ws', base);
  parsed.protocol = 'ws:';
  parsed.pathname = '/ws';
  return parsed.toString();
}
