// 仅用于独立发行版的构建入口，源码开发仍加载 node-datachannel 的正常平台包。
import { loadEmbeddedNative } from './runtime.js';

const binding = loadEmbeddedNative();
export const PeerConnection = binding.PeerConnection;
export const cleanup = binding.cleanup;
