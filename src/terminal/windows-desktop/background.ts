import type { ActionResult, ToolResult } from '@trycua/cua-driver';
import type { DesktopImage, DesktopInputParams } from '../../common/device/desktop.js';
import { DeviceError } from '../../common/device/protocol.js';
import { windowsKeyName } from '../services/computer-input.js';
import { backgroundEffect, closeCuaDriver, openCuaDriver } from '../services/computer-perception.js';

type Action = DesktopInputParams['action'];
type BackgroundAction = Extract<Action, { kind: 'click' | 'drag' | 'scroll' | 'key' | 'type' }>;

// 仅透传已知拒绝码。驱动的原始错误可能包含用户输入和窗口内容。
function rejected(code?: string) {
  if (code && ['background_unavailable', 'background_occluded', 'background_uipi_blocked'].includes(code))
    throw new DeviceError('UNAVAILABLE', 'Cua Driver 拒绝此窗口的后台操作。', 503, { reason: code });
}

// Terminal 的图像可以裁剪、缩小，原点是 DWM 窗口边界。Cua 0.76.7 原尺寸图像可能每边内缩一像素。
function windowPoint(image: DesktopImage, width: number, height: number, x: number, y: number) {
  const { bounds, windowBounds } = image;
  const inset = (windowBounds.width - width) / 2;
  if ((inset !== 0 && inset !== 1) || windowBounds.height - height !== 2 * inset)
    throw new DeviceError('RESOURCE_BUSY', '驱动截图与窗口尺寸不一致，请重新截图。');
  const px = bounds.x - windowBounds.x - inset + Math.floor((x + 0.5) * bounds.width / image.width);
  const py = bounds.y - windowBounds.y - inset + Math.floor((y + 0.5) * bounds.height / image.height);
  if (px < 0 || py < 0 || px >= width || py >= height)
    throw new DeviceError('INVALID_ARGUMENT', '坐标不在后台窗口截图内。');
  return { x: px, y: py };
}

// 输入前由调用者复核 Windows 窗口和帧。所有调用限定同一进程、窗口和驱动实例，禁止重发。
export async function backgroundInput(image: DesktopImage, action: BackgroundAction,
  consume: () => Promise<void>, signal: AbortSignal) {
  if (!image.target) throw new DeviceError('INVALID_ARGUMENT', '缺少窗口身份，请重新截图。');
  const identity = { pid: image.target.processId, windowId: BigInt(image.windowId) };
  const { sdk, driver } = await openCuaDriver();
  let dispatched = false;
  try {
    const pointer = 'x' in action;
    const state = await driver.getWindowState(sdk.GetWindowStateInput.new({
      ...identity, includeScreenshot: pointer, includeAccessibilityTree: !pointer, maxElements: 1, maxImageDimension: 0,
    }), { signal });
    if (state.pid !== identity.pid || state.windowId !== identity.windowId)
      throw new DeviceError('RESOURCE_BUSY', '驱动窗口身份已改变，请重新截图。');
    const target = new sdk.ActionTarget.Window(identity);
    const deliveryMode = sdk.InputDeliveryMode.Background;
    const button = (name?: string) => name === 'right' ? sdk.ClickButton.Right
      : name === 'middle' ? sdk.ClickButton.Middle : sdk.ClickButton.Left;
    const point = (x: number, y: number) => {
      if (!state.screenshotWidth || !state.screenshotHeight || state.screenshotFrameValid === false)
        throw new DeviceError('UNAVAILABLE', 'Cua Driver 未取得有效窗口截图。');
      return windowPoint(image, state.screenshotWidth, state.screenshotHeight, x, y);
    };

    // 此版本的 TypeText、PressKey、Hotkey 和 Drag 没有 deliveryMode 参数，Windows 窗口目标默认后台。
    let send: () => Promise<ActionResult | ToolResult>;
    switch (action.kind) {
      case 'click': {
        const position = new sdk.ClickPosition.Coordinates(point(action.x, action.y));
        send = () => driver.click(sdk.ClickInput.new({ target, position, deliveryMode, button: button(action.button) }), { signal });
        break;
      }
      case 'scroll': {
        const coords = point(action.x, action.y);
        const direction = action.ticks > 0 ? sdk.ScrollDirection.Up : sdk.ScrollDirection.Down;
        send = () => driver.scroll(sdk.ScrollInput.new({ target, ...coords, deliveryMode, direction,
          amount: BigInt(Math.abs(action.ticks)), by: sdk.ScrollBy.Line }), { signal });
        break;
      }
      case 'drag': {
        const from = point(action.x, action.y), to = point(action.toX, action.toY);
        send = () => driver.drag(sdk.DragInput.new({ target, fromX: from.x, fromY: from.y,
          toX: to.x, toY: to.y, button: button(action.button) }), { signal });
        break;
      }
      case 'type':
        send = () => driver.typeText(sdk.TypeTextInput.new({ target, text: action.text }), { signal });
        break;
      case 'key': {
        const key = windowsKeyName(action.key);
        const modifiers = [...new Set(action.modifiers)];
        send = modifiers.length
          ? () => driver.hotkey(sdk.HotkeyInput.new({ target, keys: [...modifiers, key] }), { signal })
          : () => driver.pressKey(sdk.PressKeyInput.new({ target, key }), { signal });
        break;
      }
    }
    await consume();
    signal.throwIfAborted();
    dispatched = true;
    const result = await send();
    if ('isError' in result && result.isError) {
      rejected(result.errorCode);
      throw new DeviceError('UNAVAILABLE', 'Cua Driver 后台输入失败，请读回核对，勿重试。');
    }
    return backgroundEffect(sdk, 'isError' in result ? result.action : result);
  } catch (error) {
    if (error instanceof DeviceError) throw error;
    if (sdk.DriverError.Tool.instanceOf(error)) rejected(error.inner.errorCode);
    throw new DeviceError('UNAVAILABLE', dispatched ? '后台输入状态未知，请读回核对，勿重试。' : '无法读取后台窗口。');
  } finally {
    await closeCuaDriver(driver);
  }
}
