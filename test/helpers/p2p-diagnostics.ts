import { beforeEach, onTestFailed } from 'vitest';
import { initLogger } from 'node-datachannel';

// 只收集本机夹具的原生连接状态，失败时输出；Info 不包含 SDP 和数据帧。
const diagnostics: string[] = [];
initLogger('Info', (level, message) => {
  diagnostics.push(`${level}: ${message}`);
  if (diagnostics.length > 200) diagnostics.shift();
});
beforeEach(() => {
  diagnostics.length = 0;
  onTestFailed(() => console.error(`P2P fixture diagnostics:\n${diagnostics.join('\n')}`));
});
