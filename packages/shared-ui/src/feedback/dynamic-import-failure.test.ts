import { describe, expect, it } from 'vitest';
import { isDynamicImportFailure } from './dynamic-import-failure.js';

describe('isDynamicImportFailure', () => {
  it('识别 Chrome / Edge 的动态导入失败', () => {
    expect(
      isDynamicImportFailure(
        new TypeError(
          'Failed to fetch dynamically imported module: http://localhost:5173/src/pages/chat-page/ChatPage.tsx',
        ),
      ),
    ).toBe(true);
  });

  it('识别 Firefox 与 WebKit 的文案差异', () => {
    expect(
      isDynamicImportFailure(
        new TypeError('error loading dynamically imported module: https://example.com/assets/a.js'),
      ),
    ).toBe(true);
    expect(isDynamicImportFailure(new Error('Importing a module script failed.'))).toBe(true);
  });

  it('识别 split chunk 的旧文案', () => {
    const chunkError = Object.assign(new Error('Loading chunk 12 failed.'), {
      name: 'ChunkLoadError',
    });
    expect(isDynamicImportFailure(chunkError)).toBe(true);
  });

  it('识别 Vite 的 CSS 预加载失败', () => {
    // 发布后旧 chunk 被替换时，路由 chunk 的 CSS 预加载依赖会先失败，
    // reject 的文案是 `Unable to preload CSS for <url>`（不含「动态导入」）。
    expect(
      isDynamicImportFailure(new Error('Unable to preload CSS for /assets/ChatPage-D-GMA4eP.css')),
    ).toBe(true);
    expect(
      isDynamicImportFailure('unable to preload css for /assets/format-json-BaD77gAJ.css'),
    ).toBe(true);
  });

  it('不把普通运行时错误误判为动态导入失败', () => {
    expect(
      isDynamicImportFailure(new TypeError("Cannot read properties of undefined (reading 'id')")),
    ).toBe(false);
    expect(isDynamicImportFailure(undefined)).toBe(false);
    expect(isDynamicImportFailure(null)).toBe(false);
    expect(isDynamicImportFailure(new Error('Failed to parse CSS declaration'))).toBe(false);
  });
});
