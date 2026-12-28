import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 守卫：TeamPageV2 的手机端顶栏不得再把 3D 入口 / 运行状态操作（暂停全部）藏掉。
 *
 * 手机端没有 leadingSlot / trailingSlot：运行状态不再单独占一行（centerSlot 仅桌面 /
 * 平板渲染），对话 tab 的暂停 / 恢复走状态横幅 rightSlot，其它 tab 走导航行操作区；
 * 3D 入口由 showOffice 控制。这几处任一被改回旧门禁，手机端就会重新看不见 3D 或暂停。
 */

const SOURCE = readFileSync(resolve(process.cwd(), 'src/pages/team/views/TeamPageV2.tsx'), 'utf8');
const RUNTIME_CSS = readFileSync(
  resolve(process.cwd(), 'src/pages/team/runtime/styles/team-runtime.css'),
  'utf8',
);

describe('TeamPageV2 · 手机端顶栏控制守卫', () => {
  it('3D 入口不再被移动端隐藏', () => {
    expect(SOURCE).not.toContain('const showOffice = !isMobile');
    expect(SOURCE).toContain('const showOffice = true');
  });

  it('手机端不再用独立状态行，运行控制改走横幅 / 导航行操作区', () => {
    expect(SOURCE).not.toContain('!isClassicWorkbench || isMobile ? (');
    expect(SOURCE).toContain('!isMobile && !isClassicWorkbench ? (');
    expect(SOURCE).toContain("isClassicWorkbench || (isMobile && middleTab === 'conversation')");
    expect(SOURCE).toContain('TeamRuntimeActionButton');
    expect(SOURCE).toContain('conversationRunStateActions={');
    expect(SOURCE).toContain("isMobile && (isClassicWorkbench || middleTab !== 'conversation')");
  });
});

describe('TeamPageV2 · 手机端主面板底部留白守卫', () => {
  it('不再为已移除的底部导航条预留 72px 空白', () => {
    // team 页没有移动端底部导航条；composer 的底距与安全区由 ChatComposer.css 处理。
    // 历史上为底栏预留的 72px 会在手机端输入框下方留出一截空白，不得回退。
    expect(RUNTIME_CSS).not.toContain('padding-bottom: calc(72px + env(safe-area-inset-bottom))');
    const mobileMainPaneRule =
      /\.team-v2-root\[data-breakpoint='mobile'\]\s+\.team-v2-pane--main\s*\{[^}]*\}/.exec(
        RUNTIME_CSS,
      )?.[0] ?? '';
    expect(mobileMainPaneRule).not.toContain('padding-bottom');
  });
});
