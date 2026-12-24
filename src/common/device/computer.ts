import { z } from 'zod';
import { desktopCaptureResult, desktopInputResult, inputDelivery } from './desktop.js';
import type { DeviceMethodSpec } from './methods.js';

const target = z.union([z.literal('host'), z.uuid()]);
const pixel = z.number().int().min(0).max(16383);
const action = { target, delivery: inputDelivery, afterCapture: z.boolean().optional() };
const validDelivery = (p: { target: string; delivery?: string }) => p.target === 'host' || !p.delivery;
const pointer = { ...action, frameId: z.uuid(), x: pixel, y: pixel };
const keyboard = { ...action, frameId: z.uuid().optional() };
const button = z.enum(['left', 'right', 'middle']).optional();
const label = z.string().trim().min(1).max(256);
const ref = z.string().regex(/^e[0-9a-f]{16}-\d{1,3}$/);
const scope = { target, windowId: z.string().regex(/^[1-9]\d{0,19}$/).optional(),
  engine: z.enum(['uia', 'cua', 'maa']).optional(),
  template: z.string().regex(/^[a-zA-Z0-9_-]{1,64}\.png$/).optional() };
const snapshotParams = z.strictObject(scope);
export type Scope = z.infer<typeof snapshotParams>;
const validScope = (p: Scope) => p.target === 'host'
  ? p.engine !== 'maa' && !p.template : !p.windowId && (!p.engine || p.engine === 'maa');
const timeoutMs = z.number().int().min(100).max(30000).optional();
const coordinateClick = z.strictObject({ ...pointer, button });
export const computerParams = {
  list: z.strictObject({}),
  capture: z.strictObject({ target, windowId: z.string().regex(/^[1-9]\d{0,19}$/).optional() }),
  snapshot: snapshotParams.refine(validScope),
  batch: z.strictObject({ target, windowId: scope.windowId, engine: scope.engine, steps: z.array(z.strictObject({
    op: z.enum(['wait', 'click']), text: label,
  })).min(1).max(8) }).refine(p => validScope(p) &&
    p.steps.every((step, i) => step.op !== 'click' || p.steps[i - 1]?.op !== 'click')),
  wait: z.strictObject({ ...scope, text: label.optional(), frameId: z.uuid().optional(),
    region: z.strictObject({ x: pixel, y: pixel, w: pixel.min(1), h: pixel.min(1) }).optional(),
    timeoutMs }).refine(p => validScope(p) && (p.frameId
    ? p.target !== 'host' && !p.text && !p.engine && !p.template
    : !p.region && Boolean(p.text) !== Boolean(p.template))),
  click: z.strictObject({ ...action, button, frameId: z.uuid().optional(), x: pixel.optional(), y: pixel.optional(),
    ref: ref.optional(), text: label.optional() }).refine(validDelivery).refine(p => p.text || p.ref
    ? !p.delivery && Boolean(p.text) !== Boolean(p.ref) && !p.frameId && p.x === undefined && p.y === undefined && !p.button
    : !!p.frameId && p.x !== undefined && p.y !== undefined),
  move: z.strictObject(pointer).refine(validDelivery),
  drag: z.strictObject({ ...pointer, button, toX: pixel, toY: pixel }).refine(validDelivery),
  scroll: z.strictObject({ ...pointer, ticks: z.number().int().min(-20).max(20).refine(value => value !== 0) }).refine(validDelivery),
  key: z.strictObject({ ...keyboard, key: z.string().min(1).max(32),
    modifiers: z.array(z.enum(['ctrl', 'shift', 'alt', 'meta'])).max(4).optional() }).refine(validDelivery),
  type: z.strictObject({ ...keyboard, text: z.string().min(1).max(512) }).refine(validDelivery),
};
export type ComputerOperation = keyof typeof computerParams;
export type ComputerInput = z.infer<(typeof computerParams)[Exclude<ComputerOperation, 'list'>]>;
export type PhysicalInput = z.infer<typeof coordinateClick | (typeof computerParams)['move'|'drag'|'key'|'type'|'scroll']>;
const snapshot = z.strictObject({
  engine: scope.engine.unwrap(), windowId: scope.windowId, truncated: z.boolean(),
  elements: z.array(z.strictObject({
    ref, name: z.string(), role: z.string(), enabled: z.boolean(), actionable: z.boolean(),
    bounds: z.strictObject({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }).optional(),
    score: z.number().min(0).max(1).optional(),
  })).max(150),
});
export type Snapshot = z.infer<typeof snapshot>;
export const boardFrame = z.strictObject({
  captureId: z.uuid(), target: z.uuid(), deviceId: z.string(), frameTimestamp: z.string(),
  width: z.number().int().positive(), height: z.number().int().positive(),
  mimeType: z.literal('image/png'), size: z.number().int().positive().max(16 * 1024 * 1024), sha256: z.string().length(64),
});
const image = desktopCaptureResult.extend({ capture: boardFrame });
export type BoardImage = z.infer<typeof image>;
const boardInput = z.strictObject({ applied: z.literal(true), applyMs: z.number().nonnegative(),
  captureError: z.strictObject({ code: z.string(), message: z.string() }).optional() });
const list = z.strictObject({ computers: z.array(z.strictObject({
  target, name: z.string(), kind: z.enum(['host','dut']), capabilities: z.array(z.string()),
  status: z.record(z.string(), z.enum(['available','unverified','disabled','missing','unconfigured','ambiguous'])),
  control: z.array(z.strictObject({ kind: z.string(), owner: z.string().optional(), mine: z.boolean(), expiresAt: z.number().optional() })),
})) });
const results = {
  list, capture: z.union([desktopCaptureResult, image]),
  snapshot,
  batch: z.strictObject({ engine: scope.engine, completed: z.number().int(), stopped: z.boolean(), reason: z.string().optional() }),
  wait: z.union([image.extend({ matched: z.boolean() }), snapshot.extend({ matched: z.boolean() })]),
  input: z.union([desktopInputResult, boardInput, boardInput.extend(image.shape)]),
};
export const computerMethods: DeviceMethodSpec[] = (Object.keys(computerParams) as ComputerOperation[]).map(op => ({
  name: `computer.${op}`, runtime: 'desktop', params: computerParams[op],
  result: results[op === 'list' || op === 'snapshot' || op === 'batch' || op === 'capture' || op === 'wait' ? op : 'input'],
  resource: p => p.target === 'host' ? 'windows.desktop' :
    op === 'capture' || op === 'snapshot' || op === 'wait' || op === 'list' ? undefined : 'hid:device',
}));
