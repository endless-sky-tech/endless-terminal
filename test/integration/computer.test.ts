import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SerialPortMock } from 'serialport';
import { expect, it, onTestFinished, vi } from 'vitest';
import { openDirect } from '../../src/cli/direct.js';
import { decodeInvitation } from '../../src/common/device-access.js';
import type { BoardImage } from '../../src/common/device/computer.js';
import { startTestBench, target } from '../helpers/direct-bench.js';

const device = { port: '/dev/mockHID', baudRate: 9600, serialNumber: '3' };
const profile = { ...target, hid: { keyboard: device, mouse: device },
  video: { ...target.video, activeArea: { x: 10, y: 20, width: 100, height: 100 } } };
const claim = { targetId: target.id, action: 'claim' };
const input = { target: target.id, key: 'Enter' };
const kvm = ['video.capture','video.stream','hid.control'];
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'kvm-'));
  const bench = await startTestBench(dir);
  const { admin, server } = bench;
  onTestFinished(async () => {
    await admin.dispose();
    await server.close();
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  SerialPortMock.binding.createPort(device.port, { record: true });
  await admin.call('config.targets.save', { target: profile });
  async function invite(actions = kvm, targetId: string | undefined = target.id) {
    const { invitation } = await admin.call<{ invitation: string }>('access.invite.create', {
      mode: 'session', direct: true, policy: { actions, targetId: targetId || undefined, durationMs: 60000 },
    });
    const { direct, id, deviceId, mode } = decodeInvitation(invitation);
    const access = { id, mode, clientId: randomBytes(16).toString('hex'), key: randomBytes(32).toString('hex'), expiresAt: null };
    const { client } = await openDirect({ name: 'test', cloud: 'direct-' + id, deviceId, direct, access, pendingInvitation: invitation });
    onTestFinished(() => client.dispose());
    return { client, id, capture: () => client.call<BoardImage>('computer.capture', { target: target.id }) };
  }
  return { ...bench, invite, dir };
}

it('隔离只读、桌面和板卡授权，拒绝跨目标抓帧、串流和输入', async () => {
  const { invite, server } = await setup();
  const { client } = await invite(['video.capture']);
  await expect(client.call('computer.list')).resolves.toMatchObject({ computers: [
    { target: target.id, kind: 'dut', status: { video: 'unverified' }, capabilities: ['video.capture'], control: [] },
  ] });
  for (const [method, params] of [['computer.capture', { target: 'host' }], ['computer.key', input],
    ['computer.wait', { target: target.id, frameId: randomUUID() }], ['stream.open', { kind: 'video', deviceId: target.video.deviceId }],
  ] as const) await expect(client.call(method, params)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const host = await invite(['desktop.read'], '');
  expect((await host.client.capabilities()).methods).not.toContain('computer.click');
  await expect(host.client.call('computer.capture', { target: target.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const controller = await invite();
  await expect(controller.client.call('stream.open', { kind: 'video', deviceId: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(controller.client.call('stream.open', { kind: 'serial', sessionId: randomUUID() })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(server.manager.getSession(device.port)).toBeUndefined();
});

it('同一键鼠接口跨档案互斥，原始串口、旧 HID 入口和过期控制权不能写入', async () => {
  const { invite, admin, server } = await setup();
  const alternate = { ...profile, id: randomUUID(), name: 'Alternate' };
  await admin.call('config.targets.save', { target: alternate });
  const { client, capture } = await invite();
  const other = await invite(kvm, alternate.id);
  const legacy = { port: device.port, baudRate: device.baudRate, driver: 'ch9329' };
  await admin.call('hid.config.set', { hid: { mouse: legacy, keyboard: legacy } });
  await client.call('bench.control', claim);
  const { capture: { captureId: frameId } } = await capture();
  await expect(other.client.call('bench.control', { ...claim, targetId: alternate.id })).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
  await expect(admin.call('session.open', { port: device.port, baudRate: 9600 })).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
  await expect(admin.call('hid.keyboard.press', { key: 'Enter' })).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
  await client.call('bench.control', { ...claim, action: 'release' });
  await client.call('bench.control', claim);
  await expect(client.call('computer.key', { ...input, frameId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await admin.call('bench.control', { ...claim, action: 'takeover' });
  await expect(client.call('computer.key', input)).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
  expect(server.manager.getSession(device.port)).toBeUndefined();
});

it('错误绑定、同号冲突、替换外设和撤销授权均关闭写入路径', async () => {
  const { invite, admin, server } = await setup();
  const { client, id } = await invite();
  await client.call('bench.control', claim);
  const ports = vi.spyOn(server.manager, 'listPorts').mockResolvedValue([{ path: device.port, serialNumber: '3' }, { path: '/other', serialNumber: '3' }]);
  await expect(client.call('computer.key', input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  ports.mockResolvedValue([]);
  await expect(client.call('computer.key', input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  ports.mockRestore();
  await admin.call('config.targets.save', { target: { ...profile, video: { deviceId: 'other' } } });
  await expect(client.call('computer.key', input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await admin.call('config.targets.save', { target: { ...profile, serial: device } });
  await expect(invite()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await admin.call('access.revoke', { id });
  await expect(client.call('computer.key', input)).rejects.toThrow();
  expect(server.manager.getSession(device.port)).toBeUndefined();
});

it('画面变化、区域超时、分辨率变化及黑边校验，拒绝复用旧帧', async () => {
  const { invite, setFrame, dir, server } = await setup();
  const { capture, client } = await invite();
  await client.call('bench.control', claim);
  const first = await capture();
  const ref = { target: target.id, frameId: first.capture.captureId };
  await expect(client.call('computer.wait', { ...ref, region: { x: 1, y: 1, w: 9000, h: 1 } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  const bytes = await readFile('build/icon.png');
  const path = join(dir,'changed.png');
  await writeFile(path, Buffer.concat([bytes, Buffer.from('changed')]));
  await setFrame(path);
  const second = await client.call<BoardImage & { matched: boolean }>('computer.wait', ref);
  expect(second.matched).toBe(true);
  const click = { ...ref, x: 20, y: 30 };
  await expect(client.call('computer.click', click)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  const third = await client.call<BoardImage & { matched: boolean }>('computer.wait', { ...ref, frameId: second.capture.captureId,
    region: { x: 1, y: 2, w: 30, h: 40 }, timeoutMs: 100 });
  expect(third.matched).toBe(false);
  await expect(client.call('computer.click', { ...click, frameId: third.capture.captureId, x: 1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  const fourth = await capture();
  bytes.writeUInt32BE(320,16);
  await writeFile(path, bytes);
  await setFrame(path);
  await expect(client.call('computer.click', { ...click, frameId: fourth.capture.captureId })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  const opened = server.manager.getSession(device.port);
  if (opened) expect((opened as unknown as { port: SerialPortMock }).port.port!.recording.length).toBe(0);
});

it('键鼠按档案校准，回帧失败保留输入回执且不重发', async () => {
  const { invite, server } = await setup();
  const { capture, client } = await invite();
  await client.call('bench.control', claim);
  const { capture: frame } = await capture();
  await client.call('computer.click', { target: target.id, frameId: frame.captureId, x: 60, y: 70 });
  const port = (server.manager.getSession(device.port) as unknown as { port: SerialPortMock }).port.port!;
  expect(port.recording.length).toBe(39);
  expect(port.recording.readUInt16LE(7)).toBe(2048);
  expect(port.recording.readUInt16LE(9)).toBe(2048);
  await expect(client.call('computer.type', { target: target.id, text: 'A中' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(port.recording.length).toBe(39);
  vi.spyOn(server.videoManager, 'sample').mockRejectedValueOnce(new Error('offline'));
  await expect(client.call('computer.key', { ...input, afterCapture: true })).resolves.toMatchObject({ applied: true, captureError: { code: 'UNAVAILABLE' } });
  expect(port.recording.length).toBe(39 + 28);
  expect(port.recording.subarray(-9,-1)).toEqual(Buffer.alloc(8));
});

it('持续视频只能订阅获准的采集源，换源立即停止交付', async () => {
  const { invite, server } = await setup();
  const { client } = await invite(['video.capture', 'video.stream']);
  const video = server.videoManager;
  const ensure = vi.spyOn(video, 'ensureStream').mockResolvedValue();
  const status = vi.spyOn(video, 'getStreamStatus').mockReturnValue({
    active: true, state: 'live', sessionId: randomUUID(), currentDeviceId: target.video.deviceId,
  });
  const detach = vi.fn();
  const listen = vi.spyOn(video, 'addStreamFrameListener').mockReturnValue(detach);
  await client.call('stream.open', { kind: 'video', deviceId: target.video.deviceId, credits: 1 });
  expect(ensure).toHaveBeenCalledWith(target.video.deviceId, {}, true);
  const frame = listen.mock.calls[0][1];
  status.mockReturnValue({ active: true, state: 'live', currentDeviceId: 'another' });
  frame(Buffer.from('other'));
  expect(detach).toHaveBeenCalledOnce();
});

it('长文本输入中途被接管时只发松键报文，不再发后续按键', async () => {
  const { invite, server, admin } = await setup();
  const { client } = await invite();
  await client.call('bench.control', claim);
  const session = await server.manager.connect(device);
  const write = session.writeBytes.bind(session);
  const spy = vi.spyOn(session, 'writeBytes').mockImplementationOnce(async (data, signal) => {
    const n = await write(data, signal);
    await admin.call('bench.control', { ...claim, action: 'takeover' });
    return n;
  });
  await expect(client.call('computer.type', { target: target.id, text: 'test' })).rejects.toMatchObject({ code: 'RESOURCE_BUSY' });
  expect(spy).toHaveBeenCalledTimes(2);
  expect(spy.mock.calls[1][0].subarray(-9,-1)).toEqual(Buffer.alloc(8));
});

it('视觉快照按客户端隔离，模板不可越界，换帧或重名时不写 HID', async () => {
  const { invite, server, setFrame, dir } = await setup();
  const { client } = await invite();
  const viewer = await invite(['video.capture']);
  const scope = { target: target.id };
  const item = { name: 'Open settings', enabled: true, actionable: true,
    role: 'Text', score: 0.99, bounds: { x: 30, y: 40, width: 20, height: 10 } };
  const vision = vi.spyOn(await import('../../src/terminal/services/computer-perception.js'), 'readScreen')
    .mockResolvedValue({ elements: [item], truncated: false });
  await client.call('bench.control', claim);
  for (const params of [{ template: '../escape.png' }, { engine: 'uia' }, { windowId: '1' }])
    await expect(client.call('computer.snapshot', { ...scope, ...params })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  const snapshot = () => client.call<{ elements: { ref: string }[] }>('computer.snapshot', scope);
  const { ref } = (await snapshot()).elements[0];
  const readonly = await viewer.client.call<{ elements: { ref: string }[] }>('computer.snapshot', scope);
  await expect(viewer.client.call('computer.click', { ...scope, ref })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(client.call('computer.click', { ...scope, ref: readonly.elements[0].ref })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  const path = join(dir, 'new-frame.png');
  await writeFile(path, Buffer.concat([await readFile('build/icon.png'), Buffer.from('new')]));
  await setFrame(path);
  await expect(client.call('computer.click', { ...scope, ref })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  vision.mockResolvedValueOnce({ elements: [item, item], truncated: false });
  await snapshot();
  await expect(client.call('computer.click', { ...scope, text: 'Open settings' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(server.manager.getSession(device.port)).toBeUndefined();
  await snapshot();
  await expect(client.call('computer.click', { ...scope, text: 'OpenSettings' })).resolves.toMatchObject({ applied: true });
  await expect(client.call('computer.click', { ...scope, text: 'OpenSettings' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
});

it('受限批处理首个失败停止并给出进度，拒绝混合选择器和只读授权执行', async () => {
  const { invite, server } = await setup();
  const { client } = await invite();
  const scope = { target: target.id };
  const steps = [{ op: 'wait', text: 'OK' }, { op: 'click', text: 'missing' }, { op: 'wait', text: 'OK' }, { op: 'click', text: 'OK' }];
  vi.spyOn(await import('../../src/terminal/services/computer-perception.js'), 'readScreen')
    .mockResolvedValue({ elements: [{ name: 'OK', role: 'Text', enabled: true, actionable: true,
      bounds: { x: 30, y: 40, width: 20, height: 10 } }], truncated: false });
  const viewer = await invite(['video.capture', 'video.stream']);
  await expect(viewer.client.call('computer.batch', { ...scope, steps })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await client.call('bench.control', claim);
  await expect(client.call('computer.batch', { ...scope, steps })).resolves.toEqual({
    engine: 'maa', completed: 1, stopped: true, reason: 'INVALID_ARGUMENT',
  });
  await expect(client.call('computer.batch', { ...scope, steps: [steps[3], steps[3]] }))
    .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(client.call('computer.batch', { ...scope, steps: [{ ...steps[0], target: 'host' }] }))
    .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(client.call('computer.wait', { ...scope, timeoutMs: 100, text: 'missing' })).resolves.toMatchObject({ matched: false });
  for (const params of [{ x: 1, text: 'OK' }, { text: 'OK', button: 'right' }, { x: 0, y: 0 }, {}])
    await expect(client.call('computer.click', { ...scope, ...params })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(server.manager.getSession(device.port)).toBeUndefined();
});
