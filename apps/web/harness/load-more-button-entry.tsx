/**
 * 「加载更多」按钮真实布局验收 harness。
 *
 * 渲染的是真实组件（`apps/web/src/components/chat/load-more-button.tsx`），宿主按
 * 产品的真实形态搭：`display: flex; flex-direction: column` + 固定宽度容器
 * （右栏 230 / 窄面板 320 / 对话内容列 860 / 极端 140）。四档宽度用来锁住三件事：
 *   ① 任何宽度下都只有**一行**（旧实现 `white-space: normal` + 过大的字号会折成两行）
 *   ② 不被 flex 宿主拉到满宽（旧实现看起来像输入框）
 *   ③ 极端窄宽度下由动作名承担省略，剩余量保持完整
 *
 * 运行方式见同目录 `README.md`。
 */
import { createRoot } from 'react-dom/client';
// 真实 token 直接来自产品样式表：间距 / 圆角若在 harness 里缺失，
// `padding: var(--spacing-1) var(--spacing-2)` 会静默失效（IACVT），
// 量到的就不是真实几何，断言会变成假绿。
import '../src/styles/layout-tokens.css';
import { LoadMoreButton, LoadMoreChevronIcon } from '../src/components/chat/load-more-button.js';

declare global {
  interface Window {
    __loadMoreButtonHarness?: { clicks: number };
  }
}
window.__loadMoreButtonHarness = { clicks: 0 };

const HOST_WIDTHS = [
  { width: 230, label: '右栏面板 230' },
  { width: 320, label: '窄面板 320' },
  { width: 860, label: '对话内容列 860' },
  { width: 140, label: '极端 140（文案放不下）' },
  { width: 110, label: '极端 110（必须省略）' },
] as const;

const THEMES = [
  { theme: 'dark', label: 'Aurora Dark' },
  { theme: 'light', label: 'Aurora Light' },
] as const;

function ThemeBlock({ theme, label }: { theme: string; label: string }) {
  return (
    <section className={`theme-block theme-${theme}`} data-theme={theme}>
      <div className="theme-title">{label}</div>
      {/*
       * 探针：每个 token 用**与组件相同的消费方式**解析（描边色用 border-color、
       * 文字色用 color、底色用 background-color），这样验证脚本比对的
       * 是同一类计算值的序列化结果，不会因为不同的序列化路径误判。
       */}
      <span
        data-probe="border-emphasis"
        style={{ display: 'none', border: '1px solid var(--border-emphasis)' }}
      />
      <span
        data-probe="border-strong"
        style={{ display: 'none', border: '1px solid var(--border-strong)' }}
      />
      <span data-probe="fg-muted" style={{ display: 'none', color: 'var(--fg-muted)' }} />
      <span data-probe="fg-default" style={{ display: 'none', color: 'var(--fg-default)' }} />
      <span data-probe="bg-hover" style={{ display: 'none', backgroundColor: 'var(--bg-hover)' }} />
      {HOST_WIDTHS.map((entry) => (
        <div
          key={entry.width}
          className="host"
          data-case={entry.width}
          data-width={entry.width}
          style={{ width: entry.width }}
        >
          <div className="case-label">{entry.label}</div>
          <LoadMoreButton
            label="加载更多子代理"
            remaining={7}
            onClick={() => {
              if (window.__loadMoreButtonHarness) window.__loadMoreButtonHarness.clicks += 1;
            }}
            icon={<LoadMoreChevronIcon />}
          />
        </div>
      ))}
    </section>
  );
}

function App() {
  return (
    <>
      {THEMES.map((entry) => (
        <ThemeBlock key={entry.theme} theme={entry.theme} label={entry.label} />
      ))}
    </>
  );
}

const container = document.getElementById('root');
if (!container) throw new Error('harness root missing');
createRoot(container).render(<App />);
