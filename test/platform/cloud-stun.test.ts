import { describe, expect, it } from 'vitest';
import dgram from 'node:dgram';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCloudServer } from '../../src/cloud/server.js';
import { loadCloudConfig } from '../../src/cloud/config.js';

describe('Cloud 外部 STUN 配置', () => {
  it('读取外部端点，缺省端口为 3478', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'endlesst-cloud-stun-'));
    try {
      await writeFile(join(configDir, 'config.json'), JSON.stringify({
        token: 'test-token', name: 'cloud', stunAddr: 'coturn.example.test',
      }));
      const config = await loadCloudConfig(configDir);
      expect(config).toMatchObject({ stunPort: 3478, stunAddr: 'coturn.example.test' });
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  });

  it('外部 UDP 端口被占用且域名不可解析时仍启动，关闭 Cloud 不影响外部 socket', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'endlesst-cloud-stun-'));
    const external = dgram.createSocket('udp4');
    await new Promise<void>(resolve => external.bind(0, '127.0.0.1', resolve));
    const port = (external.address() as dgram.AddressInfo).port;
    let cloud: Awaited<ReturnType<typeof startCloudServer>> | undefined;
    try {
      cloud = await startCloudServer({ port: 0, host: '127.0.0.1', configDir, version: 'test',
        configOverrides: { token: 'test-token', stunAddr: 'coturn.invalid', stunPort: port } });
      expect(cloud.stun).toEqual({ addr: 'coturn.invalid', port });
      await cloud.close(); cloud = undefined;
      expect((external.address() as dgram.AddressInfo).port).toBe(port);
    } finally {
      await cloud?.close(); external.close();
      await rm(configDir, { recursive: true, force: true });
    }
  });
});
