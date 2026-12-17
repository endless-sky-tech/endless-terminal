import { randomUUID } from 'node:crypto';
import { desktopImageSchema, desktopInputOutcome, desktopInspectResult, desktopWindowsResult,
  type DesktopCaptureParams, type DesktopImage, type DesktopInputParams, type DesktopInspectParams,
  type DesktopWindowsParams } from '../../common/device/desktop.js';
import { DeviceError } from '../../common/device/protocol.js';
import { TRANSFER_CHUNK_BYTES, type ReliableStreams } from '../services/reliable-streams.js';
import type { DesktopWorker } from './worker.js';

const MAX_PENDING_IMAGES = 8;
const CAPTURE_VALID_MS = 30_000;
interface DesktopContext { actor: string; isLocal: boolean; signal: AbortSignal }
interface CaptureTarget { id: string; image: DesktopImage; local: boolean; expires: number }

export class WindowsDesktopService {
  private readonly targets = new Map<string, CaptureTarget>();
  private readonly pending = new Map<string, string>();

  constructor(private readonly worker: DesktopWorker, private readonly streams: ReliableStreams) {}

  async windows(args: DesktopWindowsParams, context: DesktopContext) {
    return desktopWindowsResult.parse((await this.worker.invoke('windows', args, context.signal)).value);
  }

  async capture(args: DesktopCaptureParams, context: DesktopContext) {
    this.requireCaptureSlot(context.actor);
    const frame = await this.worker.invoke('capture', args, context.signal);
    return this.openImage(frame.value, frame.image, context);
  }

  private requireCaptureSlot(actor: string) {
    if (!this.pending.has(actor) && this.pending.size >= MAX_PENDING_IMAGES) throw new DeviceError('RESOURCE_BUSY', 'Too many desktop images awaiting download.');
  }

  private openImage(metadata: unknown, image: Buffer | undefined, { actor, isLocal }: DesktopContext) {
    const view = desktopImageSchema.parse(metadata);
    if (!image?.length) throw new DeviceError('DEVICE_ERROR', 'Windows desktop returned no image.');
    const previous = this.pending.get(actor);
    if (previous) this.streams.close(previous);
    let offset = 0;
    const stream = this.streams.open({
      kind: 'desktop', capability: 'host', owner: actor, local: isLocal,
      read: async () => {
        if (offset === image.length) return null;
        const data = image.subarray(offset, offset + TRANSFER_CHUNK_BYTES);
        offset += data.length;
        return data;
      },
      close: () => {
        clearTimeout(timer);
        this.pending.delete(actor);
      },
    });
    const timer = setTimeout(() => this.streams.close(stream.streamId), CAPTURE_VALID_MS);
    timer.unref();
    this.pending.set(actor, stream.streamId);
    const captureId = randomUUID();
    this.targets.delete(actor);
    if (this.targets.size >= 64) this.targets.delete(this.targets.keys().next().value!);
    this.targets.set(actor, { id: captureId, image: view, local: isLocal, expires: performance.now() + CAPTURE_VALID_MS });
    return { ...stream, capture: { ...view, captureId, size: image.length } };
  }

  async inspect(args: DesktopInspectParams, context: DesktopContext) {
    return desktopInspectResult.parse((await this.worker.invoke('inspect', args, context.signal)).value);
  }

  async invokeControl(windowId: string, control: { name: string; role: string; automationId: string; target: object },
    context: DesktopContext) {
    this.targets.delete(context.actor);
    const result = await this.worker.invoke('input', { windowId, action: { kind: 'backgroundInvoke', ...control } }, context.signal);
    return desktopInputOutcome.parse((result.value as { outcome: unknown }).outcome);
  }

  windowForFrame(actor: string, frameId?: string) {
    const saved = this.targets.get(actor);
    if (!saved || saved.id !== frameId || saved.expires <= performance.now())
      throw new DeviceError('INVALID_ARGUMENT', '请使用本客户端最新的 Windows 截图。');
    return saved.image.windowId;
  }

  async input(args: DesktopInputParams, context: DesktopContext, consumeFrame = false) {
    if (args.afterCapture) this.requireCaptureSlot(context.actor);
    const { action } = args;
    let nativeAction: object = action;
    if ('captureId' in action) {
      const target = this.targets.get(context.actor);
      if (!target || target.expires <= performance.now() || target.id !== action.captureId || target.image.windowId !== args.windowId) {
        throw new DeviceError('INVALID_ARGUMENT', 'Take a fresh screenshot of the target window before using coordinates.');
      }
      const { bounds, windowBounds, width, height } = target.image;
      if (action.x >= width || action.y >= height || (action.kind === 'drag' && (action.toX >= width || action.toY >= height))) throw new DeviceError('INVALID_ARGUMENT', 'Input point is outside the captured image.');
      nativeAction = {
        kind: action.kind, ...('ticks' in action ? { ticks: action.ticks } : { button: 'button' in action ? action.button : undefined }),
        ...(action.kind === 'drag' ? {
          toX: bounds.x + Math.floor((action.toX + 0.5) * bounds.width / width),
          toY: bounds.y + Math.floor((action.toY + 0.5) * bounds.height / height),
        } : {}), windowBounds,
        ...(target.image.target ? { target: target.image.target } : {}),
        x: bounds.x + Math.floor((action.x + 0.5) * bounds.width / width),
        y: bounds.y + Math.floor((action.y + 0.5) * bounds.height / height),
      };
    }
    if (consumeFrame && (action.kind === 'key' || action.kind === 'type')) {
      const target = this.targets.get(context.actor)?.image.target;
      if (target) nativeAction = { ...action, target };
    }
    if (consumeFrame || action.kind === 'activate') this.targets.delete(context.actor);
    const frame = await this.worker.invoke('input', { ...args, action: nativeAction }, context.signal);
    const { outcome, capture } = frame.value as { outcome: unknown; capture?: unknown };
    const result = desktopInputOutcome.parse(outcome);
    if (!args.afterCapture) return result;
    this.targets.delete(context.actor);
    if (result.captureError) return result;
    try { return { ...result, ...this.openImage(capture, frame.image, context) }; }
    catch (error) {
      const captureError = error instanceof DeviceError ? { code: error.code, message: error.message }
        : { code: 'DEVICE_ERROR', message: 'Windows could not return the screenshot after input.' };
      return { ...result, captureError };
    }
  }

  release(actor: string) {
    this.targets.delete(actor);
  }

  releaseRemote() {
    for (const [actor, target] of this.targets) if (!target.local) this.targets.delete(actor);
  }

  close() {
    this.worker.close();
    for (const streamId of this.pending.values()) this.streams.close(streamId);
    this.targets.clear();
  }
}
