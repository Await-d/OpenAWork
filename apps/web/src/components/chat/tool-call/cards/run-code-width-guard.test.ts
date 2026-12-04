import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * `run_code`（PTC）卡片的**宽度契约**守卫。
 *
 * 这张卡会被塞进很窄的容器：375px 手机屏、被右栏挤压的消息列、与终端面板并排的
 * 半宽布局。它内部又天然包含大量「不该换行」的内容（代码、JSON 键名、工具名），
 * 所以一旦某条规则让某个盒子按 `max-content` 撑开，横向溢出会一路传到卡片边缘，
 * 用户看到的就是「内容把显示撑宽了、冒出横向滚动条」。
 *
 * 这些规则改错 / 删掉都**不会**让任何渲染测试失败 —— 只有真机窄屏才看得出来，
 * 因此用源码扫描把契约钉在这里。
 *
 * 四条口径：
 *  ① **grid 轨道不得用 `max-content`**：`max-content` 按「不换行」的固有宽度算，
 *     模型起的长键名（`affected_files_after_normalization`）能直接撑破容器，而
 *     `overflow-wrap: anywhere` 因为没有宽度约束而不生效。必须给百分比上限。
 *  ② **卡片根必须有横向兜底**：将来新增任何元素忘了 `min-width: 0` 时，只裁在卡片内。
 *  ③ **标题行的短文本子项必须可收缩**：三个 `flex: 0 0 auto` 加起来约 200px，
 *     280px 容器里就会把 header 顶出去，而 header 没有 overflow。
 *  ④ **单行 flex 信息条必须允许换行**：耗时条 / JSON 工具条 / 代码头都是
 *     「几段短文本 + gap」，窄屏不换行就顶宽。
 */
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../css/run-code.css'),
  'utf8',
);

/**
 * 取出某个选择器的**全部**规则体（拼接）。
 *
 * 不能只取第一处：这份 CSS 有一段「宽度防护（覆盖上文同名声明）」把 `max-width`
 * 补在文件后半，`-pre` / `-json-body` 的宽度上限就长在那里。只看首次定义会误判。
 */
function readRule(selector: string): string {
  const needle = `\n${selector} {`;
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(needle, from);
    if (at === -1) {
      break;
    }
    const end = css.indexOf('}', at);
    expect(end, `规则 ${selector} 没有闭合`).toBeGreaterThan(at);
    parts.push(css.slice(at, end));
    from = at + needle.length;
  }
  expect(parts.length, `缺少规则 ${selector}`).toBeGreaterThan(0);
  return parts.join('\n');
}

describe('run_code 卡片宽度契约', () => {
  it('结论区扁平字段的 grid 轨道不得使用 max-content', () => {
    const rule = readRule('.tool-call-run-code-field');
    // max-content 会按「键名不换行」的宽度撑开轨道，长键名直接溢出卡片。
    // 断言声明值而不是整段文本：规则里允许用注释解释「为什么不用 max-content」。
    expect(rule).not.toMatch(/grid-template-columns:\s*[^;]*max-content/);
    expect(rule).toMatch(/grid-template-columns:\s*minmax\(56px,\s*45%\)/);
    // 键列必须有上限，值列必须能缩到 0。
    expect(rule).toContain('minmax(0, 1fr)');
  });

  it('卡片根带横向兜底，且用 clip 而不是 hidden', () => {
    const rule = readRule('.tool-call-run-code');
    expect(rule).toContain('min-width: 0');
    expect(rule).toContain('max-width: 100%');
    // clip 不创建滚动容器：行号列的 position: sticky 仍相对 code-body 定位。
    // 换成 hidden 会抢走那个滚动祖先，行号不再贴左。
    expect(rule).toContain('overflow-x: clip');
    expect(rule).not.toContain('overflow-x: hidden');
  });

  it('标题行的短文本子项可收缩且单行省略', () => {
    for (const selector of [
      '.tool-call-run-code-name',
      '.tool-call-run-code-meta',
      '.tool-call-run-code-elapsed',
    ]) {
      const rule = readRule(selector);
      // 不可收缩（flex: 0 0 auto）是「三个短文本加起来把 header 顶穿」的直接成因。
      expect(rule, `${selector} 不应是 flex: 0 0 auto`).not.toContain('flex: 0 0 auto');
      expect(rule, `${selector} 缺少 min-width: 0`).toContain('min-width: 0');
      expect(rule, `${selector} 缺少 max-width: 100%`).toContain('max-width: 100%');
    }
  });

  it('标题行自身有 overflow 兜底', () => {
    expect(readRule('.tool-call-run-code-header')).toContain('overflow: hidden');
  });

  it('单行信息条允许换行', () => {
    for (const selector of [
      '.tool-call-run-code-timeline-meta',
      '.tool-call-run-code-json-toolbar',
      '.tool-call-run-code-code-head',
    ]) {
      const rule = readRule(selector);
      expect(rule, `${selector} 缺少 flex-wrap`).toContain('flex-wrap: wrap');
      expect(rule, `${selector} 缺少 min-width: 0`).toContain('min-width: 0');
    }
  });

  it('结论的三个文本容器都有宽度上限', () => {
    // pre / markdown / json-body 都是 overflow:auto + 可断词，但只给 overflow 而缺
    // max-width 时，父级布局一变仍会把自身撑宽。
    for (const selector of [
      '.tool-call-run-code-pre',
      '.tool-call-run-code-markdown',
      '.tool-call-run-code-json-body',
    ]) {
      const rule = readRule(selector);
      expect(rule, `${selector} 缺少 max-width`).toContain('max-width: 100%');
    }
  });
});
