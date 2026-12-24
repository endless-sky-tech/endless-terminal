import { setTimeout as pause } from 'node:timers/promises';
import type { TargetProfile } from '../../common/targets.js';
import type { PhysicalInput, ComputerOperation } from '../../common/device/computer.js';
import type { DesktopInputParams } from '../../common/device/desktop.js';
import { DeviceError } from '../../common/device/protocol.js';
import { createKeyboardPacket, createMouseAbsolutePacket, mouseButtonMask, resolveKeyStroke,
  resolveTextStrokes, scaleMouseAbsoluteCoordinate } from '../hid/ch9329.js';
import type { SerialSession } from '../serial/session.js';

const virtualKeys: Record<string, number> = {
  enter: 13, tab: 9, esc: 27, escape: 27, space: 32, backspace: 8, delete: 46, insert: 45,
  home: 36, end: 35, pageup: 33, pagedown: 34, left: 37, up: 38, right: 39, down: 40,
};

function virtualKey(key: string) {
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase().charCodeAt(0);
  if (/^f([1-9]|1[0-2])$/i.test(key)) return 111 + Number(key.slice(1));
  const name = key.toLowerCase().replace(/^arrow/, '');
  if (Object.hasOwn(virtualKeys, name)) return virtualKeys[name];
  throw new DeviceError('INVALID_ARGUMENT', '不支持该 Windows 按键，请用 type 输入文本。');
}

export function windowsKeyName(key: number) {
  if ((key >= 48 && key <= 57) || (key >= 65 && key <= 90)) return String.fromCharCode(key).toLowerCase();
  if (key >= 112 && key <= 123) return 'f' + (key - 111);
  const name = Object.keys(virtualKeys).find(name => virtualKeys[name] === key);
  if (!name) throw new DeviceError('INVALID_ARGUMENT', '不支持该后台按键。');
  return name;
}

export function hostAction(op: ComputerOperation, input: PhysicalInput): DesktopInputParams['action'] {
  if ('text' in input) return { kind: 'type', text: input.text, captureId: input.frameId };
  if ('key' in input) return { kind: 'key', key: virtualKey(input.key), modifiers: input.modifiers, captureId: input.frameId };
  if ('x' in input) {
    const point = { captureId: input.frameId, x: input.x, y: input.y };
    if ('ticks' in input) return { kind: 'scroll', ...point, ticks: input.ticks };
    if ('toX' in input) return { kind: 'drag', ...point, button: input.button, toX: input.toX, toY: input.toY };
    if (op === 'move') return { kind: 'move', ...point };
    return { kind: 'click', ...point, button: 'button' in input ? input.button : undefined };
  }
  throw new DeviceError('INVALID_ARGUMENT', '无效的桌面动作。');
}

// 在第一条写入前校验整段文本和两个端点。释放报文不受请求取消影响。
export async function sendBoardInput(op: ComputerOperation, input: PhysicalInput, session: SerialSession,
  target: TargetProfile, frame: { width: number; height: number } | undefined,
  signal: AbortSignal, guard: () => void) {
  const write = async (packet: Buffer) => {
    signal.throwIfAborted();
    guard();
    await session.writeBytes(packet, signal);
  };
  if ('text' in input || 'key' in input) {
    let strokes;
    try { strokes = 'key' in input ? [resolveKeyStroke(input.key, input.modifiers)] : resolveTextStrokes(input.text); }
    catch { throw new DeviceError('INVALID_ARGUMENT', 'CH9329 不支持该按键或字符，文本使用美式键盘 ASCII。'); }
    for (const stroke of strokes) {
      signal.throwIfAborted();
      guard();
      try {
        await write(createKeyboardPacket(stroke));
        await pause(20, undefined, { signal });
      } finally { await session.writeBytes(createKeyboardPacket()); }
    }
    return;
  }
  if (!frame || !('x' in input)) throw new DeviceError('INVALID_ARGUMENT', '鼠标操作需要截图。');
  const mouse = target.hid!.mouse;
  const area = target.video?.activeArea ?? { x: 0, y: 0, ...frame };
  const point = (x: number, y: number) => {
    if (area.x + area.width > frame.width || area.y + area.height > frame.height ||
        x < area.x || y < area.y || x >= area.x + area.width || y >= area.y + area.height)
      throw new DeviceError('INVALID_ARGUMENT', '坐标或有效画面区域越界，请重新核对截图和校准。');
    return { x: scaleMouseAbsoluteCoordinate(x - area.x, area.width, mouse.absoluteWidth),
      y: scaleMouseAbsoluteCoordinate(y - area.y, area.height, mouse.absoluteHeight) };
  };
  const from = point(input.x, input.y);
  const to = 'toX' in input ? point(input.toX, input.toY) : from;
  await write(createMouseAbsolutePacket({ ...from, wheel: 'ticks' in input ? input.ticks : 0 }));
  if (op !== 'click' && op !== 'drag') return;
  const buttons = mouseButtonMask(('button' in input && input.button) || 'left');
  let last = from;
  try {
    await write(createMouseAbsolutePacket({ ...from, buttons }));
    const steps = op === 'click' ? 1 : 10;
    for (let i = 1; i <= steps; i++) {
      await pause(20, undefined, { signal });
      if (steps === 1) break;
      const next = { x: Math.round(from.x + (to.x - from.x) * i / steps), y: Math.round(from.y + (to.y - from.y) * i / steps) };
      await write(createMouseAbsolutePacket({ ...next, buttons }));
      last = next;
    }
  } finally { await session.writeBytes(createMouseAbsolutePacket(last)); }
}
