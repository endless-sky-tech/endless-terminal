export type MouseButton = 'left' | 'right' | 'middle';
export type KeyboardModifier =
  | 'ctrl'
  | 'shift'
  | 'alt'
  | 'meta'
  | 'rightCtrl'
  | 'rightShift'
  | 'rightAlt'
  | 'rightMeta';

export interface KeyStroke {
  modifier: number;
  keyCode: number;
}

export interface KeyReport {
  modifier: number;
  keyCodes: number[];
}

const FRAME_HEAD = [0x57, 0xAB, 0x00] as const;
const CMD_KEYBOARD = 0x02;
const CMD_MOUSE_ABSOLUTE = 0x04;
const CMD_MOUSE_RELATIVE = 0x05;
const ABSOLUTE_MOUSE_MAX = 4096;

const mouseButtons: Record<MouseButton, number> = {
  left: 0x01,
  right: 0x02,
  middle: 0x04,
};

const modifiers: Record<KeyboardModifier, number> = {
  ctrl: 0x01,
  shift: 0x02,
  alt: 0x04,
  meta: 0x08,
  rightCtrl: 0x10,
  rightShift: 0x20,
  rightAlt: 0x40,
  rightMeta: 0x80,
};

const namedKeys: Record<string, number> = {
  enter: 0x28,
  return: 0x28,
  escape: 0x29,
  esc: 0x29,
  backspace: 0x2A,
  tab: 0x2B,
  space: 0x2C,
  capslock: 0x39,
  f1: 0x3A,
  f2: 0x3B,
  f3: 0x3C,
  f4: 0x3D,
  f5: 0x3E,
  f6: 0x3F,
  f7: 0x40,
  f8: 0x41,
  f9: 0x42,
  f10: 0x43,
  f11: 0x44,
  f12: 0x45,
  printscreen: 0x46,
  scrolllock: 0x47,
  pause: 0x48,
  insert: 0x49,
  home: 0x4A,
  pageup: 0x4B,
  delete: 0x4C,
  del: 0x4C,
  end: 0x4D,
  pagedown: 0x4E,
  arrowright: 0x4F,
  right: 0x4F,
  arrowleft: 0x50,
  left: 0x50,
  arrowdown: 0x51,
  down: 0x51,
  arrowup: 0x52,
  up: 0x52,
};

const shiftedChars: Record<string, string> = {
  '!': '1',
  '@': '2',
  '#': '3',
  '$': '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
  '_': '-',
  '+': '=',
  '{': '[',
  '}': ']',
  '|': '\\',
  ':': ';',
  '"': "'",
  '~': '`',
  '<': ',',
  '>': '.',
  '?': '/',
};

const unshiftedChars: Record<string, number> = {
  '1': 0x1E,
  '2': 0x1F,
  '3': 0x20,
  '4': 0x21,
  '5': 0x22,
  '6': 0x23,
  '7': 0x24,
  '8': 0x25,
  '9': 0x26,
  '0': 0x27,
  '\n': 0x28,
  '\r': 0x28,
  '\b': 0x2A,
  '\t': 0x2B,
  ' ': 0x2C,
  '-': 0x2D,
  '=': 0x2E,
  '[': 0x2F,
  ']': 0x30,
  '\\': 0x31,
  ';': 0x33,
  "'": 0x34,
  '`': 0x35,
  ',': 0x36,
  '.': 0x37,
  '/': 0x38,
};

export function createCh9329Packet(command: number, data: number[]): Buffer {
  const body = [...FRAME_HEAD, command & 0xFF, data.length & 0xFF, ...data.map(toByte)];
  const checksum = body.reduce((sum, byte) => (sum + byte) & 0xFF, 0);
  return Buffer.from([...body, checksum]);
}

export function createMouseMovePacket(input: {
  dx?: number;
  dy?: number;
  wheel?: number;
  buttons?: number;
}): Buffer {
  return createCh9329Packet(CMD_MOUSE_RELATIVE, [
    0x01,
    toByte(input.buttons ?? 0),
    toInt8Byte(input.dx ?? 0),
    toInt8Byte(input.dy ?? 0),
    toInt8Byte(input.wheel ?? 0),
  ]);
}

export function createMouseAbsolutePacket(input: {
  x: number;
  y: number;
  wheel?: number;
  buttons?: number;
}): Buffer {
  const x = toAbsoluteCoordinate(input.x, 'x');
  const y = toAbsoluteCoordinate(input.y, 'y');
  return createCh9329Packet(CMD_MOUSE_ABSOLUTE, [
    0x02,
    toByte(input.buttons ?? 0),
    x & 0xFF,
    (x >> 8) & 0xFF,
    y & 0xFF,
    (y >> 8) & 0xFF,
    toInt8Byte(input.wheel ?? 0),
  ]);
}

export function createMouseButtonPacket(button: MouseButton, pressed: boolean): Buffer {
  return createMouseMovePacket({ buttons: pressed ? mouseButtons[button] : 0 });
}

export function mouseButtonMask(button: MouseButton): number {
  return mouseButtons[button];
}

export function scaleMouseAbsoluteCoordinate(
  coordinate: number,
  screenSize: number,
  absoluteSize = ABSOLUTE_MOUSE_MAX,
): number {
  if (!Number.isFinite(coordinate) || coordinate < 0) {
    throw new Error(`coordinate must be a non-negative number: ${coordinate}`);
  }
  if (!Number.isFinite(screenSize) || screenSize <= 0) {
    throw new Error(`screenSize must be a positive number: ${screenSize}`);
  }
  if (!Number.isFinite(absoluteSize) || absoluteSize <= 0 || absoluteSize > ABSOLUTE_MOUSE_MAX) {
    throw new Error(`absoluteSize must be a positive number up to ${ABSOLUTE_MOUSE_MAX}: ${absoluteSize}`);
  }
  return Math.max(0, Math.min(ABSOLUTE_MOUSE_MAX, Math.round((coordinate * absoluteSize) / screenSize)));
}

export function createKeyboardPacket(stroke?: KeyStroke | KeyReport): Buffer {
  const report = normalizeKeyReport(stroke);
  return createCh9329Packet(CMD_KEYBOARD, [
    report.modifier,
    0x00,
    ...padKeyCodes(report.keyCodes),
  ]);
}

export function resolveKeyStroke(
  key: string,
  modifierNames: KeyboardModifier[] = [],
): KeyStroke {
  const explicitModifier = modifierNames.reduce(
    (value, modifier) => value | modifiers[modifier],
    0,
  );
  const charStroke = resolveCharStroke(key);
  if (charStroke) {
    return {
      modifier: charStroke.modifier | explicitModifier,
      keyCode: charStroke.keyCode,
    };
  }

  const normalized = key.toLowerCase().replace(/[\s_-]/g, '');
  const keyCode = namedKeys[normalized];
  if (keyCode === undefined) {
    throw new Error(`Unsupported key: ${key}`);
  }

  return {
    modifier: explicitModifier,
    keyCode,
  };
}

export function resolveTextStrokes(text: string): KeyStroke[] {
  return Array.from(text, (char) => resolveKeyStroke(char));
}

export function resolveKeyCombo(keys: string[]): KeyReport {
  if (keys.length === 0) {
    throw new Error('keys must contain at least one key');
  }

  let modifier = 0;
  const keyCodes: number[] = [];

  for (const key of keys) {
    const modifierValue = resolveModifierName(key);
    if (modifierValue !== undefined) {
      modifier |= modifierValue;
      continue;
    }

    const stroke = resolveKeyStroke(key);
    modifier |= stroke.modifier;
    if (keyCodes.length >= 6) {
      throw new Error('CH9329 keyboard reports support at most 6 non-modifier keys');
    }
    keyCodes.push(stroke.keyCode);
  }

  if (modifier === 0 && keyCodes.length === 0) {
    throw new Error('keys must include at least one modifier or key');
  }

  return { modifier, keyCodes };
}

export function packetToHex(packet: Buffer): string {
  return Array.from(packet, (byte) => byte.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}

function normalizeKeyReport(stroke?: KeyStroke | KeyReport): KeyReport {
  if (!stroke) {
    return { modifier: 0x00, keyCodes: [] };
  }
  if ('keyCodes' in stroke) {
    return {
      modifier: stroke.modifier,
      keyCodes: stroke.keyCodes,
    };
  }
  return {
    modifier: stroke.modifier,
    keyCodes: [stroke.keyCode],
  };
}

function padKeyCodes(keyCodes: number[]): number[] {
  return [...keyCodes.slice(0, 6), ...Array(Math.max(0, 6 - keyCodes.length)).fill(0x00)];
}

function resolveModifierName(key: string): number | undefined {
  const normalized = key.toLowerCase().replace(/[\s_-]/g, '');
  switch (normalized) {
    case 'ctrl':
    case 'control':
    case 'leftctrl':
    case 'leftcontrol':
      return modifiers.ctrl;
    case 'shift':
    case 'leftshift':
      return modifiers.shift;
    case 'alt':
    case 'option':
    case 'leftalt':
    case 'leftoption':
      return modifiers.alt;
    case 'meta':
    case 'cmd':
    case 'command':
    case 'win':
    case 'windows':
    case 'super':
    case 'leftmeta':
      return modifiers.meta;
    case 'rightctrl':
    case 'rightcontrol':
      return modifiers.rightCtrl;
    case 'rightshift':
      return modifiers.rightShift;
    case 'rightalt':
    case 'rightoption':
      return modifiers.rightAlt;
    case 'rightmeta':
    case 'rightcmd':
    case 'rightcommand':
    case 'rightwin':
    case 'rightwindows':
      return modifiers.rightMeta;
    default:
      return undefined;
  }
}

function resolveCharStroke(key: string): KeyStroke | undefined {
  if (key.length !== 1) return undefined;

  if (key >= 'a' && key <= 'z') {
    return { modifier: 0x00, keyCode: 0x04 + key.charCodeAt(0) - 'a'.charCodeAt(0) };
  }

  if (key >= 'A' && key <= 'Z') {
    return { modifier: modifiers.shift, keyCode: 0x04 + key.charCodeAt(0) - 'A'.charCodeAt(0) };
  }

  const shiftedBase = shiftedChars[key];
  if (shiftedBase) {
    return {
      modifier: modifiers.shift,
      keyCode: unshiftedChars[shiftedBase],
    };
  }

  const keyCode = unshiftedChars[key];
  if (keyCode !== undefined) {
    return { modifier: 0x00, keyCode };
  }

  return undefined;
}

function toByte(value: number): number {
  return value & 0xFF;
}

function toInt8Byte(value: number): number {
  if (!Number.isInteger(value) || value < -127 || value > 127) {
    throw new Error(`Value must be an integer between -127 and 127: ${value}`);
  }
  return value < 0 ? 0x100 + value : value;
}

function toAbsoluteCoordinate(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > ABSOLUTE_MOUSE_MAX) {
    throw new Error(`${name} must be an integer between 0 and ${ABSOLUTE_MOUSE_MAX}: ${value}`);
  }
  return value;
}
