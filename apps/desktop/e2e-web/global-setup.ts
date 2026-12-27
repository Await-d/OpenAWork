import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('../../web/', import.meta.url));
const viteBin = join(webRoot, 'node_modules/vite/bin/vite.js');

// 用例通过真实生产构建验证浏览器行为：dev server 按需编译会让首屏耗时数分钟且掩盖构建产物问题。
export default function globalSetup() {
  const result = spawnSync('bun', [viteBin, 'build', '--logLevel', 'warn'], {
    cwd: webRoot,
    env: process.env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('Web production build failed with exit code ' + result.status);
  }
  if (!existsSync(join(webRoot, 'dist/index.html'))) {
    throw new Error('Web production build did not produce dist/index.html');
  }
}
