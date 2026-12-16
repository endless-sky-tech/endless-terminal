import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

export async function startPowerPlug() {
  const requests: Array<{ type: 'statistic' | 'event'; key?: number; messageId: string }> = [];
  const device = { key: 0, dropReceipt: false, stuckRelay: false, wrongId: false, keepAlive: false, staleNextRead: false };
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/command' || req.headers['content-type'] !== 'application/json') {
      res.writeHead(400).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const common = { messageId: device.wrongId ? 'other' : body.messageId, source: 'command' };
    res.setHeader('Content-Type', 'application/json');
    if (body.type === 'event' && [0, 1].includes(body.key)) {
      if (!device.stuckRelay) device.key = body.key;
      if (device.dropReceipt) { res.destroy(); return; }
      res.end(JSON.stringify({ ...common, commandName: 'controller-event', key: body.key }));
    } else if (body.type === 'statistic' && body.key === undefined) {
      const observed = device.staleNextRead ? 1 - device.key : device.key;
      device.staleNextRead = false;
      const reply = JSON.stringify({ ...common, commandName: 'info-statistic', key: observed, voltage: 228, power: 0, energy: 0 });
      if (device.keepAlive) {
        // 与现场固件一致：按长度发送完整回执，保持 TCP 连接直到客户端关闭。
        req.socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(reply)}\r\n\r\n${reply}`);
      } else res.end(reply);
    } else res.writeHead(400).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    target: { host: '127.0.0.1', port: (server.address() as AddressInfo).port },
    requests, device, close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
