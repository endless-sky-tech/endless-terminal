#!/usr/bin/env node
import { startServer } from './server.js';
import { shutdownP2PRuntime } from '../common/cloud/p2p.js';

function parseArgs(args: string[]): { port: number; host: string; token?: string; noAuth: boolean; agentUrl?: string; agentToken?: string } {
  // 管理端口默认绑定回环，直连服务独立监听。
  let port = 0;
  let host = '127.0.0.1';
  let token = process.env.ENDLESS_TERMINAL_TOKEN || undefined;
  let noAuth = false;
  let agentUrl: string | undefined;
  let agentToken: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      port = Number(args[i + 1]);
      i++;
    }
    if (args[i] === '--host' && args[i + 1]) {
      host = args[i + 1];
      i++;
    }
    if (args[i] === '--token' && args[i + 1]) {
      token = args[i + 1];
      i++;
    }
    if (args[i] === '--no-auth') {
      noAuth = true;
    }
    if (args[i] === '--agent-url' && args[i + 1]) {
      agentUrl = args[i + 1];
      i++;
    }
    if (args[i] === '--agent-registration-token' && args[i + 1]) {
      agentToken = args[i + 1];
      i++;
    }
  }

  if (token !== undefined && noAuth) throw new Error('--token 与 --no-auth 不能同时使用。');
  return { port, host, token, noAuth, agentUrl, agentToken };
}

async function main() {
  const { port, host, token, noAuth, agentUrl, agentToken } = parseArgs(process.argv.slice(2));
  const args = process.argv.slice(2);
  const required = (name: string) => {
    const index = args.indexOf(name);
    if (index < 0 || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error('缺少参数 ' + name);
    return args[index + 1];
  };
  const server = await startServer({
    offline: args.includes('--offline'),
    monitor: args.includes('--monitor') ? required('--monitor') : undefined,
    direct: args.includes('--direct') ? { url: required('--direct'), cert: required('--cert'), key: required('--key') } : undefined,
    port,
    host,
    token,
    noAuth,
    ...(agentUrl || agentToken ? { agent: { enabled: true, ...(agentUrl ? { cloudUrl: agentUrl } : {}), ...(agentToken ? { registrationToken: agentToken } : {}) } } : {}),
  });

  console.log(`endlesst-terminal running at ${server.address} (deviceId=${server.deviceId})`);
  if (server.generatedToken) {
    console.log('首次启动已生成远程访问秘钥，请在本机界面的服务端鉴权中查看。');
  } else if (server.authRequired) {
    console.log('远程访问已启用秘钥鉴权（秘钥已持久化，本次不重复显示；轮换请用 Web UI 或 endlesst-cli）。');
  } else {
    console.log('远程免密模式（--no-auth）：远程连接无需秘钥。');
  }
  const agentStatus = server.agent.status();
  if (agentStatus.enabled) {
    if (agentStatus.connected) {
      console.log(`cloud agent 已注册到 ${agentStatus.cloudUrl}，deviceId=${agentStatus.deviceId}`);
    } else {
      console.warn(`cloud agent 未连接（deviceId=${agentStatus.deviceId}）${agentStatus.lastError ? `：${agentStatus.lastError}` : '，将自动重连'}`);
    }
  }

  const shutdown = async () => {
    console.log('\nShutting down...');
    await server.close();
    await shutdownP2PRuntime();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
