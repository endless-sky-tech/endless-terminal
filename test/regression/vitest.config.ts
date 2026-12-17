import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/regression/*.spec.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 15_000,
    env: { ENDLESS_TERMINAL_AUTO_REGISTER: '0', ENDLESST_NO_UPDATE_CHECK: '1' },
  },
});
