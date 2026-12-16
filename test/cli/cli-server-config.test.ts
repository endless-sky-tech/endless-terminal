import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import type { IncomingMessage } from 'node:http';
import { readServers, resolveClient, deviceCommand, writeServers } from '../../src/cli/servers.js';
import { writeRuntimeEndpoint } from '../../src/common/runtime.js';
import { createAuthHook } from '../../src/terminal/api/auth.js';
import { authorizeDeviceConnection } from '../../src/terminal/api/device-rpc.js';
import { startRpcFixture } from '../helpers/rpc-fixture.js';
import { startCloudDeviceFixture, FIXTURE_DEVICE_ID } from '../helpers/cloud-device-fixture.js';

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function isolate() {
  const dir = await mkdtemp(resolve('test/.tmp-cli-servers-'));
  const snapshot = { ENDLESS_TERMINAL_CLIENT_CONFIG: process.env.ENDLESS_TERMINAL_CLIENT_CONFIG, ENDLESS_TERMINAL_CONFIG_DIR: process.env.ENDLESS_TERMINAL_CONFIG_DIR, ENDLESS_TERMINAL_URL: process.env.ENDLESS_TERMINAL_URL };
  process.env.ENDLESS_TERMINAL_CLIENT_CONFIG = join(dir, 'cli-servers.json');
  process.env.ENDLESS_TERMINAL_CONFIG_DIR = dir;
  cleanups.push(async () => {
    for (const [key,value] of Object.entries(snapshot)) { if(value===undefined)delete process.env[key];else process.env[key]=value; }
    await rm(dir,{recursive:true,force:true});
  });
  return dir;
}
async function connectedFixture() {
  const dir = await isolate();
  const target = await startRpcFixture({ deviceId: FIXTURE_DEVICE_ID });
  cleanups.push(() => target.close());
  const bridge = await startCloudDeviceFixture(dir, target.url);
  cleanups.push(() => bridge.close());
  await writeServers(bridge.config as Parameters<typeof writeServers>[0]);
  return {dir,target,bridge};
}
describe('CLI 按 deviceId 经 Cloud 连接', () => {
  it('显式 deviceId 与默认设备均经 relay，服务端身份不符时拒绝', async () => {
    const {target}=await connectedFixture();
    for(const values of [{device:FIXTURE_DEVICE_ID},{}]) {
      const client=await resolveClient(values);
      try { expect(client.transport).toBe('relay');expect((await client.capabilities()).deviceId).toBe(FIXTURE_DEVICE_ID); }
      finally {await client.dispose();}
    }
    target.setDeviceId('dev-0000000000000099');
    await expect(resolveClient({device:FIXTURE_DEVICE_ID})).rejects.toMatchObject({code:'DEVICE_MISMATCH'});
  });
  it('拒绝地址、别名及无效 deviceId，不回落本机端口文件或环境地址', async () => {
    const dir=await isolate();
    await writeRuntimeEndpoint({version:1,host:'127.0.0.1',port:54321,pid:process.pid,deviceId:FIXTURE_DEVICE_ID,startedAt:new Date().toISOString()},dir);
    process.env.ENDLESS_TERMINAL_URL='http://127.0.0.1:54321';
    await expect(resolveClient({})).rejects.toMatchObject({code:'DEVICE_REQUIRED'});
    for(const values of [{url:'http://127.0.0.1:54321'},{server:'bench'},{device:'bench'}])await expect(resolveClient(values)).rejects.toMatchObject({code:'INVALID_ARGUMENT'});
    await expect(resolveClient({device:FIXTURE_DEVICE_ID})).rejects.toMatchObject({code:'DEVICE_NOT_PAIRED'});
  });
  it('同一 deviceId 的多个 Cloud 必须明确选择，找不到条目时不连接其他设备', async () => {
    await connectedFixture();
    const config=await readServers();
    config.servers.push({...config.servers[0],name:'other',cloud:'other-cloud'});
    await writeServers(config);
    await expect(resolveClient({device:FIXTURE_DEVICE_ID})).rejects.toMatchObject({code:'INVALID_ARGUMENT'});
    await expect(resolveClient({device:FIXTURE_DEVICE_ID,cloud:'missing'})).rejects.toMatchObject({code:'DEVICE_NOT_PAIRED'});
    const client=await resolveClient({device:FIXTURE_DEVICE_ID,cloud:'fixture'});
    try{expect((await client.capabilities()).deviceId).toBe(FIXTURE_DEVICE_ID);}finally{await client.dispose();}
  });
  it('设备配置只接受 cloud + deviceId，拒绝直连条目；默认设备与移除输出脱敏', async () => {
    const {dir}=await connectedFixture();
    expect((await deviceCommand('device select',{name:'bench'})) as object).not.toHaveProperty('token');
    const config=await readServers();
    await writeFile(join(dir,'cli-servers.json'),JSON.stringify({...config,servers:[{name:'direct',url:'http://127.0.0.1:9'}]}));
    await expect(readServers()).rejects.toMatchObject({code:'INVALID_CONFIG'});
    await writeServers(config);
    await deviceCommand('device remove',{name:'bench'});
    expect((await readServers()).default).toBeUndefined();
    expect((await readServers()).servers).toEqual([]);
  });
  it('HTTP 与 WebSocket 保持本机免鉴权，远程只接受 Bearer 头，URL 参数无效', async () => {
    const app = Fastify();
    app.get('/', { preHandler: createAuthHook('secret') }, async () => ({ ok: true }));
    cleanups.push(() => app.close());
    const wsRequest = (remoteAddress: string, headers: Record<string, string> = {}, url = '/ws') => (
      { socket: { remoteAddress }, headers, url } as unknown as IncomingMessage
    );
    for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.0.2.1']) {
      for (const token of [undefined, 'wrong', 'secret']) {
        const allowed = remoteAddress !== '192.0.2.1' || token === 'secret';
        expect((await app.inject({ url: '/', remoteAddress, headers: token ? { authorization: `Bearer ${token}` } : {} })).statusCode).toBe(allowed ? 200 : 401);
        expect(authorizeDeviceConnection(wsRequest(remoteAddress, token ? { authorization: `Bearer ${token}` } : {}), 'secret')).toBe(allowed);
        expect(authorizeDeviceConnection(wsRequest(remoteAddress, {}, `/ws?token=${token ?? ''}`), 'secret')).toBe(remoteAddress !== '192.0.2.1');
      }
    }
    expect(authorizeDeviceConnection(wsRequest('192.0.2.1'), undefined)).toBe(true);
    expect(authorizeDeviceConnection(wsRequest('127.0.0.2', { authorization: 'Bearer secret' }), 'secret')).toBe(true);
    expect(authorizeDeviceConnection(wsRequest('127.0.0.2'), 'secret')).toBe(false);
  });

});
