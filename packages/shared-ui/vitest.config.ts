import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@openAwork/shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'node',
    // 大 diff 高亮用例在并行工作区负载下会贴近默认 5s 上限（实测约 4s），
    // 放宽超时避免 CI 并发跑测试时误报失败（gateway 同为 30s）。
    testTimeout: 20_000,
  },
});
