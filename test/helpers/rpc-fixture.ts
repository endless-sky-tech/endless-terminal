import { WebSocketServer } from 'ws';
import {
  DEVICE_PROTOCOL,
  DEVICE_PROTOCOL_NAME,
  rpcRequestSchema,
  rpcResult,
  type RpcId,
} from '../../src/common/device/protocol.js';

export interface RpcFixture {
  url: string;
  setToken(token: string | undefined): void;
  /** 模拟服务端被换成另一台设备：deviceId 变化后已配对条目必须拒绝继续操作。 */
  setDeviceId(deviceId: string | undefined): void;
  close(): Promise<void>;
}

export interface RpcFixtureOptions {
  token?: string;
  /** 报告的唯一设备 ID；缺省时模拟旧版服务端不返回该字段。 */
  deviceId?: string;
  authRequired?: boolean;
  methods?: Record<string, (params: Record<string, unknown>) => unknown>;
}

/**
 * 只实现握手鉴权和 `system.capabilities` 的最小 `/ws` 服务端，
 * 用于 CLI 侧测试；设备语义测试使用 RpcGateway 真实实现。
 */
export async function startRpcFixture(options: RpcFixtureOptions = {}): Promise<RpcFixture> {
  let token = options.token;
  const wss = new WebSocketServer({
    port: 0,
    path: '/ws',
    handleProtocols: protocols => protocols.has(DEVICE_PROTOCOL) ? DEVICE_PROTOCOL : false,
    verifyClient: (info, done) => {
      if (!token || info.req.headers.authorization === `Bearer ${token}`) done(true);
      else done(false, 401, 'Unauthorized');
    },
  });
  await new Promise<void>(resolve => wss.once('listening', resolve));
  wss.on('connection', socket => {
    socket.on('message', raw => {
      const parsed = rpcRequestSchema.safeParse(JSON.parse(String(raw)));
      if (!parsed.success) return;
      const { id, method, params } = parsed.data;
      const custom = options.methods?.[method];
      const result = method === 'system.capabilities'
        ? {
          name: 'endlesst-terminal',
          version: 'test',
          apiVersion: 1,
          protocol: DEVICE_PROTOCOL_NAME,
          wireProtocol: DEVICE_PROTOCOL,
          methods: ['system.capabilities', ...Object.keys(options.methods ?? {})],
          ...(options.deviceId ? { deviceId: options.deviceId } : {}),
          ...(options.authRequired === undefined ? {} : { authRequired: options.authRequired }),
        }
        : custom?.(params as Record<string, unknown>);
      if (result === undefined) {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 'METHOD_NOT_FOUND', message: `不支持 ${method}` } }));
        return;
      }
      socket.send(JSON.stringify(rpcResult(id as RpcId, result)));
    });
  });
  const address = wss.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    setToken(value) { token = value; },
    setDeviceId(value) { options.deviceId = value; },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
    },
  };
}
