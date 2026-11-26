import { describe, expect, it } from 'vitest';
import {
  buildPreviewDocument,
  getFilePreviewKind,
  getPreviewTitle,
  isBinaryPreviewKind,
  isFullHtmlDocument,
  isNonTextPreviewKind,
} from './file-preview.js';

describe('getFilePreviewKind', () => {
  it('识别 Mermaid 图表源码文件', () => {
    expect(getFilePreviewKind('/workspace/demo/架构.mmd')).toBe('chart');
    expect(getFilePreviewKind('/workspace/demo/flow.mermaid')).toBe('chart');
    expect(getFilePreviewKind('/workspace/demo/ARCHIVE.MMD')).toBe('chart');
  });

  it('图表是文本类型，仍走文本读取路径', () => {
    expect(isNonTextPreviewKind('chart')).toBe(false);
  });

  it('识别分隔符表格文件', () => {
    expect(getFilePreviewKind('/workspace/demo/data.csv')).toBe('table');
    expect(getFilePreviewKind('/workspace/demo/data.tsv')).toBe('table');
  });

  it('识别常见纯文本类型，含点开头的配置文件', () => {
    expect(getFilePreviewKind('/workspace/demo/notes.txt')).toBe('text');
    expect(getFilePreviewKind('/workspace/demo/app.log')).toBe('text');
    expect(getFilePreviewKind('/workspace/demo/config.yaml')).toBe('text');
    expect(getFilePreviewKind('/workspace/demo/pom.xml')).toBe('text');
    expect(getFilePreviewKind('/workspace/demo/schema.sql')).toBe('text');
    expect(getFilePreviewKind('/workspace/demo/.gitignore')).toBe('text');
  });

  it('表格与纯文本都不是二进制，不需要占位提示', () => {
    expect(isBinaryPreviewKind('table')).toBe(false);
    expect(isBinaryPreviewKind('text')).toBe(false);
    expect(isNonTextPreviewKind('table')).toBe(false);
    expect(isNonTextPreviewKind('text')).toBe(false);
  });

  it('新类型有独立的预览标题', () => {
    expect(getPreviewTitle('chart')).toBe('图表预览');
    expect(getPreviewTitle('table')).toBe('表格预览');
    expect(getPreviewTitle('text')).toBe('文本预览');
  });

  it('不认识的扩展名仍返回 null', () => {
    expect(getFilePreviewKind('/workspace/demo/data.bin')).toBeNull();
  });
});

describe('isFullHtmlDocument', () => {
  it('doctype / html 开头算整份文档，其余算片段', () => {
    expect(isFullHtmlDocument('<!DOCTYPE html><p>x</p>')).toBe(true);
    expect(isFullHtmlDocument('  <html><body>x</body></html>')).toBe(true);
    expect(isFullHtmlDocument('<div>x</div>')).toBe(false);
    expect(isFullHtmlDocument('<p>x</p>\n<script>void 0;</script>')).toBe(false);
  });
});

describe('buildPreviewDocument — 脚本策略', () => {
  const html = '<div id="app"></div><script>document.title = "run";</script>';

  it('默认（allowScripts 缺省）剥离脚本：对话内未确认的代码块不执行', () => {
    expect(buildPreviewDocument('html', html)).not.toContain('document.title');
  });

  it('allowScripts: true 时保留脚本，并按真实行为执行', () => {
    const doc = buildPreviewDocument('html', html, { allowScripts: true });
    expect(doc).toContain('document.title = "run";');
  });

  it('整份文档允许脚本时同样保留，并仍然注入尺寸同步', () => {
    const doc = buildPreviewDocument(
      'html',
      '<!DOCTYPE html><html><body><script>void 1;</script></body></html>',
      { allowScripts: true },
    );
    expect(doc).toContain('<script>void 1;</script>');
    expect(doc).toContain('oaw-preview-resize');
    expect(doc).toContain('<base href="about:srcdoc"');
  });

  it('内联 on* 事件属性跟随 allowScripts', () => {
    expect(buildPreviewDocument('html', '<img src="x" onerror="void 0;">')).not.toContain(
      'onerror',
    );
    expect(
      buildPreviewDocument('html', '<img src="x" onerror="void 0;">', { allowScripts: true }),
    ).toContain('onerror');
  });

  it('meta refresh 始终被剥离（即使已允许脚本），避免预览被导航走', () => {
    const source = '<meta http-equiv="refresh" content="0;url=https://evil.example"><p>x</p>';
    const blocked = buildPreviewDocument('html', source);
    const allowed = buildPreviewDocument('html', source, { allowScripts: true });
    expect(blocked).not.toContain('http-equiv');
    expect(allowed).not.toContain('http-equiv');
  });

  it('svg 预览默认剥离脚本，不因 html 开了开关而放行', () => {
    const svg = '<svg><script>window.__svgRan = true;</script></svg>';
    // 注意不能断言「不含 <script」：尺寸同步的 RESIZE_SCRIPT 本身就是一个
    // <script>，这里要验证的是**用户内容**里的脚本没被执行。
    expect(buildPreviewDocument('svg', svg)).not.toContain('window.__svgRan');
  });

  it('javascript 预览不参与 allowScripts：它本来就是「运行这段脚本」', () => {
    const doc = buildPreviewDocument('javascript', 'const answer = 42;');
    expect(doc).toContain('const answer = 42;');
    expect(doc).toContain('preview-errors');
  });
});
