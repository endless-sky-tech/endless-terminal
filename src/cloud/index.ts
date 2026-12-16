#!/usr/bin/env node
import { createRequire } from 'node:module';
import { startCloudServer } from './server.js';
import { DEFAULT_CLOUD_PORT, getDefaultCloudConfigDir } from './config.js';

const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

function parseArgs(args: string[]): {
  port: number;
  host: string;
  configDir: string;
  name?: string;
  stunPort?: number;
  stunAddr?: string;
  adminOrigin?: string;
} {
  let port = DEFAULT_CLOUD_PORT;
  let host = '127.0.0.1';
  let configDir = getDefaultCloudConfigDir();
  let name: string | undefined;
  let stunPort: number | undefined;
  let stunAddr: string | undefined;
  let adminOrigin: string | undefined;

  const value = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 && args[index + 1] ? args[index + 1] : undefined;
  };

  const portValue = value('--port');
  if (portValue) port = Number(portValue) || port;
  if (process.env.ENDLESS_CLOUD_PORT) port = Number(process.env.ENDLESS_CLOUD_PORT) || port;
  const hostValue = value('--host');
  if (hostValue) host = hostValue;
  const configDirValue = value('--config-dir');
  if (configDirValue) configDir = configDirValue;
  name = value('--name');
  const stunPortValue = value('--stun-port');
  if (stunPortValue) stunPort = Number(stunPortValue) || undefined;
  stunAddr = value('--stun-addr');
  adminOrigin = value('--admin-origin');

  return { port, host, configDir, name, stunPort, stunAddr, adminOrigin };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cloud = await startCloudServer({
    port: args.port,
    host: args.host,
    configDir: args.configDir,
    version,
    configOverrides: {
      ...(args.name ? { name: args.name } : {}),
      ...(args.stunPort ? { stunPort: args.stunPort } : {}),
      ...(args.stunAddr ? { stunAddr: args.stunAddr } : {}),
      ...(args.adminOrigin || process.env.ENDLESS_CLOUD_ADMIN_ORIGIN ? { adminOrigin: args.adminOrigin ?? process.env.ENDLESS_CLOUD_ADMIN_ORIGIN } : {}),
      ...(process.env.ENDLESS_CLOUD_TOKEN ? { token: process.env.ENDLESS_CLOUD_TOKEN } : {}),
    },
  });

  console.log(`endlesst-cloud v${version} listening on ws://${args.host}:${cloud.port}/cloud`);
  console.log(`配置目录：${args.configDir}`);
  console.log(`Cloud 管理页：${cloud.config.adminOrigin ? `${cloud.config.adminOrigin}/admin` : `http://localhost:${cloud.port}/admin（仅本机）`}`);
  if (cloud.security.mustChangePassword) {
    console.log('新部署请从配置目录的 initial-admin-password 读取初始管理密码，使用 admin 首次登录并修改。');
  }
  if (cloud.config.membership) {
    console.log(`Membership portal: ${cloud.config.membership.origin}/account/`);
    console.log('CLI authentication: Casdoor user access token');
  } else if (cloud.tokenGenerated) {
    console.log('CLI 访问令牌保存在配置目录的 config.json 中。');
  } else {
    console.log('cloud token：已从配置读取（token 不会在日志中重复打印）');
  }
  if (cloud.stun) console.log(`External STUN advertised as ${cloud.stun.addr}:${cloud.stun.port}`);
  else console.log('External STUN is not configured; P2P discovery is unavailable.');

  const shutdown = async () => {
    console.log('\nShutting down...');
    await cloud.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
