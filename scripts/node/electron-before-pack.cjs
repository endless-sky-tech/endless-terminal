// electron-builder 的 beforePack 只接受 Node 模块；实际检查、安装和文件处理由 Python 执行。
const { execFileSync } = require('node:child_process');
const { resolve } = require('node:path');
module.exports = async context => {
  const root = resolve(__dirname, '../..');
  execFileSync('python', [resolve(root, 'scripts/ensure_node_datachannel.py'),
    '--platform', context.electronPlatformName, '--arch', String(context.arch)],
    { cwd: root, stdio: 'inherit', windowsHide: true });
};
