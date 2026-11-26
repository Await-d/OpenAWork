/**
 * 预览 iframe 的内容净化与隔离配置。
 *
 * 抽成共享模块是因为 `utils/file/file-preview.ts`（文件编辑器预览）与
 * `components/chat/markdown/markdown-message-content.tsx`（对话内代码块预览）
 * 各自维护了一份**完全相同**的 `stripScriptTags` / `getPreviewSandbox`，两处
 * 独立演化正是「同一缺陷修一处漏一处」的根源。
 */

/**
 * 预览 iframe 的 sandbox 取值。
 *
 * 必须保留 `allow-scripts`：高度同步用的 `RESIZE_SCRIPT` 本身就是注入进去的
 * `<script>`，去掉它预览框就再也拿不到正确高度。HTML 预览的「运行脚本」能力
 * 也复用它——用户脚本与 `RESIZE_SCRIPT` 跑在同一个开关下。
 *
 * **绝不能**追加 `allow-same-origin`。预览文档来自模型输出 / 工作区文件，
 * 同源意味着它可以直接读宿主的 `localStorage`——而 `accessToken`、`refreshToken`
 * 正是由 zustand `persist` 落在那里的（`stores/auth/auth.ts`）。一旦同源，
 * 任意一段被预览的脚本都能带着用户身份调用整套网关 API，沙箱等于不存在。
 *
 * 不给 `allow-same-origin` 后，预览文档处于不透明源（opaque origin）：
 * 读不到宿主 DOM / localStorage / cookie，也无法操作 `top`；脚本能做的只有
 * 「操作自己的文档 + 对外发网络请求」。配合「不提供 allow-top-navigation /
 * allow-popups / allow-forms / allow-downloads」，跳转、弹窗、提交、下载也都被
 * 浏览器层挡住，因此不需要在 HTML 里再做伪协议清洗来兜这些动作。
 */
export const PREVIEW_SANDBOX = 'allow-scripts';

/** 是否放行预览内容里的脚本。 */
export interface StripPreviewOptions {
  /**
   * 允许脚本执行。
   *
   * - `false`（缺省）：剥离 `<script>`、`on*` 事件属性与可执行伪协议，
   *   预览只呈现静态结构。用于「对话内代码块」这类**未经用户确认**的入口。
   * - `true`：以上剥离全部跳过，页面按真实行为执行。用于用户显式打开预览的
   *   文件编辑器 / 产物预览，以及对话内点击「运行脚本」之后。
   *
   * 安全边界不依赖这个开关，而依赖 `PREVIEW_SANDBOX` 的不透明源隔离：即便
   * `true`，脚本也拿不到宿主身份。开关只是「要不要跑」的产品语义。
   */
  allowScripts?: boolean;
}

/**
 * 剥离文档中的可执行内容。
 *
 * 仅用于 `html` / `svg` 预览；`javascript` 预览是**故意**要执行用户脚本的，
 * 不走这里。
 *
 * 旧实现只删「成对闭合的 `<script>…</script>`」，有两个缺口：
 * 1. `<script/src="x">` —— `<script` 后是 `/`，不匹配 `[\s>]`，标签连同内容留存；
 * 2. 从不处理内联事件处理器 —— `<img src=x onerror=...>` 会照常执行（旧实现
 *    也从不剥离**无引号**的 `on*=`）。
 *
 * `allowScripts: true` 时上述四条清洗全部跳过（脚本既然被授权执行，删 `on*=`
 * 只会让「有的事件能跑、有的不能跑」变成难以解释的行为差异），但 `meta refresh`
 * 仍然会被移除：它唯一的作用是把预览框导航到别的页面，预览场景没有这个需求，
 * 而一次误跳会让用户以为预览坏了。
 */
export function stripActivePreviewContent(html: string, options: StripPreviewOptions = {}): string {
  const withoutMetaRefresh = html.replace(
    /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/giu,
    '',
  );

  if (options.allowScripts === true) {
    return withoutMetaRefresh;
  }

  return (
    withoutMetaRefresh
      // 成对闭合的 script（`$` 分支兜底覆盖未闭合的情况）
      .replace(/<script\b[\s\S]*?(<\/script\s*>|$)/giu, '')
      // 残留的开标签：`<script>` / `<script/>` / `<script/src=...>`
      .replace(/<script\b[^>]*>?/giu, '')
      // 任何 on* 事件属性：双引号、单引号、无引号都覆盖
      .replace(/\son[a-z][a-z0-9:-]*\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/giu, '')
      // javascript: / vbscript: 伪协议，以及可执行的 data:text/html
      .replace(
        /\s(href|src|xlink:href|action|formaction)\s*=\s*("|')?\s*(javascript|vbscript|data:text\/html)[^"'\s>]*("|')?/giu,
        '',
      )
  );
}
