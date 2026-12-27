import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  SPLIT_MIN_CONTAINER_WIDTH,
  UnifiedCodeDiff,
  type DiffChangeBlock,
  type UnifiedCodeDiffLineComments,
} from '@openAwork/shared-ui';
import type { ReviewPanelFileGroup } from './review-panel-file-groups.js';
import type { DiffViewMode } from './review-panel-model.js';
import type { ReviewPanelBlockRevertTarget } from './use-review-panel-block-revert.js';
import { ReviewPanelDiffFileSwitcher } from './ReviewPanelDiffFileSwitcher.js';
import { ReviewPanelDiffFloatingBar } from './ReviewPanelDiffFloatingBar.js';
import { ReviewPanelEmptyState } from './ReviewPanelEmptyState.js';

export function ReviewPanelDiffPreview({
  busy = false,
  canAccept = true,
  canReject = true,
  diffViewMode,
  fileGroups,
  lineComments,
  onAccept,
  onChangeViewMode,
  onReject,
  onRevertBlock,
  onSelectFile,
  pending = false,
  pendingDecision = null,
  revertDisabled = false,
  revertPending = null,
  selectedGroup,
}: {
  readonly busy?: boolean;
  /** 当前文件是否还能提交「保留」；不传浮条时不使用。 */
  readonly canAccept?: boolean;
  /** 当前文件是否还能提交「撤销」；不传浮条时不使用。 */
  readonly canReject?: boolean;
  readonly diffViewMode: DiffViewMode;
  /**
   * 代码区顶部的文件切换器数据（当前审查范围内的全部文件）。
   *
   * 不传时退回 `UnifiedCodeDiff` 自带的只读 header——这个入口是为审查面板加的，
   * 其它宿主（工具卡内嵌 diff）不需要切文件。
   */
  readonly fileGroups?: readonly ReviewPanelFileGroup[];
  /** 行级评论入口（仅 unified 布局生效）。 */
  readonly lineComments?: UnifiedCodeDiffLineComments;
  /** 与左侧列表共用同一个选中态；两侧写的是同一份 `selectedFilePath`。 */
  readonly onSelectFile?: (file: string) => void;
  /** 「保留」= 接受该文件的全部变更。与 `onReject` / `onChangeViewMode` 同时传入才渲染浮条。 */
  readonly onAccept?: () => void;
  readonly onChangeViewMode?: (mode: DiffViewMode) => void;
  /** 「撤销」= 拒绝并回滚到本次会话开始前。 */
  readonly onReject?: () => void;
  /** 传入后每个变更块都会带一个「回滚此块」按钮。 */
  readonly onRevertBlock?: (group: ReviewPanelFileGroup, block: DiffChangeBlock) => void;
  readonly pending?: boolean;
  readonly pendingDecision?: 'accepted' | 'rejected' | null;
  readonly revertDisabled?: boolean;
  /** 正在回滚的块（**带文件名**，否则两个文件的 `block:0` 会互相误判为处理中）。 */
  readonly revertPending?: ReviewPanelBlockRevertTarget | null;
  readonly selectedGroup: ReviewPanelFileGroup | null;
}) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const jumpNonceRef = useRef(0);
  const [containerWidth, setContainerWidth] = useState(0);

  const fileKey = selectedGroup?.file ?? '';
  /**
   * 导航状态与「哪个文件 + 哪种布局」绑定，读取时按 key 判是否失效。
   *
   * **不能用 effect 在切换时清零**：子组件的 layout effect 先于父组件执行，
   * 清零会把子组件刚上报的块数覆盖成 0，浮条会永远显示「—」。
   */
  const navigationKey = `${diffViewMode}\u0000${fileKey}`;
  const [navigation, setNavigation] = useState<{
    readonly count: number;
    readonly index: number;
    readonly key: string;
  }>({ count: 0, index: 0, key: '' });
  const [jumpState, setJumpState] = useState<{
    readonly index: number;
    readonly key: string;
    readonly nonce: number;
  } | null>(null);

  const changeCount = navigation.key === navigationKey ? navigation.count : 0;
  const activeChangeIndex = navigation.key === navigationKey ? navigation.index : 0;
  const jumpRequest =
    jumpState !== null && jumpState.key === navigationKey
      ? { index: jumpState.index, nonce: jumpState.nonce }
      : null;

  /** 新 key 的首次上报要把旧文件的计数一并归零，否则会出现「3/1」这种越界计数。 */
  const updateNavigation = (patch: { readonly count?: number; readonly index?: number }): void => {
    setNavigation((previous) =>
      previous.key === navigationKey
        ? { ...previous, ...patch }
        : { count: 0, index: 0, key: navigationKey, ...patch },
    );
  };
  /**
   * 浮条需要知道面板当前有多宽：`左右对比` 在窄栏里会挤成横向滚动，
   * 与其让用户点了才发现，不如提前把入口置灰并说明原因。
   */
  useLayoutEffect(() => {
    const element = sectionRef.current;
    if (!element) {
      return;
    }
    const measure = (): void => {
      setContainerWidth(element.getBoundingClientRect().width);
    };
    measure();
    // jsdom / SSR 没有 ResizeObserver：保留首帧测量结果即可。
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fileKey]);

  /**
   * 切文件或切布局必须复位导航状态。
   *
   * 上一个文件的「第 3 处」在新文件里没有意义；而 split 布局下组件不上报块数，
   * 旧索引会一直停在越界值上。复位由 `navigationKey` 在读取侧完成（见上），
   * 不在这里用 effect——那会与子组件的上报抢同一帧并把它抹掉。
   */
  if (!selectedGroup) {
    return (
      <section aria-label="Diff 预览" className="review-panel-diff-preview" ref={sectionRef}>
        <ReviewPanelEmptyState>选择文件后查看 Diff。</ReviewPanelEmptyState>
      </section>
    );
  }

  const group = selectedGroup;
  const merged = group.merged;
  const splitAvailable = containerWidth >= SPLIT_MIN_CONTAINER_WIDTH;
  /**
   * 宽度不足时「左右对比」自动退回上下，而不是留一条横向滚动条。
   *
   * 用户的选择（`diffViewMode`）必须保留——拖宽后要自动生效；这里只改「此刻实际怎么渲染」。
   * 副作用是降级期间块级回滚与变更导航重新可用，因为它们都依赖 unified 编排。
   *
   * 这三行**必须排在 `renderBlockAction` 之前**：那里要读 `effectiveViewMode`，
   * 放到后面会撞上 `const` 的暂时性死区。
   */
  const degradedToUnified = diffViewMode === 'split' && !splitAvailable;
  const effectiveViewMode: DiffViewMode = degradedToUnified ? 'unified' : diffViewMode;
  /**
   * 块级回滚只在 `unified` 布局提供。
   *
   * split 布局消费的是未编排的解析结果（`DiffRow[]`），其中没有 `blockId`——
   * 硬要在双栏里做块操作就得重写解析层。切回统一视图即可，按钮上的说明会告诉用户。
   */
  const renderBlockAction =
    onRevertBlock !== undefined && effectiveViewMode === 'unified'
      ? (block: DiffChangeBlock): ReactNode => {
          const pendingRevert =
            revertPending?.file === group.file && revertPending.blockId === block.id;
          return (
            <button
              aria-label={`回滚 ${group.file} 第 ${block.startLine ?? 1} 行起的这处变更`}
              className="review-panel-diff-block-revert"
              disabled={revertDisabled || pendingRevert}
              onClick={() => onRevertBlock(group, block)}
              title="把这一处变更恢复成变更前的内容，文件里的其它变更保留"
              type="button"
            >
              {pendingRevert ? '回滚中…' : '回滚此块'}
            </button>
          );
        }
      : undefined;

  const showFloatingBar =
    onAccept !== undefined && onReject !== undefined && onChangeViewMode !== undefined;
  const fileSwitcher =
    fileGroups !== undefined && onSelectFile !== undefined && fileGroups.length > 0 ? (
      <ReviewPanelDiffFileSwitcher
        activeFile={merged.file}
        additions={merged.additions}
        deletions={merged.deletions}
        files={fileGroups.map((item) => item.file)}
        onSelect={onSelectFile}
      />
    ) : null;

  /** 跳到第 `index` 处；越界一律收敛到 [0, count-1]，连续点「下一处」不会把计数顶出范围。 */
  const requestJump = (index: number): void => {
    const clamped = Math.min(Math.max(index, 0), Math.max(changeCount - 1, 0));
    jumpNonceRef.current += 1;
    setJumpState({ index: clamped, key: navigationKey, nonce: jumpNonceRef.current });
  };

  return (
    <section aria-label="Diff 预览" className="review-panel-diff-preview" ref={sectionRef}>
      {fileSwitcher}
      <UnifiedCodeDiff
        afterText={merged.after ?? ''}
        beforeText={merged.before ?? ''}
        changeNavigation={
          showFloatingBar
            ? {
                jumpRequest,
                onActiveIndexChange: (index) => updateNavigation({ index }),
                onBlockCountChange: (count) => updateNavigation({ count }),
              }
            : undefined
        }
        chrome="minimal"
        filePath={merged.file}
        hideHeader={fileSwitcher !== null}
        lineComments={lineComments}
        maxHeight="fill"
        renderChangeBlockAction={renderBlockAction}
        revealFirstChange
        viewMode={effectiveViewMode}
      />
      {showFloatingBar ? (
        <ReviewPanelDiffFloatingBar
          activeChangeIndex={activeChangeIndex}
          busy={busy}
          canAccept={canAccept}
          canReject={canReject}
          changeCount={changeCount}
          degradedToUnified={degradedToUnified}
          diffViewMode={diffViewMode}
          onAccept={onAccept}
          onChangeViewMode={onChangeViewMode}
          onGoNext={() => requestJump(activeChangeIndex + 1)}
          onGoPrev={() => requestJump(activeChangeIndex - 1)}
          onReject={onReject}
          pending={pending}
          pendingDecision={pendingDecision}
          splitAvailable={splitAvailable}
        />
      ) : null}
    </section>
  );
}
