import { DeviceError } from '../../common/device/protocol.js';
import type { AppConfigStore, HidDeviceConfig } from '../config/store.js';
import {
  createKeyboardPacket,
  createMouseAbsolutePacket,
  createMouseButtonPacket,
  createMouseMovePacket,
  packetToHex,
  resolveKeyCombo,
  resolveKeyStroke,
  resolveTextStrokes,
  scaleMouseAbsoluteCoordinate,
  type KeyboardModifier,
  type MouseButton,
} from '../hid/ch9329.js';
import { getHidCalibrationStatus, runHidCalibration } from '../hid/calibration-service.js';
import type { SerialManager } from '../serial/manager.js';
import type { SerialSession } from '../serial/session.js';
import type { VideoManager } from '../video/manager.js';

const DEFAULT_MOUSE_SCREEN_WIDTH = 1920;
const DEFAULT_MOUSE_SCREEN_HEIGHT = 1080;
const DEFAULT_MOUSE_TOLERANCE = 8;
const DEFAULT_MOUSE_MOVE_SETTLE_MS = 50;

interface MousePosition {
  x: number;
  y: number;
}

interface MouseCoordinateSource {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MouseAbsoluteDimensions {
  width: number;
  height: number;
}

/**
 * CH9329 键鼠是服务端配置的全局能力：调用方不能传入 port 绕过 HID 配置，
 * 帧格式和绝对坐标范围以厂商发布的 CH9329 芯片串口通信协议 V1.0 为准。
 */
export class HidService {
  constructor(
    private readonly manager: SerialManager,
    private readonly configStore: AppConfigStore,
    private readonly video: VideoManager | undefined,
  ) {}

  async getConfig(): Promise<{ hid: Awaited<ReturnType<AppConfigStore['readHidConfig']>> }> {
    return { hid: await this.configStore.readHidConfig() };
  }

  async setConfig(hid: { keyboard: HidDeviceConfig; mouse: HidDeviceConfig }): Promise<{ hid: Awaited<ReturnType<AppConfigStore['writeHidConfig']>>['hid'] }> {
    return { hid: (await this.configStore.writeHidConfig(hid)).hid };
  }

  async keyboardPress(params: { key: string; modifiers?: KeyboardModifier[]; holdMs?: number }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    throwIfAborted(signal);
    const hid = await this.hidSession('keyboard');
    const stroke = resolveKeyStroke(params.key, params.modifiers);
    const downPacket = createKeyboardPacket(stroke);
    const upPacket = createKeyboardPacket();
    let bytesWritten = await hid.session.writeBytes(downPacket);
    const delay = params.holdMs ?? 20;
    try { if (delay > 0) await sleep(delay, signal); }
    finally { bytesWritten += await hid.session.writeBytes(upPacket); }
    throwIfAborted(signal);
    return {
      port: hid.config.port,
      action: 'keyboard_press',
      key: params.key,
      modifiers: params.modifiers ?? [],
      bytesWritten,
      packetsWritten: 2,
      packets: [packetToHex(downPacket), packetToHex(upPacket)],
      status: 'ok',
    };
  }

  async keyboardCombo(params: { keys: string[]; holdMs?: number }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    throwIfAborted(signal);
    const hid = await this.hidSession('keyboard');
    const report = resolveKeyCombo(params.keys);
    const downPacket = createKeyboardPacket(report);
    const upPacket = createKeyboardPacket();
    let bytesWritten = await hid.session.writeBytes(downPacket);
    const delay = params.holdMs ?? 20;
    try { if (delay > 0) await sleep(delay, signal); }
    finally { bytesWritten += await hid.session.writeBytes(upPacket); }
    throwIfAborted(signal);
    return {
      port: hid.config.port,
      action: 'key_combo',
      keys: params.keys,
      bytesWritten,
      packetsWritten: 2,
      packets: [packetToHex(downPacket), packetToHex(upPacket)],
      status: 'ok',
    };
  }

  async keyboardType(params: { text: string; intervalMs?: number }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const hid = await this.hidSession('keyboard');
    const strokes = resolveTextStrokes(params.text);
    const releasePacket = createKeyboardPacket();
    const packets: string[] = [];
    const delay = params.intervalMs ?? 5;
    let bytesWritten = 0;

    for (let index = 0; index < strokes.length; index++) {
      throwIfAborted(signal);
      const downPacket = createKeyboardPacket(strokes[index]);
      bytesWritten += await hid.session.writeBytes(downPacket);
      packets.push(packetToHex(downPacket));
      bytesWritten += await hid.session.writeBytes(releasePacket);
      packets.push(packetToHex(releasePacket));
      if (delay > 0 && index < strokes.length - 1) await sleep(delay, signal);
    }

    return {
      port: hid.config.port,
      action: 'keyboard_type',
      characters: strokes.length,
      packetsWritten: packets.length,
      bytesWritten,
      packets,
      status: 'ok',
    };
  }

  async mouseMove(params: { dx?: number; dy?: number; wheel?: number }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    throwIfAborted(signal);
    const hid = await this.hidSession('mouse');
    const packet = createMouseMovePacket(params);
    const bytesWritten = await hid.session.writeBytes(packet);
    return {
      port: hid.config.port,
      action: 'mouse_move',
      dx: params.dx ?? 0,
      dy: params.dy ?? 0,
      wheel: params.wheel ?? 0,
      bytesWritten,
      packet: packetToHex(packet),
      status: 'ok',
    };
  }

  async mouseClick(params: { button?: MouseButton; clicks?: number; delayMs?: number }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const hid = await this.hidSession('mouse');
    const button = params.button ?? 'left';
    const count = params.clicks ?? 1;
    const delay = params.delayMs ?? 30;
    const downPacket = createMouseButtonPacket(button, true);
    const upPacket = createMouseButtonPacket(button, false);
    const packets: string[] = [];
    let bytesWritten = 0;

    for (let index = 0; index < count; index++) {
      throwIfAborted(signal);
      bytesWritten += await hid.session.writeBytes(downPacket);
      packets.push(packetToHex(downPacket));
      try { if (delay > 0) await sleep(delay, signal); }
      finally {
        bytesWritten += await hid.session.writeBytes(upPacket);
        packets.push(packetToHex(upPacket));
      }
      if (delay > 0 && index < count - 1) await sleep(delay, signal);
    }

    return {
      port: hid.config.port,
      action: 'mouse_click',
      button,
      clicks: count,
      packetsWritten: packets.length,
      bytesWritten,
      packets,
      status: 'ok',
    };
  }

  async mouseMoveTo(params: MousePointParams, signal?: AbortSignal): Promise<Record<string, unknown>> {
    throwIfAborted(signal);
    const hid = await this.hidSession('mouse');
    const screen = { width: params.width ?? DEFAULT_MOUSE_SCREEN_WIDTH, height: params.height ?? DEFAULT_MOUSE_SCREEN_HEIGHT };
    return moveMouseToAbsolute({
      session: hid.session,
      port: hid.config.port,
      target: { x: params.x, y: params.y },
      screen,
      source: resolveMouseCoordinateSource(screen, params),
      absoluteDimensions: resolveMouseAbsoluteDimensions(hid.config, params),
      tolerance: params.tolerance ?? DEFAULT_MOUSE_TOLERANCE,
      signal,
    });
  }

  async mouseClickAt(params: MousePointParams & { button?: MouseButton; clicks?: number; moveSettleMs?: number; clickDelayMs?: number }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    throwIfAborted(signal);
    const hid = await this.hidSession('mouse');
    const screen = { width: params.width ?? DEFAULT_MOUSE_SCREEN_WIDTH, height: params.height ?? DEFAULT_MOUSE_SCREEN_HEIGHT };
    const move = await moveMouseToAbsolute({
      session: hid.session,
      port: hid.config.port,
      target: { x: params.x, y: params.y },
      screen,
      source: resolveMouseCoordinateSource(screen, params),
      absoluteDimensions: resolveMouseAbsoluteDimensions(hid.config, params),
      tolerance: params.tolerance ?? DEFAULT_MOUSE_TOLERANCE,
      signal,
    });

    if (!move.hit || !move.finalEstimatedPosition || !move.absolutePosition) {
      return {
        port: hid.config.port,
        action: 'mouse_click_at',
        move,
        clicked: false,
        hit: false,
        failureReason: move.failureReason ?? 'target_not_hit',
        status: 'failed',
      };
    }

    const settleDelay = params.moveSettleMs ?? DEFAULT_MOUSE_MOVE_SETTLE_MS;
    if (settleDelay > 0) await sleep(settleDelay, signal);

    const click = await sendMouseClickAtCurrentPosition(hid.session, {
      position: move.finalEstimatedPosition,
      absolutePosition: move.absolutePosition,
      button: params.button ?? 'left',
      clicks: params.clicks ?? 1,
      delayMs: params.clickDelayMs ?? 30,
      moveSettleMs: settleDelay,
    }, signal);

    return {
      port: hid.config.port,
      action: 'mouse_click_at',
      move,
      target: move.target,
      source: move.source,
      inputCoordinateSpace: move.inputCoordinateSpace,
      screenCoordinateSpace: move.screenCoordinateSpace,
      absoluteCoordinateSpace: move.absoluteCoordinateSpace,
      screenPosition: move.screenPosition,
      absoluteDimensions: move.absoluteDimensions,
      clicked: true,
      hit: true,
      ...click,
      status: 'ok',
    };
  }

  async calibrationStatus(): Promise<Record<string, unknown>> {
    return getHidCalibrationStatus(this.configStore);
  }

  async runCalibration(params: { videoDeviceId?: string; width?: number; height?: number; settleMs?: number }, actor: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.video) throw new DeviceError('UNAVAILABLE', '视频采集未配置。', 503);
    return runHidCalibration(this.manager, this.video, this.configStore, params, actor, signal);
  }

  private async hidSession(role: 'keyboard' | 'mouse'): Promise<{ session: SerialSession; config: HidDeviceConfig }> {
    const hid = await this.configStore.readHidConfig();
    const config = hid[role];
    if (!config.port) {
      throw new DeviceError('UNAVAILABLE', `HID ${role} 端口未配置，请在 Devices > HID Settings 中选择串口。`, 503);
    }
    return { session: await this.manager.connect({ port: config.port, baudRate: config.baudRate }), config };
  }
}

type MousePointParams = {
  x: number;
  y: number;
  width?: number;
  height?: number;
  sourceX?: number;
  sourceY?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  absoluteWidth?: number;
  absoluteHeight?: number;
  tolerance?: number;
};

async function moveMouseToAbsolute(input: {
  session: SerialSession;
  port: string;
  target: MousePosition;
  screen: { width: number; height: number };
  source: MouseCoordinateSource;
  absoluteDimensions: MouseAbsoluteDimensions;
  tolerance: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown> & { hit: boolean; finalEstimatedPosition?: MousePosition; absolutePosition?: MousePosition; failureReason?: string }> {
  const coordinateSpaces = describeMouseCoordinateSpaces(input.source, input.screen, input.absoluteDimensions);
  if (!isInsideCoordinateSource(input.target, input.source)) {
    return {
      port: input.port,
      action: 'mouse_move_to',
      target: input.target,
      screen: input.screen,
      source: input.source,
      ...coordinateSpaces,
      screenPosition: undefined,
      absoluteDimensions: input.absoluteDimensions,
      absolutePosition: undefined,
      finalEstimatedPosition: undefined,
      hit: false,
      trajectory: [],
      failureReason: 'target_out_of_source_bounds',
      status: 'failed',
    };
  }

  const screenPosition = mapSourcePositionToScreen(input.target, input.source, input.screen);
  const absolutePosition = toCh9329AbsolutePosition(screenPosition, input.screen, input.absoluteDimensions);
  const packet = createMouseAbsolutePacket({ x: absolutePosition.x, y: absolutePosition.y });
  throwIfAborted(input.signal);
  const bytesWritten = await input.session.writeBytes(packet);
  const finalEstimatedPosition = { ...screenPosition };

  return {
    port: input.port,
    action: 'mouse_move_to',
    target: input.target,
    screen: input.screen,
    source: input.source,
    ...coordinateSpaces,
    screenPosition,
    absoluteDimensions: input.absoluteDimensions,
    absolutePosition,
    finalEstimatedPosition,
    hit: true,
    tolerance: input.tolerance,
    confidence: 1,
    failureReason: undefined,
    trajectory: [{
      x: screenPosition.x,
      y: screenPosition.y,
      absoluteX: absolutePosition.x,
      absoluteY: absolutePosition.y,
      packet: packetToHex(packet),
      estimatedPosition: finalEstimatedPosition,
    }],
    packetsWritten: 1,
    bytesWritten,
    packet: packetToHex(packet),
    status: 'ok',
  };
}

function resolveMouseAbsoluteDimensions(config: HidDeviceConfig, input: { absoluteWidth?: number; absoluteHeight?: number }): MouseAbsoluteDimensions {
  return {
    width: input.absoluteWidth ?? config.absoluteWidth ?? 4096,
    height: input.absoluteHeight ?? config.absoluteHeight ?? 4096,
  };
}

function resolveMouseCoordinateSource(
  screen: { width: number; height: number },
  input: { sourceX?: number; sourceY?: number; sourceWidth?: number; sourceHeight?: number },
): MouseCoordinateSource {
  return {
    x: input.sourceX ?? 0,
    y: input.sourceY ?? 0,
    width: input.sourceWidth ?? screen.width,
    height: input.sourceHeight ?? screen.height,
  };
}

function describeMouseCoordinateSpaces(
  source: MouseCoordinateSource,
  screen: { width: number; height: number },
  absoluteDimensions: MouseAbsoluteDimensions,
) {
  const inputCoordinateSpace = (
    source.x === 0 &&
    source.y === 0 &&
    source.width === screen.width &&
    source.height === screen.height
  )
    ? `screen_${screen.width}x${screen.height}`
    : `source_${source.width}x${source.height}_offset_${source.x}_${source.y}`;

  return {
    inputCoordinateSpace,
    screenCoordinateSpace: `screen_${screen.width}x${screen.height}`,
    absoluteCoordinateSpace: `ch9329_absolute_${absoluteDimensions.width}x${absoluteDimensions.height}`,
  };
}

function mapSourcePositionToScreen(
  position: MousePosition,
  source: MouseCoordinateSource,
  screen: { width: number; height: number },
): MousePosition {
  return {
    x: ((position.x - source.x) * screen.width) / source.width,
    y: ((position.y - source.y) * screen.height) / source.height,
  };
}

function toCh9329AbsolutePosition(
  position: MousePosition,
  screen: { width: number; height: number },
  absoluteDimensions: MouseAbsoluteDimensions,
): MousePosition {
  return {
    x: scaleMouseAbsoluteCoordinate(position.x, screen.width, absoluteDimensions.width),
    y: scaleMouseAbsoluteCoordinate(position.y, screen.height, absoluteDimensions.height),
  };
}

async function sendMouseClickAtCurrentPosition(
  session: SerialSession,
  input: {
    position: MousePosition;
    absolutePosition: MousePosition;
    button: MouseButton;
    clicks: number;
    delayMs: number;
    moveSettleMs: number;
  },
  signal?: AbortSignal,
) {
  const packets: string[] = [];
  let bytesWritten = 0;

  for (let index = 0; index < input.clicks; index++) {
    throwIfAborted(signal);
    const downPacket = createMouseButtonPacket(input.button, true);
    const upPacket = createMouseButtonPacket(input.button, false);
    bytesWritten += await session.writeBytes(downPacket);
    packets.push(packetToHex(downPacket));
    try { if (input.delayMs > 0) await sleep(input.delayMs, signal); }
    finally {
      bytesWritten += await session.writeBytes(upPacket);
      packets.push(packetToHex(upPacket));
    }
    if (input.delayMs > 0 && index < input.clicks - 1) await sleep(input.delayMs, signal);
  }

  return {
    button: input.button,
    clicks: input.clicks,
    clickMode: 'relative',
    clickSent: true,
    clickVerified: false,
    clickDelayMs: input.delayMs,
    moveSettleMs: input.moveSettleMs,
    position: input.position,
    absolutePosition: input.absolutePosition,
    packetsWritten: packets.length,
    bytesWritten,
    packets,
  };
}

function isInsideCoordinateSource(position: MousePosition, source: MouseCoordinateSource): boolean {
  return (
    position.x >= source.x &&
    position.y >= source.y &&
    position.x < source.x + source.width &&
    position.y < source.y + source.height
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DeviceError('OPERATION_CANCELLED', 'HID operation cancelled.', 499);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new DeviceError('OPERATION_CANCELLED', 'HID operation cancelled.', 499));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
