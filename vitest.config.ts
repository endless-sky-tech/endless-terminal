import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globals: true,
    // Windows 的集成测试会并行启动原生进程、桌面与隧道，每次运行一个测试文件。
    maxWorkers: process.platform === 'win32' ? 1 : 2,
  },
});
