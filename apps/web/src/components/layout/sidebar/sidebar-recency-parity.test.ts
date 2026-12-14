/**
 * 两套布局的「最近活跃窗口」口径守卫。
 *
 * 侧栏默认只渲染「昨天 00:00 起」活跃过的会话，更早的收进组底部按钮——这套裁剪
 * 必须在**经典布局**（`AppSidebar`）与**融合布局**（`FusionSidebarChatGroupSection`）
 * 上同时生效。曾经只有融合侧栏接了裁剪，经典布局把整个工作区的会话一次性铺开：
 * 同一个用户在两种布局之间切换，看到的是「一边收起、一边全量」两套行为。
 *
 * 为什么用源码扫描而不是渲染测试：这两个侧栏的渲染依赖 useSessions / 路由 / 多个
 * Zustand store / web-client，组件级测试要 mock 一大片且极易随实现漂移；而本守卫
 * 关心的是「接线是否还在」，一条字符串断言就能挡住「有人顺手把裁剪删了」这类回退。
 * 与 `natural-language-summary-coverage.test.ts` 的台账式守卫同源。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

const CLASSIC_SIDEBAR = '../AppSidebar.tsx';
const FUSION_SIDEBAR = '../fusion/FusionSidebarChatGroupSection.tsx';

describe('侧栏最近活跃窗口：两套布局同口径', () => {
  it.each([
    ['经典侧栏', CLASSIC_SIDEBAR],
    ['融合侧栏', FUSION_SIDEBAR],
  ])('%s 接了裁剪 hook、渲染裁剪后的树、并提供「显示更早」入口', (_label, path) => {
    const source = readSource(path);

    // ① 裁剪 hook 必须被调用（漏了 = 该布局全量渲染）。
    expect(source).toContain('useSessionRecencyTrim(');
    // ② 渲染的必须是裁剪后的根节点，不能退回原始 roots。
    expect(source).toContain('recencyTrim.roots.map(');
    // ③ 底部必须给「还有更早的会话」留出口。
    expect(source).toContain('<SessionOlderToggle');
    // ④ 搜索态必须关闭窗口，否则「明明记得有这条会话却搜不到」。
    expect(source).toMatch(/disabled:\s*[^,]*[Ss]earch/);
  });

  it('经典侧栏不再引用已删除的 SessionSidebar（死文件不得复活）', () => {
    const source = readSource(CLASSIC_SIDEBAR);

    expect(source).not.toContain("from './sidebar/SessionSidebar.js'");
  });
  it.each([
    ['经典侧栏', CLASSIC_SIDEBAR],
    ['融合侧栏', FUSION_SIDEBAR],
  ])('%s 在本地窗口放完后提供「从服务端加载更早」的入口', (_label, path) => {
    const source = readSource(path);

    // 服务端分页（游标）是本地窗口之外的第二级：少了它，>100 条的会话永远取不到。
    //
    // 而且必须是**分组作用域**：按钮渲染在每个工作区分组底部，续页若不带上该分组的
    // 工作区，在 A 组底下点一下拉回来的是全局更早一页——A 可能一条都不多，新行全落到
    // B / C 分组里。这条断言锁住「分组的 workspacePath 真的被传进续页」。
    expect(source).toContain('hasMoreSessionsFor');
    expect(source).toContain('<SessionLoadMoreToggle');
    expect(source).toContain('isLoadingMoreSessions');
    expect(source).toContain('workspacePath: group.workspacePath');
  });

  it('会话管理页同样接了服务端分页（不是只有侧栏能翻历史）', () => {
    const source = readSource('../../../pages/sessions-page/SessionsPage.tsx');

    expect(source).toContain('listPage(');
    expect(source).toContain('nextSessionCursor');
    expect(source).toContain('<SessionLoadMoreToggle');
  });

  it('useSessions 走分页接口，并对外暴露游标状态与续页动作', () => {
    const source = readSource('../../../hooks/workspace/useSessions.ts');

    // 只用 `list()` 永远拿不到第二页——续页必须走 `listPage` + cursor。
    // 两个作用域的游标（列表级 `nextSessionListCursor` / 分组级 `sessionListCursorByScope`）
    // 都汇进 `cursorToken` 再交给 `listPage`，这里锁住那条通道还在。
    expect(source).toContain('listPage(');
    expect(source).toContain('cursorToken');
    expect(source).toContain('hasMoreSessions:');
    expect(source).toContain('loadMoreSessions,');
    // 分组级游标与列表级续页分开存：一条全局游标表达不了「A 组还有、B 组到底了」。
    expect(source).toContain('sessionListCursorByScope');
    expect(source).toContain('hasMoreSessionsFor');
    // 历史页与第一页分开存：混在一起会被每 15s 的兜底刷新整段收回。
    expect(source).toContain('extraSessions');
    expect(source).toContain('mergeSessionPages(');
  });
});
