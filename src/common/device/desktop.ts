import { z } from 'zod';

const dimension = z.number().int().min(1).max(16384);
const coordinate = z.number().int().min(-32768).max(32767);
const windowId = z.string().regex(/^[1-9]\d{0,19}$/);
const automationId = z.string().min(1).max(256);
const propertyValue = z.union([z.string().max(1024), z.boolean()]);
const bounds = z.object({ x: coordinate, y: coordinate, width: dimension, height: dimension }).strict();
const timing = z.number().nonnegative();
const windowTarget = z.object({
  processId: z.number().int().positive(), threadId: z.number().int().positive(),
  monitor: z.string().min(1).max(100), dpi: z.number().int().positive(),
}).strict();

export const desktopWindowsParams = z.object({
  process: z.string().trim().min(1).max(260).optional(),
  limit: z.number().int().min(1).max(150).optional(),
}).strict();
export const desktopWindowsResult = z.object({
  windows: z.array(windowTarget.extend({
    windowId, process: z.string().max(260), title: z.string().max(512),
    bounds, foreground: z.boolean(), minimized: z.boolean(),
  })).max(150), truncated: z.boolean(),
}).strict();

export const desktopCaptureParams = z.object({
  windowId: windowId.optional(),
  scope: z.enum(['window', 'desktop']).optional(),
  region: bounds.extend({ x: dimension.min(0), y: dimension.min(0) }).optional(),
  maxEdge: z.number().int().min(64).max(3840).optional(),
  format: z.enum(['png', 'jpg']).optional(),
  quality: z.number().int().min(30).max(95).optional(),
}).strict().refine(input => input.scope !== 'desktop' || !input.windowId, 'Select either the desktop or a window.');

export const desktopImageSchema = z.object({
  windowId, bounds, windowBounds: bounds, width: dimension, height: dimension,
  mimeType: z.enum(['image/jpeg', 'image/png']), captureMs: timing, encodeMs: timing,
  target: windowTarget.optional(),
}).strict();
const desktopCaptureHandle = z.object({
  capture: desktopImageSchema.extend({ captureId: z.uuid(), size: z.number().int().min(1).max(4 * 1024 * 1024) }),
  streamId: z.uuid(), chunkBytes: z.number().int().min(1), window: z.number().int().min(1),
}).strict();
export const desktopCaptureResult = desktopCaptureHandle;

export const desktopInspectParams = z.object({
  windowId: windowId.optional(),
  limit: z.number().int().min(1).max(150).optional(),
}).strict();
export const desktopInspectResult = z.object({
  windowId, target: windowTarget.optional(), title: z.string(), bounds, truncated: z.boolean(),
  elements: z.array(z.object({
    automationId: z.string(), name: z.string(), role: z.string(), depth: z.number().int().min(0),
    enabled: z.boolean(), invokable: z.boolean(),
  }).strict()).max(150),
}).strict();

const capturePoint = { captureId: z.uuid(), x: dimension.min(0), y: dimension.min(0) };
export const inputDelivery = z.enum(['background', 'foreground']).optional();
export const desktopInputParams = z.object({
  windowId, delivery: inputDelivery,
  action: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('focus') }).strict(),
    z.object({ kind: z.literal('activate'), ...capturePoint }).strict(),
    z.object({ kind: z.literal('move'), ...capturePoint }).strict(),
    z.object({ kind: z.literal('drag'), ...capturePoint, toX: dimension.min(0), toY: dimension.min(0),
      button: z.enum(['left', 'right', 'middle']).optional() }).strict(),
    z.object({ kind: z.literal('click'), ...capturePoint,
      button: z.enum(['left', 'right', 'middle']).optional() }).strict(),
    z.object({ kind: z.literal('scroll'), ...capturePoint,
      ticks: z.number().int().min(-20).max(20).refine(ticks => ticks !== 0, 'Scroll ticks must be nonzero.') }).strict(),
    z.object({ kind: z.literal('type'), captureId: z.uuid().optional(), text: z.string().min(1).max(512) }).strict(),
    z.object({ kind: z.literal('key'), captureId: z.uuid().optional(), key: z.number().int().min(1).max(254),
      modifiers: z.array(z.enum(['ctrl', 'shift', 'alt', 'meta'])).max(4).optional() }).strict(),
    z.object({ kind: z.literal('invoke'), automationId }).strict(),
  ]),
  waitFor: z.object({ automationId, property: z.enum(['name', 'value', 'enabled']), equals: propertyValue }).strict().optional(),
  timeoutMs: z.number().int().min(50).max(5000).optional(),
  afterCapture: z.boolean().optional(),
}).strict();
export const desktopInputOutcome = z.object({
  applied: z.literal(true), applyMs: timing, effect: z.enum(['confirmed', 'unverified']).optional(),
  confirmation: z.object({ matched: z.boolean(), elapsedMs: timing, actual: propertyValue.optional() }).strict().optional(),
  captureError: z.object({ code: z.string(), message: z.string() }).strict().optional(),
}).strict();
export const desktopInputResult = z.union([desktopInputOutcome.extend(desktopCaptureHandle.shape), desktopInputOutcome]);

export type DesktopCaptureParams = z.infer<typeof desktopCaptureParams>;
export type DesktopImage = z.infer<typeof desktopImageSchema>;
export type DesktopInspectParams = z.infer<typeof desktopInspectParams>;
export type DesktopInspectResult = z.infer<typeof desktopInspectResult>;
export type DesktopInputParams = z.infer<typeof desktopInputParams>;
export type DesktopWindowsParams = z.infer<typeof desktopWindowsParams>;
export type DesktopInputResult = z.infer<typeof desktopInputResult>;
