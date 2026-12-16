import { beforeAll, describe, expect, it } from 'vitest';
import { createCipheriv, createHash } from 'node:crypto';
import { createMatterEnvironment } from '../../src/terminal/matter/environment.js';
import { loadMatterSdk } from '../../src/terminal/matter/sdk.js';

describe('Electron Matter 加密后端', () => {
  let sdk: Awaited<ReturnType<typeof loadMatterSdk>>;
  // 冷加载 SDK 是测试准备，不把已缓存模块作为用例前提。
  beforeAll(async () => { sdk = await loadMatterSdk('unused-crypto-test'); }, 60000);
  it('标准摘要与 AES-CCM 密文和原生 Node 实现一致，拒绝被篡改的密文', async () => {
    const original = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    try {
      Object.defineProperty(process.versions, 'electron', { value: '42.0.0', configurable: true });
      const crypto = createMatterEnvironment(sdk, 'unused-crypto-test').get(sdk.main.Crypto);
      const data = new Uint8Array(Buffer.from('Matter crypto interop'));
      expect(Buffer.from(await crypto.computeHash(data, 'SHA-1')).toString('hex')).toBe(createHash('sha1').update(data).digest('hex'));
      expect(Buffer.from(await crypto.computeHash(data, 'SHA-256')).toString('hex')).toBe(createHash('sha256').update(data).digest('hex'));
      const key = new Uint8Array(16).fill(7), nonce = new Uint8Array(13).fill(3), aad = new Uint8Array([1, 2, 3]);
      const cipher = createCipheriv('aes-128-ccm', key, nonce, { authTagLength: 16 });
      cipher.setAAD(aad, { plaintextLength: data.length });
      const expected = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
      const encoded = await crypto.encrypt(key, data, nonce, aad);
      expect(Buffer.from(encoded)).toEqual(expected);
      expect(Buffer.from(await crypto.decrypt(key, encoded, nonce, aad))).toEqual(Buffer.from(data));
      const corrupted = new Uint8Array(encoded); corrupted[0] ^= 1;
      await expect(Promise.resolve().then(() => crypto.decrypt(key, corrupted, nonce, aad))).rejects.toThrow();
    } finally {
      if (original) Object.defineProperty(process.versions, 'electron', original);
      else delete (process.versions as Record<string, unknown>).electron;
    }
  });
});
