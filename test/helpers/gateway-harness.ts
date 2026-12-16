import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppConfigStore } from '../../src/terminal/config/store.js';
import { RpcRuntime } from '../../src/terminal/services/audit.js';
import { RpcGateway } from '../../src/terminal/services/rpc-gateway.js';
import { SerialManager } from '../../src/terminal/serial/manager.js';
import type { VideoManager } from '../../src/terminal/video/manager.js';
import type { MatterService } from '../../src/terminal/services/matter-service.js';

export interface GatewayHarness {
  dir: string;
  manager: SerialManager;
  config: AppConfigStore;
  gateway: RpcGateway;
  close(): Promise<void>;
}

/**
 * 测试用 RpcGateway 组装：调用方必须在自己的测试文件里 vi.mock('serialport')，
 * 保证 connect/listPorts 走 mock binding，不触碰真实设备。
 */
export async function createGatewayHarness(options: { video?: VideoManager; deviceId?: string; authRequired?: boolean; matter?: MatterService } = {}): Promise<GatewayHarness> {
  const dir = await mkdtemp(join(tmpdir(), 'endlesst-rpc-'));
  const manager = new SerialManager();
  const config = new AppConfigStore(join(dir, 'svr-config.json'));
  const gateway = new RpcGateway(
    manager,
    config,
    options.video,
    new RpcRuntime(),
    'test-version',
    { deviceId: options.deviceId ?? 'dev-0000000000000042', authRequired: () => options.authRequired === true },
    options.matter,
  );
  return {
    dir,
    manager,
    config,
    gateway,
    async close() {
      gateway.close();
      await gateway.jobs.drained();
      await gateway.matter.close();
      for (const session of manager.listSessions()) await manager.disconnect(session.config.port).catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/** 记录 stream sink 收到的 JSON 事件和二进制帧，便于断言 credit 与序号。 */
export function createStreamSink() {
  const events: Array<Record<string, unknown>> = [];
  const frames: Array<{ sequence: number; direction: string; payload: Buffer }> = [];
  return {
    events,
    frames,
    sink: {
      event(meta: Record<string, unknown>) { events.push(meta); },
      frame(frame: { sequence: number; direction: string; payload: Buffer }) {
        frames.push({ sequence: frame.sequence, direction: frame.direction, payload: Buffer.from(frame.payload) });
      },
    },
  };
}
