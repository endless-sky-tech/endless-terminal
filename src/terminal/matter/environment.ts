import * as nodeCrypto from 'node:crypto';
import type { Network } from '@matter/main';
import type { MatterSdk } from './sdk.js';

/** Electron 的 BoringSSL 缺少 AES-CCM；使用 SDK 的 WebCrypto/CCM 实现。 */
export function createMatterEnvironment(sdk: MatterSdk, directory: string, network?: Network) {
  const environment = sdk.nodejs.NodeJsEnvironment();
  environment.vars.set('storage.path', directory);
  environment.vars.set('storage.driver', 'file');
  environment.vars.set('runtime.signals', false);
  environment.vars.set('runtime.exitcode', false);
  environment.vars.set('runtime.unhandlederrors', false);
  environment.vars.set('ble.enable', false);
  const names: Record<string, string> = {
    'SHA-1': 'sha1', 'SHA-256': 'sha256', 'SHA-384': 'sha384', 'SHA-512': 'sha512',
    'SHA-512/224': 'sha512-224', 'SHA-512/256': 'sha512-256', 'SHA3-256': 'sha3-256',
  };
  const crypto = process.versions.electron ? new sdk.main.StandardCrypto(
    nodeCrypto.webcrypto as unknown as import('@matter/main').WebCrypto,
  ) : new sdk.main.NodeJsStyleCrypto({
    ...nodeCrypto,
    createHash: algorithm => nodeCrypto.createHash(names[algorithm] ?? algorithm),
  });
  environment.set(sdk.main.Crypto, crypto);
  environment.set(sdk.main.Entropy, crypto);
  if (network) environment.set(sdk.main.Network, network);
  return environment;
}
