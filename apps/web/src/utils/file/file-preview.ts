import { PREVIEW_SANDBOX, stripActivePreviewContent } from './sanitize-preview-html.js';

export const DEFAULT_FILE_PREVIEW_HEIGHT = 280;
export const PREVIEW_RESIZE_MSG_TYPE = 'oaw-preview-resize';

/**
 * 工作区文件索引版本变化事件。索引轮询（`use-workspace-index-refresh`）在检测到
 * 版本变化时派发，hover 文件预览据此立即失效内容缓存——否则 Agent 写盘后
 * 重复 hover 仍会显示旧内容。
 */
export const WORKSPACE_INDEX_CHANGED_EVENT = 'oaw-workspace-index-changed';

export type FilePreviewKind =
  | 'html'
  | 'css'
  | 'javascript'
  | 'markdown'
  | 'chart'
  | 'svg'
  | 'image'
  | 'json'
  | 'table'
  | 'text'
  | 'binary-office'
  | 'binary-pdf'
  | 'binary-archive'
  | 'binary-other';

export function getCodeBlockPreviewKind(language: string | undefined): FilePreviewKind | null {
  if (language === 'html') {
    return 'html';
  }

  if (language === 'css') {
    return 'css';
  }

  if (language === 'javascript' || language === 'js') {
    return 'javascript';
  }

  return null;
}

export function getFilePreviewKind(path: string): FilePreviewKind | null {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';

  if (ext === 'html' || ext === 'htm') {
    return 'html';
  }

  if (ext === 'css') {
    return 'css';
  }

  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') {
    return 'javascript';
  }

  if (ext === 'md' || ext === 'mdx' || ext === 'markdown') {
    return 'markdown';
  }

  // Mermaid 图表源码文件。与消息内渲染共用同一套图表引擎，
  // 此前这类文件会落到下面的 null 分支，只显示「暂不支持预览」。
  if (ext === 'mmd' || ext === 'mermaid') {
    return 'chart';
  }

  if (ext === 'svg') {
    return 'svg';
  }

  if (
    ext === 'png' ||
    ext === 'jpg' ||
    ext === 'jpeg' ||
    ext === 'gif' ||
    ext === 'webp' ||
    ext === 'bmp' ||
    ext === 'ico' ||
    // 补齐常见位图格式：此前 avif / heic / jfif / apng 会落到下面的 null 分支，
    // 走 readFile 的 utf-8 解码，正是这里要避免的二进制乱码。
    // 注意不加 svgz：它是 gzip 压缩的 SVG，浏览器无法直接解码，会显示坏图。
    ext === 'avif' ||
    ext === 'heic' ||
    ext === 'heif' ||
    ext === 'jfif' ||
    ext === 'apng'
  ) {
    return 'image';
  }

  if (ext === 'json' || ext === 'jsonc') {
    return 'json';
  }

  // 分隔符表格：CSV / TSV。此前不在白名单里，工作区里的 .csv 只能落到
  // 下面的 null 分支——编辑器直接隐藏预览按钮，团队侧栏浮层则显示
  // 「暂不支持预览」，而产物侧 `canPreviewArtifact` 又把 csv 列为可预览，
  // 同一类内容两套口径。
  if (ext === 'csv' || ext === 'tsv' || ext === 'tab') {
    return 'table';
  }

  // 纯文本兜底：这些类型此前一律不可预览，但内容就是 utf-8 文本，
  // 网关 readFile 能正常返回，用不着走二进制占位。
  // 注意 `.gitignore` / `.editorconfig` / `.npmrc` 这类点开头的文件名，
  // 扩展名解析结果就是 `gitignore` / `editorconfig` / `npmrc`。
  if (
    ext === 'txt' ||
    ext === 'log' ||
    ext === 'yaml' ||
    ext === 'yml' ||
    ext === 'xml' ||
    ext === 'toml' ||
    ext === 'ini' ||
    ext === 'conf' ||
    ext === 'cfg' ||
    ext === 'env' ||
    ext === 'sql' ||
    ext === 'properties' ||
    ext === 'rst' ||
    ext === 'gitignore' ||
    ext === 'editorconfig' ||
    ext === 'dockerignore' ||
    ext === 'npmrc'
  ) {
    return 'text';
  }

  // Binary file kinds — these can't be displayed as text and the
  // server's readFile is a utf-8 decode, so any byte stream we get
  // back is mojibake. Surfacing them through a dedicated preview
  // kind lets the UI show a "binary file, can't be previewed as
  // text" panel instead of dumping garbage into the editor.
  if (
    ext === 'docx' ||
    ext === 'doc' ||
    ext === 'xlsx' ||
    ext === 'xls' ||
    ext === 'pptx' ||
    ext === 'ppt'
  ) {
    return 'binary-office';
  }

  if (ext === 'pdf') {
    return 'binary-pdf';
  }

  if (
    ext === 'zip' ||
    ext === 'tar' ||
    ext === 'gz' ||
    ext === 'tgz' ||
    ext === 'rar' ||
    ext === '7z' ||
    ext === 'bz2' ||
    ext === 'xz'
  ) {
    return 'binary-archive';
  }

  return null;
}

/**
 * True for `FilePreviewKind` values that represent non-text files.
 * Callers should not feed binary kinds through the text editor /
 * markdown preview / iframe `srcDoc` paths — those all assume
 * utf-8-decodable text.
 */
export function isBinaryPreviewKind(kind: FilePreviewKind | null): boolean {
  return (
    kind === 'binary-office' ||
    kind === 'binary-pdf' ||
    kind === 'binary-archive' ||
    kind === 'binary-other'
  );
}

export function isNonTextPreviewKind(kind: FilePreviewKind | null): boolean {
  return kind === 'image' || isBinaryPreviewKind(kind);
}

const RESIZE_SCRIPT = `<script>
(function () {
  function postHeight() {
    var h = document.documentElement.scrollHeight;
    if (h > 0) {
      parent.postMessage({ type: '${PREVIEW_RESIZE_MSG_TYPE}', height: h }, '*');
    }
  }

  postHeight();

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(postHeight).observe(document.body);
  }

  window.addEventListener('load', postHeight);

  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(postHeight).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
    });
  }
})();
<\/script>`;

/** 内容是否是一整份 HTML 文档（而非可嵌进纸面骨架的片段）。 */
export function isFullHtmlDocument(code: string): boolean {
  const trimmed = code.trimStart().slice(0, 200).toLowerCase();
  return trimmed.startsWith('<!doctype') || trimmed.startsWith('<html');
}

function buildFullPagePreview(code: string, allowScripts: boolean): string {
  const safe = stripActivePreviewContent(code, { allowScripts });
  const baseTag = '<base href="about:srcdoc" target="_blank">';

  if (/<head[\s>]/iu.test(safe)) {
    const withBase = safe.replace(/(<head[^>]*>)/iu, `$1\n    ${baseTag}`);
    return withBase.replace(/<\/body\s*>/iu, `${RESIZE_SCRIPT}\n</body>`);
  }

  if (/<html[\s>]/iu.test(safe)) {
    const withHead = safe.replace(/(<html[^>]*>)/iu, `$1\n<head>${baseTag}</head>`);
    return withHead.replace(/<\/body\s*>/iu, `${RESIZE_SCRIPT}\n</body>`);
  }

  return `<!DOCTYPE html>
<html><head>${baseTag}</head>
<body>${safe}${RESIZE_SCRIPT}</body></html>`;
}

/** `buildPreviewDocument` 的行为开关。 */
export interface BuildPreviewDocumentOptions {
  /**
   * 是否允许预览内容里的脚本执行，默认 `false`。
   *
   * 只有 HTML / SVG 预览受此开关约束（`javascript` 预览本来就是「运行这段脚本」，
   * 它的隔离由 sandbox 负责）。默认关闭是因为调用方里存在「未经用户确认就渲染」
   * 的入口（对话内代码块）；用户显式打开的文件编辑器 / 产物预览则应传 `true`。
   *
   * 无论取值如何，`meta refresh` 都会被剥离（见 `stripActivePreviewContent`）。
   */
  readonly allowScripts?: boolean;
}

export function buildPreviewDocument(
  previewKind: FilePreviewKind,
  code: string,
  options: BuildPreviewDocumentOptions = {},
): string {
  const allowScripts = options.allowScripts === true;

  if (previewKind === 'html' && isFullHtmlDocument(code)) {
    return buildFullPagePreview(code, allowScripts);
  }

  const safeCode =
    previewKind === 'html' || previewKind === 'svg'
      ? stripActivePreviewContent(code, { allowScripts })
      : code;
  const previewBody =
    previewKind === 'css'
      ? buildCssPreviewBody()
      : previewKind === 'javascript'
        ? buildJavascriptPreviewBody()
        : safeCode;
  const previewHead =
    previewKind === 'css'
      ? `<style>
${escapeForStyleTag(code)}
      </style>`
      : previewKind === 'svg'
        ? `<style>
      body {
        display: flex;
        align-items: center;
        justify-content: center;
      }
      svg {
        max-width: 100%;
        max-height: 100%;
      }
    </style>`
        : '';
  const previewScript =
    previewKind === 'javascript'
      ? `<script>
      (function () {
        const report = function (message) {
          const errorBox = document.getElementById('preview-errors');
          if (!errorBox) {
            return;
          }

          errorBox.hidden = false;
          errorBox.textContent = message;
        };

        window.addEventListener('error', function (event) {
          report('脚本执行失败：' + (event.message || '未知错误'));
        });

        try {
${escapeForInlineScript(code)}
        } catch (error) {
          report('脚本执行失败：' + (error && error.message ? error.message : String(error)));
        }
      })();
      <\/script>`
      : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <base href="about:srcdoc" target="_blank">
    <style>
      :root {
        color-scheme: light;
      }

      * {
        box-sizing: border-box;
      }

      html,
      body {
        margin: 0;
        min-height: 100%;
        /*
         * 沙箱文档是独立文档，不继承宿主的 CSS 变量：这里必须是字面色值，
         * 引用 var(--*) 会在 iframe 内解析失败并退化为透明底 + 初始黑字
         * （暗色主题下即「近黑底黑字」）。预览画布固定为浅色纸面 + 深色正文，
         * 在全部主题下都稳定可读。
         */
        background: #ffffff;
        color: #1a1a1a;
      }

      body {
        padding: 12px;
        font-family: 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif;
      }
    </style>
    ${previewHead}
  </head>
  <body>
${previewBody}
    ${previewScript}
    ${RESIZE_SCRIPT}
  </body>
</html>`;
}

export function getPreviewBadgeLabel(previewKind: FilePreviewKind): string {
  if (previewKind === 'css') {
    return '样式预览';
  }

  if (previewKind === 'javascript') {
    return '脚本预览';
  }

  if (previewKind === 'markdown') {
    return 'Markdown 预览';
  }

  if (previewKind === 'chart') {
    return '图表预览';
  }

  if (previewKind === 'svg') {
    return 'SVG 预览';
  }

  if (previewKind === 'image') {
    return '图片预览';
  }

  if (previewKind === 'json') {
    return 'JSON 预览';
  }

  if (previewKind === 'table') {
    return '表格预览';
  }

  if (previewKind === 'text') {
    return '文本预览';
  }

  return '静态预览';
}

export function getPreviewTitle(previewKind: FilePreviewKind): string {
  if (previewKind === 'css') {
    return 'CSS 预览';
  }

  if (previewKind === 'javascript') {
    return 'JavaScript 预览';
  }

  if (previewKind === 'markdown') {
    return 'Markdown 预览';
  }

  if (previewKind === 'chart') {
    return '图表预览';
  }

  if (previewKind === 'svg') {
    return 'SVG 预览';
  }

  if (previewKind === 'image') {
    return '图片预览';
  }

  if (previewKind === 'json') {
    return 'JSON 格式化预览';
  }

  if (previewKind === 'table') {
    return '表格预览';
  }

  if (previewKind === 'text') {
    return '文本预览';
  }

  return 'HTML 预览';
}

export function getPreviewSandbox(_previewKind: FilePreviewKind): string {
  return PREVIEW_SANDBOX;
}

function escapeForStyleTag(code: string): string {
  return code.replace(/<\/style/giu, '<\\/style');
}

function escapeForInlineScript(code: string): string {
  return code.replace(/<\/script/giu, '<\\/script');
}

function buildCssPreviewBody(): string {
  return `<main class="oa-css-preview-shell">
  <section class="oa-css-preview-hero">
    <span class="oa-css-preview-kicker">CSS Preview</span>
    <h1>前端样式效果预览</h1>
    <p>当前展示的是一组固定示例元素，方便直接观察颜色、层次、圆角、阴影与排版变化。</p>
    <div class="oa-css-preview-actions">
      <button class="demo-button" type="button">主按钮</button>
      <a class="demo-link" href="https://example.com">辅助链接</a>
    </div>
  </section>
  <section class="oa-css-preview-grid">
    <article class="oa-css-preview-card demo-card">
      <strong>统计卡片</strong>
      <p>支持观察容器、标题、正文与 badge 的样式组合。</p>
      <span class="oa-css-preview-badge">新增能力</span>
    </article>
    <article class="oa-css-preview-card demo-card">
      <label class="oa-css-preview-field demo-field">
        <span>搜索输入</span>
        <input class="demo-input" type="text" placeholder="输入关键字" />
      </label>
      <ul>
        <li>列表项 A</li>
        <li>列表项 B</li>
        <li>列表项 C</li>
      </ul>
    </article>
  </section>
</main>`;
}

function buildJavascriptPreviewBody(): string {
  return `<main class="oa-js-preview-shell demo-shell">
  <section class="oa-js-preview-stage demo-card">
    <span class="oa-js-preview-kicker">JavaScript Preview</span>
    <h1 id="preview-title">脚本预览基座</h1>
    <p id="preview-copy">这里是隔离沙箱中的演示 DOM，可供脚本直接操作。</p>
    <div class="oa-js-preview-actions">
      <button id="preview-button" class="demo-button" type="button">主按钮</button>
      <span id="preview-badge" class="oa-css-preview-badge">待运行</span>
    </div>
    <pre id="preview-errors" hidden></pre>
  </section>
</main>`;
}
