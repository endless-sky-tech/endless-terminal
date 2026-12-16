import net from 'node:net';

export interface GatewayHandle {
  port: number;
  close: () => Promise<void>;
}

/**
 * Cloud agent 与主服务之间的本机网关。
 *
 * Agent 从 127.0.0.1 回连主服务时会命中“本机免 token”规则。网关以
 * localAddress 127.0.0.2 作为源地址访问主服务，使远程流量
 * 呈现为远程连接，强制走 bearer token 鉴权（isLocalAddress 仅豁免 127.0.0.1/::1）。
 */
export function startTunnelGateway(targetPort: number, targetHost = '127.0.0.1'): Promise<GatewayHandle> {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => {
      const upstream = net.connect({ port: targetPort, host: targetHost, localAddress: '127.0.0.2' });
      const closeBoth = () => {
        socket.destroy();
        upstream.destroy();
      };
      socket.on('error', closeBoth);
      upstream.on('error', closeBoth);
      upstream.on('connect', () => {
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      socket.on('close', closeBoth);
      upstream.on('close', closeBoth);
    });
    const onError = (err: Error) => {
      server.close();
      reject(err);
    };
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      server.on('error', () => {});
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      let closed = false;
      resolve({
        port,
        close: () => new Promise<void>((resolveClose, rejectClose) => {
          if (closed) {
            resolveClose();
            return;
          }
          closed = true;
          server.close(err => (err ? rejectClose(err) : resolveClose()));
        }),
      });
    });
  });
}
