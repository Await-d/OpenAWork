import { describe, expect, it } from 'vitest';
import {
  inlinePreviewResources,
  resolveAssetPath,
  type PreviewAssetPayload,
} from './preview-asset-inliner.js';

/** 构造一个按扩展名返回内容的读取器；未登记路径视为「读不到」。 */
function createReader(
  files: Record<string, string>,
): (path: string) => Promise<PreviewAssetPayload> {
  return async (path: string) => {
    const value = files[path];
    if (value === undefined) {
      throw new Error(`missing: ${path}`);
    }
    const contentType = path.endsWith('.png') ? 'image/png' : 'text/plain';
    return { buffer: new TextEncoder().encode(value).buffer as ArrayBuffer, contentType };
  };
}

describe('resolveAssetPath', () => {
  it('相对路径基于预览文件所在目录解析', () => {
    expect(resolveAssetPath('/workspace/demo/index.html', './app.js')).toBe(
      '/workspace/demo/app.js',
    );
    expect(resolveAssetPath('/workspace/demo/index.html', 'assets/theme.css')).toBe(
      '/workspace/demo/assets/theme.css',
    );
    expect(resolveAssetPath('/workspace/demo/index.html', '../shared/util.js')).toBe(
      '/workspace/shared/util.js',
    );
  });

  it('跳过自带 scheme、协议相对与纯锚点引用', () => {
    expect(resolveAssetPath('/w/index.html', 'https://cdn.example.com/x.js')).toBeNull();
    expect(resolveAssetPath('/w/index.html', 'data:text/javascript,void 0')).toBeNull();
    expect(resolveAssetPath('/w/index.html', 'blob:http://localhost/abc')).toBeNull();
    expect(resolveAssetPath('/w/index.html', '//cdn.example.com/x.js')).toBeNull();
    expect(resolveAssetPath('/w/index.html', '#anchor')).toBeNull();
    expect(resolveAssetPath('/w/index.html', '   ')).toBeNull();
  });

  it('越过工作区根的 ../ 直接放弃，不猜目标', () => {
    expect(resolveAssetPath('/index.html', '../outside.js')).toBeNull();
  });

  it('Windows 盘符不被当成 URL scheme', () => {
    expect(resolveAssetPath('C:/demo/index.html', './app.js')).toBe('C:/demo/app.js');
    expect(resolveAssetPath('/workspace/demo/index.html', 'D:/shared/a.js')).toBe('D:/shared/a.js');
  });

  it('查询串与哈希不参与路径定位', () => {
    expect(resolveAssetPath('/w/index.html', './app.js?v=2')).toBe('/w/app.js');
    expect(resolveAssetPath('/w/index.html', './sprite.svg#icon')).toBe('/w/sprite.svg');
  });
});

describe('inlinePreviewResources', () => {
  it('把外链脚本内联成行内脚本', async () => {
    const html = '<div id="root"></div><script src="./app.js"></script>';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/demo/index.html',
      readAsset: createReader({ '/w/demo/app.js': 'document.title = "ok";' }),
    });

    expect(result.inlinedCount).toBe(1);
    expect(result.skipped).toEqual([]);
    expect(result.html).not.toContain('src="./app.js"');
    expect(result.html).toContain('document.title = "ok";');
  });

  it('脚本文本里的 </script> 被转义，不会提前闭合标签', async () => {
    const html = '<script src="./evil.js"></script>';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({
        '/w/index.js': 'const s = "</script>";',
      }),
    });

    // 读取器登记的是 index.js，引用的是 evil.js：先确认缺失时不内联。
    expect(result.inlinedCount).toBe(0);

    const inlined = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({ '/w/evil.js': 'const s = "</script>";' }),
    });
    expect(inlined.html).toContain('<\\/script');
    expect(inlined.html).not.toContain('</script>";');
  });

  it('样式表替换成 style 标签', async () => {
    const html = '<link rel="stylesheet" href="./theme.css"><p>x</p>';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({ '/w/theme.css': 'body { color: red; }' }),
    });

    expect(result.inlinedCount).toBe(1);
    expect(result.html).toContain('<style>body { color: red; }</style>');
    expect(result.html).not.toContain('theme.css');
  });

  it('图片转成 data URL', async () => {
    const html = '<img src="./logo.png" alt="logo">';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({ '/w/logo.png': 'PNG' }),
    });

    expect(result.inlinedCount).toBe(1);
    expect(result.html).toContain('data:image/png;base64,');
  });

  it('读不到的资源保持原样并记入 skipped', async () => {
    const html = '<script src="./missing.js"></script>';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({}),
    });

    expect(result.inlinedCount).toBe(0);
    expect(result.skipped).toEqual(['./missing.js']);
    expect(result.html).toBe(html);
  });

  it('超过 maxAssets 的引用不再内联', async () => {
    const html =
      '<script src="./a.js"></script><script src="./b.js"></script><script src="./c.js"></script>';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({
        '/w/a.js': '1;',
        '/w/b.js': '2;',
        '/w/c.js': '3;',
      }),
      maxAssets: 1,
    });

    expect(result.inlinedCount).toBe(1);
    expect(result.skipped).toEqual(['./b.js', './c.js']);
  });

  it('外部 CDN 引用不尝试读取', async () => {
    const html = '<script src="https://cdn.example.com/x.js"></script>';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({}),
    });

    expect(result.inlinedCount).toBe(0);
    expect(result.skipped).toEqual([]);
    expect(result.html).toBe(html);
  });

  it('片段内联后仍是片段，不会升格成完整文档', async () => {
    const html = '<div id="app"></div><script src="./app.js"></script>';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({ '/w/app.js': 'void 0;' }),
    });

    expect(result.html).not.toContain('<html');
    expect(result.html).toContain('<div id="app"></div>');
  });

  it('完整文档保留 doctype，避免预览掉进 quirks mode', async () => {
    const html =
      '<!DOCTYPE html><html><head></head><body><script src="./app.js"></script></body></html>';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({ '/w/app.js': 'void 0;' }),
    });

    expect(result.html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(result.html).toContain('<html>');
  });

  it('没有可内联引用时原样返回，不重排文档', async () => {
    const html = '<p>纯文本</p>';
    const result = await inlinePreviewResources(html, {
      documentPath: '/w/index.html',
      readAsset: createReader({}),
    });

    expect(result.html).toBe(html);
    expect(result.inlinedCount).toBe(0);
  });
});
