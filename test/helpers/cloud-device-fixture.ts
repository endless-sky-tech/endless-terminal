import { join } from 'node:path';
import { startCloudServer } from '../../src/cloud/server.js';
import { AppConfigStore } from '../../src/terminal/config/store.js';
import { TokenStore } from '../../src/terminal/config/token-store.js';
import { AgentManager } from '../../src/terminal/agent/manager.js';

export const FIXTURE_DEVICE_ID = 'dev-0000000000000042';
const CLOUD_TOKEN = 'fixture-cloud-private-token';

/** 仅连接本机 Cloud fixture，将真实 Agent 的 relay 接到给定 RPC 服务。 */
export async function startCloudDeviceFixture(dir: string, target: string, deviceId = FIXTURE_DEVICE_ID, overrides: import('../../src/cloud/config.js').CloudConfig['limits'] | undefined = undefined) {
  const cloud = await startCloudServer({ port: 0, host: '127.0.0.1', configDir: join(dir, 'cloud'), version: 'test', configOverrides: { token: CLOUD_TOKEN, ...(overrides ? { limits: overrides } : {}) } });
  const configStore = new AppConfigStore(join(dir, 'agent', 'svr-config.json'));
  await configStore.writeAgentConfig({ enabled: false, mode: 'custom', cloudUrl: `ws://127.0.0.1:${cloud.port}`, name: 'fixture-device', registrationToken: await cloud.security.issueCredential(deviceId), registrationState: 'paired' });
  const tokenStore = new TokenStore(join(dir, 'agent'));
  await tokenStore.initialize({ noAuth: true });
  const agent = new AgentManager({ configStore, tokenStore, deviceId, mainPort: () => Number(new URL(target).port), version: 'test', capabilities: () => ['system.capabilities'] });
  try {
    await agent.configure({ enabled: true });
    for (let count = 0; count < 100 && !agent.status().connected; count++) await new Promise(resolve => setTimeout(resolve, 20));
    if (!agent.status().connected) throw new Error('Fixture agent did not register');
    return {
      channelCount: () => cloud.channels.channelCount(),
      cloudUrl: `ws://127.0.0.1:${cloud.port}`, cloudToken: CLOUD_TOKEN, deviceId,
      config: { version: 1, default: 'bench', clouds: [{ name: 'fixture', url: `ws://127.0.0.1:${cloud.port}`, token: CLOUD_TOKEN }], servers: [{ name: 'bench', cloud: 'fixture', deviceId, transport: 'relay' }] },
      close: async () => { await agent.stop(); await cloud.close(); },
    };
  } catch (error) { await agent.stop(); await cloud.close(); throw error; }
}
