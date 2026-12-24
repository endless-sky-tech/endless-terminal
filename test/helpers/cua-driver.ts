import { vi } from 'vitest';
import * as perception from '../../src/terminal/services/computer-perception.js';

// 仅模拟 SDK 边界，不创建原生驱动，也不连接用户桌面。
export function mockCuaDriver(pid: number, windowId: string, screenshotWidth: number, screenshotHeight: number) {
  class Window { constructor(readonly inner: object) {} }
  class Coordinates { constructor(readonly inner: object) {} }
  const record = { new: (input: object) => input };
  const sdk = {
    ActionTarget: { Window }, ClickPosition: { Coordinates }, ClickButton: { Left: 0, Right: 1, Middle: 2 },
    InputDeliveryMode: { Background: 0 }, ActionDeliveryMode: { Foreground: 1 },
    ActionEffect: { Confirmed: 0, Refused: 4 }, ActionRoute: { GlobalInput: 2 },
    ScrollDirection: { Up: 0, Down: 1 }, ScrollBy: { Line: 0 },
    GetWindowStateInput: record, ClickInput: record, TypeTextInput: record, HotkeyInput: record,
    PressKeyInput: record, DragInput: record, ScrollInput: record, DriverError: { Tool: { instanceOf: () => false } },
  };
  const state = { pid, windowId: BigInt(windowId), screenshotWidth, screenshotHeight };
  const tool = () => vi.fn().mockResolvedValue({ isError: false });
  const driver = {
    getWindowState: vi.fn().mockResolvedValue(state),
    click: vi.fn().mockResolvedValue({ effect: 0 }), pressKey: tool(), hotkey: tool(), typeText: tool(),
    scroll: tool(), drag: tool(), shutdown: vi.fn().mockResolvedValue(undefined),
  };
  const open = vi.spyOn(perception, 'openCuaDriver').mockResolvedValue(
    { sdk, driver } as unknown as Awaited<ReturnType<typeof perception.openCuaDriver>>);
  return { driver, open, state };
}
