/**
 * `/skills` 布局验收入口：把真实列组件按页面结构拼起来，数据来自夹具。
 *
 * 为什么要 harness 而不是直接开页面：三栏布局的缺陷全部来自「固定列宽 + 内容宽度」，
 * 必须能在真实 Chromium 里量出各元素的位置，且不能被接口状态干扰。
 * `SkillsCatalogList` / `SkillsDetailPanel` / `SkillsMetaPanel` 都是纯 props 组件，
 * 这里拼出来的 DOM 与 `SkillsPage` 的渲染结果一致。
 */

import { createRoot } from 'react-dom/client';
import { SkillsCatalogList } from '../src/components/skills/skills-catalog-list.js';
import { SkillsDetailPanel } from '../src/components/skills/skills-detail-panel.js';
import { SkillsMetaPanel } from '../src/components/skills/skills-meta-panel.js';
import { SkillsPageHeader } from '../src/components/skills/skills-page-header.js';
import { MARKET_DETAIL, MARKET_ROWS, MARKET_TOTAL } from './skills-console-fixtures.js';
import '../src/index.css';
import '../src/styles/layout-tokens.css';
// 刻意把页面 CSS 放在共享 `console-surfaces.css` 之前：生产构建里共享样式在独立
// chunk 中、晚于页面 chunk 加载，两者同特异性时后者会反超前者（曾经把
// `.skills-search` 的 `flex: none` 压成 `flex: 1 1 220px`，列表只剩 4 行）。
// 这里按生产顺序加载，真机验收才能捕获“改回单类名”的回归。
import '../src/components/skills/skills-page.css';
import '../src/styles/console-surfaces.css';

document.documentElement.dataset.theme = 'carbon';
document.documentElement.dataset.mode = new URLSearchParams(location.search).get('mode') ?? 'dark';

const noop = () => undefined;

function Harness() {
  const row = MARKET_ROWS[0]!;
  return (
    <div className="skills-console">
      <SkillsPageHeader
        marketTotal={MARKET_TOTAL}
        installedCount={26}
        sourceCount={42}
        updateCount={0}
        busy={false}
        onRefresh={noop}
      />

      <div className="skills-workbench">
        <SkillsCatalogList
          activeTab="market"
          updateCount={0}
          onTabChange={noop}
          query=""
          onQueryChange={noop}
          onSearch={noop}
          rows={MARKET_ROWS}
          loading={false}
          error={null}
          selectedId={row.id}
          onSelect={noop}
          currentPage={1}
          total={MARKET_TOTAL}
          pageSize={MARKET_ROWS.length}
          onPageChange={noop}
          onCheckUpdates={noop}
          onRescan={noop}
          busy={false}
        />

        <SkillsDetailPanel
          tab="market"
          row={row}
          detail={MARKET_DETAIL}
          detailLoading={false}
          busy={false}
          onInstall={noop}
          onToggle={noop}
          onUpdate={noop}
          onUninstall={noop}
        />

        <SkillsMetaPanel
          tab="market"
          row={row}
          detail={MARKET_DETAIL}
          registrySources={[]}
          installSourceId=""
          onInstallSourceChange={noop}
          onAddSource={noop}
          onRemoveSource={noop}
          onToggleSource={noop}
        />
      </div>
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('skills console harness 缺少 root');

/**
 * 复刻外壳：`LayoutClassic` / `LayoutFusion` 给页面的容器是
 * `flex:1; overflow:hidden; display:flex`，`--rail` / `--titlebar` 用于模拟左侧图标栏与
 * 顶部标签栏占位，好让页面可用宽高与真机一致。
 */
function Shell() {
  const params = new URLSearchParams(location.search);
  const rail = Number(params.get('rail') ?? '40');
  const titlebar = Number(params.get('titlebar') ?? '40');
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100dvh', overflow: 'hidden' }}>
      {titlebar > 0 ? (
        <div style={{ height: titlebar, flex: 'none', background: 'var(--bg-raised)' }} />
      ) : null}
      <div style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {rail > 0 ? (
          <div style={{ width: rail, flex: 'none', background: 'var(--bg-raised)' }} />
        ) : null}
        <main
          style={{
            display: 'flex',
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            position: 'relative',
          }}
        >
          <Harness />
        </main>
      </div>
    </div>
  );
}

createRoot(root).render(<Shell />);
