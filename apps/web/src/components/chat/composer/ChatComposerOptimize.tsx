/**
 * ChatComposerOptimize — 提示词优化结果面板（错误提示 + 候选对比）。
 *
 * ## 为什么不是「把候选平铺出来」
 *
 * 网关返回的是 `PromptOptimizerResult`：默认 3 个候选，每个 `text` 是**完整的优化后
 * 提示词**（候选 2/3 还是 LangGPT 结构，带 `## Role` / `## Constraints` 这类小节）。
 * 初版把它当成三张卡片平铺，实测（375px 视口）面板高 **1123px**、宿主只有 520px ——
 * 前两个候选整段被挤到可视区外，用户只看得到最后一个，也就无从「比较」。
 *
 * 现在的形态按「一次只比一个」设计：
 *   1. 顶部**原文对照条**（可展开）—— 没有它，用户根本看不出「优化器改了什么」；
 *   2. **候选 tab** —— 一次只渲染一个候选正文，面板高度与候选数量解耦；
 *   3. 正文区**限高 + 内部滚动**，小节标题 / 列表按结构渲染（不再露裸 `##`）；
 *   4. 底部固定：改进点 + 字数 + 评估 / 使用按钮 —— 滚动正文时操作入口始终在。
 *
 * 面板总高封顶 `min(62vh, 560px)`：它夹在消息区与输入框之间，再高就会把消息区挤没。
 */

import { useMemo, useState, type ReactNode, type RefObject } from 'react';
import type { PromptCandidate, PromptOptimizerResult } from '@openAwork/web-client';
import type { ComposerOptimizeError } from './composer-optimize-error.js';
import { PromptSectionList } from './composer-optimize-prompt.js';
import { countPromptChars, parsePromptSections } from './prompt-preview-sections.js';

export interface ChatComposerOptimizeProps {
  optimizeError: ComposerOptimizeError | null;
  optimizeResult: PromptOptimizerResult | null;
  optimizePopoverRef: RefObject<HTMLDivElement | null>;
  onClearError: () => void;
  onClose: () => void;
  onSelectCandidate: (candidate: PromptCandidate) => void;
  onRetryOptimize?: () => void;
  /** 对单个候选发起评估（prompt-only），渲染评估面板。 */
  onEvaluateCandidate?: (candidate: PromptCandidate) => void;
  /** 正在评估的候选 id。 */
  evaluatingCandidateId?: string | null;
  /** 评估结果面板（评分/维度/补丁计划），由 ChatComposer 构造。 */
  evaluatePanel?: ReactNode;
  /**
   * 评估结果是否已经产出。
   *
   * 这个信号不是装饰：评估面板（`ChatComposerEvaluate`）有 4 项维度 + 建议列表 +
   * 最多若干补丁卡，实测在 375px 下高 **771px**。与候选正文并排塞进同一个
   * `maxHeight: min(62vh, 560px)` 的容器，会把正文压成 16px、并把唯一的落地动作
   * 「应用修复到输入框」挤出面板 156~204px（`overflow: hidden` 直接裁掉，用户点不到）。
   *
   * 所以拿到结果后**由评估面板接管正文区**（互斥），候选正文让位；没结果时
   * （loading / 入口按钮）它只是个矮条，挂在 footer 前即可。
   */
  evaluateHasResult?: boolean;
  /** 退出评估、回到候选正文。评估结果接管正文后，这是唯一的回去路径。 */
  onExitEvaluate?: () => void;
}

export function ChatComposerOptimize({
  optimizeError,
  optimizeResult,
  optimizePopoverRef,
  onClearError,
  onClose,
  onSelectCandidate,
  onRetryOptimize,
  onEvaluateCandidate,
  evaluatingCandidateId,
  evaluatePanel,
  evaluateHasResult = false,
  onExitEvaluate,
}: ChatComposerOptimizeProps) {
  /**
   * 用户手动选中的候选，**绑定到具体一批结果**（`requestId`）。
   *
   * 只存 `candidateId` 是不够的：换一批优化结果后，旧 id 可能恰好也叫 `clarity`，
   * 于是面板会「记住」用户在上一次结果里的选择，看起来像默认选中了非推荐项。
   * 绑定 requestId 后，新结果自动回到 `recommended`。
   */
  const [selection, setSelection] = useState<{
    requestId: string;
    candidateId: string;
  } | null>(null);
  /** 原文展开态，同样按结果批次失效。 */
  const [originalExpandedFor, setOriginalExpandedFor] = useState<string | null>(null);

  const candidates = optimizeResult?.candidates ?? [];
  const activeCandidateId =
    selection !== null && selection.requestId === optimizeResult?.requestId
      ? selection.candidateId
      : optimizeResult?.recommended;
  const activeCandidate =
    candidates.find((candidate) => candidate.id === activeCandidateId) ?? candidates[0];
  const activeSections = useMemo(
    () => parsePromptSections(activeCandidate?.text ?? ''),
    [activeCandidate?.text],
  );
  const originalExpanded =
    optimizeResult !== null && originalExpandedFor === optimizeResult.requestId;
  const showCandidateScores = candidates.some((candidate) => typeof candidate.score === 'number');

  return (
    <>
      {optimizeError && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '2px 8px',
            borderRadius: 6,
            background: 'color-mix(in srgb, var(--danger) 8%, transparent)',
            color: 'color-mix(in srgb, var(--danger) 80%, var(--fg-on-accent) 20%)',
            fontSize: 10,
            lineHeight: 1.5,
            flexShrink: 0,
          }}
        >
          <svg
            width="10"
            height="10"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="10" />
            <line x1="15" y1="9" x2="9" y2="15" />
            <line x1="9" y1="9" x2="15" y2="15" />
          </svg>
          {optimizeError.message}
          {optimizeError.retryable && onRetryOptimize && (
            <button
              type="button"
              onClick={onRetryOptimize}
              style={{
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                padding: 0,
                fontSize: 10,
                fontWeight: 600,
                lineHeight: 1,
                marginLeft: 4,
              }}
            >
              重试
            </button>
          )}
          <button
            type="button"
            onClick={onClearError}
            style={{
              border: 'none',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              padding: 0,
              fontSize: 10,
              lineHeight: 1,
              marginLeft: 2,
              opacity: 0.7,
            }}
          >
            ✕
          </button>
        </div>
      )}

      {optimizeResult && (
        <div
          ref={optimizePopoverRef}
          className="composer-optimize-popover"
          style={{
            border: '1px solid var(--border-default)',
            borderRadius: 10,
            background: 'var(--bg-overlay)',
            overflow: 'hidden',
            flexShrink: 0,
            // 高度上限由 `.composer-optimize-popover`（index.css）承载，不写内联：
            // 内联样式重复声明同一属性只保留最后一条，无法做 `vh` → `dvh` 的兜底。
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
          }}
        >
          <PanelHeader candidateCount={candidates.length} onClose={onClose} />

          {/* 评估结果接管正文后，必须留一条显式回去的路：
              切候选虽然也会退出评估，但用户可能只是想看回候选正文、并不想换候选。 */}
          {evaluateHasResult && (
            <div
              data-optimize-evaluate-mode="true"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '4px 10px',
                borderBottom: '1px solid var(--border-subtle)',
                background: 'color-mix(in oklch, var(--accent) 6%, transparent)',
                fontSize: 9.5,
                color: 'var(--fg-muted)',
                flexShrink: 0,
              }}
            >
              <span style={{ fontWeight: 700, color: 'var(--accent)' }}>评估结果</span>
              <span>· 针对当前候选</span>
              {onExitEvaluate && (
                <button
                  type="button"
                  data-optimize-exit-evaluate="true"
                  onClick={onExitEvaluate}
                  style={{
                    marginLeft: 'auto',
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--accent)',
                    cursor: 'pointer',
                    padding: 0,
                    fontSize: 9.5,
                    fontWeight: 600,
                    lineHeight: 1,
                    flexShrink: 0,
                  }}
                >
                  ← 返回候选
                </button>
              )}
            </div>
          )}

          {candidates.length > 1 && (
            <CandidateTabs
              candidates={candidates}
              recommended={optimizeResult.recommended}
              activeId={activeCandidate?.id}
              showScores={showCandidateScores}
              onSelect={(candidateId) => {
                setSelection({ requestId: optimizeResult.requestId, candidateId });
                // 评估结论是针对「当前这个候选」的，切候选后必须退出，
                // 否则用户会以为这堆评分属于刚点中的那个候选。
                onExitEvaluate?.();
              }}
            />
          )}

          {/* 正文区：唯一可滚动区，`minHeight: 0` 是 flex 内滚动的必要条件。
              评估有结果时由评估面板**接管**此处 —— 两者内容都高，并排必然互相挤爆
              （实测正文被压到 16px、「应用修复」按钮被挤出面板 156~204px）。 */}
          {evaluateHasResult ? (
            <div
              data-optimize-evaluate-body="true"
              style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto' }}
            >
              {evaluatePanel}
            </div>
          ) : (
            <>
              <div
                data-optimize-candidate-body="true"
                style={{
                  flex: '1 1 auto',
                  minHeight: 0,
                  overflowY: 'auto',
                  padding: '8px 10px',
                }}
              >
                {/* 原文对照与优化理由**放在滚动区内**，不作为固定 chrome。
                    它们的高度是「内容相关」的：原文展开后约 146px、理由两行约 40px，
                    与 header / tabs / footer 叠加可达 298px —— 而横屏 390px 高时面板
                    上限只有 62dvh ≈ 242px。固定 chrome 全是 `flexShrink: 0`（不可收缩），
                    超出部分会被面板的 `overflow: hidden` 从**尾部**裁掉，尾部正是
                    「评估此候选 / 使用此候选」两个按钮 —— 用户点不到。
                    移进滚动区后固定 chrome 降到约 112px，任何视口都容纳得下。 */}
                {optimizeResult.originalPrompt.trim().length > 0 && (
                  <OriginalPromptBar
                    text={optimizeResult.originalPrompt}
                    expanded={originalExpanded}
                    onToggle={() =>
                      setOriginalExpandedFor(originalExpanded ? null : optimizeResult.requestId)
                    }
                  />
                )}

                {optimizeResult.rationale.trim().length > 0 && (
                  <div
                    style={{
                      padding: '5px 0 6px',
                      fontSize: 10,
                      color: 'var(--fg-muted)',
                      lineHeight: 1.5,
                      borderBottom: '1px solid var(--border-subtle)',
                      // 理由最多两行：它是背景说明，不该抢候选正文的位置。
                      display: '-webkit-box',
                      overflow: 'hidden',
                      WebkitBoxOrient: 'vertical',
                      WebkitLineClamp: 2,
                    }}
                    title={optimizeResult.rationale}
                  >
                    {optimizeResult.rationale}
                  </div>
                )}

                <PromptSectionList sections={activeSections} />
              </div>
              {evaluatePanel}
            </>
          )}

          {activeCandidate && (
            <CandidateFooter
              candidate={activeCandidate}
              charCount={countPromptChars(activeCandidate.text)}
              evaluating={evaluatingCandidateId === activeCandidate.id}
              reEvaluate={evaluateHasResult}
              onEvaluate={
                onEvaluateCandidate ? () => onEvaluateCandidate(activeCandidate) : undefined
              }
              onUse={() => onSelectCandidate(activeCandidate)}
            />
          )}
        </div>
      )}
    </>
  );
}

function PanelHeader({ candidateCount, onClose }: { candidateCount: number; onClose: () => void }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        padding: '6px 10px 5px',
        borderBottom: '1px solid var(--border-subtle)',
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <span
          aria-hidden="true"
          style={{
            width: 18,
            height: 18,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 999,
            background: 'color-mix(in oklch, var(--success) 14%, transparent)',
            color: 'color-mix(in oklch, var(--success) 82%, var(--fg-on-accent) 18%)',
            flexShrink: 0,
            fontSize: 9,
          }}
        >
          ✦
        </span>
        <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--fg-strong)' }}>
          提示词优化建议
        </span>
        {candidateCount > 0 && (
          <span style={{ fontSize: 9.5, color: 'var(--fg-subtle)' }}>{candidateCount} 个候选</span>
        )}
      </div>
      <button
        type="button"
        onClick={onClose}
        // 图标按钮必须显式给 accessible name：只有 title 时屏幕阅读器读到的是
        // 字形本身（「✕」），测试的 getByRole('button', { name: '关闭' }) 也找不到。
        aria-label="关闭"
        style={{
          border: 'none',
          background: 'transparent',
          color: 'var(--fg-muted)',
          cursor: 'pointer',
          padding: 0,
          fontSize: 11,
          lineHeight: 1,
        }}
        title="关闭"
      >
        ✕
      </button>
    </div>
  );
}

/**
 * 原文对照条。
 *
 * 这是「优化器到底改了什么」的唯一基准。默认折到两行（长提示词原文可能几百字），
 * 点一下展开；展开后仍限高，避免把候选正文挤出去。
 */
function OriginalPromptBar({
  text,
  expanded,
  onToggle,
}: {
  text: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      data-optimize-original="true"
      style={{
        padding: '5px 10px 6px',
        borderBottom: '1px solid var(--border-subtle)',
        background: 'color-mix(in oklch, var(--accent) 4%, transparent)',
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span
          style={{
            fontSize: 9.5,
            fontWeight: 600,
            letterSpacing: '0.04em',
            color: 'var(--fg-muted)',
            flexShrink: 0,
          }}
        >
          原文
        </span>
        <span style={{ fontSize: 9.5, color: 'var(--fg-subtle)', flexShrink: 0 }}>
          {countPromptChars(text)} 字
        </span>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          style={{
            marginLeft: 'auto',
            border: 'none',
            background: 'transparent',
            color: 'var(--fg-subtle)',
            cursor: 'pointer',
            padding: 0,
            fontSize: 9.5,
            lineHeight: 1,
            flexShrink: 0,
          }}
        >
          {expanded ? '收起' : '展开'}
        </button>
      </div>
      <div
        style={{
          marginTop: 3,
          fontSize: 11,
          lineHeight: 1.5,
          color: 'var(--fg-default)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          ...(expanded
            ? { maxHeight: 120, overflowY: 'auto' }
            : {
                display: '-webkit-box',
                overflow: 'hidden',
                WebkitBoxOrient: 'vertical',
                WebkitLineClamp: 2,
              }),
        }}
      >
        {text}
      </div>
    </div>
  );
}

/**
 * 候选切换条。
 *
 * 换成 tab 而不是「全部平铺」，是整个改动里最关键的一步：面板高度不再随候选数量增长，
 * 三个 LangGPT 结构的长候选也不会把前两个挤出可视区。
 *
 * tab 上的数字用**序号 + 分数**而不是 `candidate.id`：id 是模型生成的英文标识
 * （`clarity` / `structured` / `comprehensive`），对用户没有信息量。
 */
function CandidateTabs({
  candidates,
  recommended,
  activeId,
  showScores,
  onSelect,
}: {
  candidates: PromptCandidate[];
  recommended: string;
  activeId: string | undefined;
  showScores: boolean;
  onSelect: (candidateId: string) => void;
}) {
  return (
    <div
      data-optimize-tabs="true"
      style={{
        display: 'flex',
        gap: 4,
        padding: '6px 10px',
        borderBottom: '1px solid var(--border-subtle)',
        overflowX: 'auto',
        flexShrink: 0,
      }}
    >
      {candidates.map((candidate, index) => {
        const isRecommended = candidate.id === recommended;
        const isActive = candidate.id === activeId;
        return (
          <button
            key={candidate.id}
            type="button"
            onClick={() => onSelect(candidate.id)}
            aria-pressed={isActive}
            data-optimize-tab={isRecommended ? 'recommended' : 'normal'}
            data-active={isActive ? 'true' : 'false'}
            style={{
              flexShrink: 0,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              border: `1px solid ${
                isActive
                  ? 'color-mix(in oklch, var(--accent) 45%, transparent)'
                  : 'var(--border-subtle)'
              }`,
              borderRadius: 6,
              background: isActive
                ? 'color-mix(in oklch, var(--accent) 10%, transparent)'
                : 'transparent',
              color: isActive ? 'var(--accent)' : 'var(--fg-muted)',
              padding: '2px 7px',
              cursor: 'pointer',
              fontSize: 10,
              fontWeight: isActive ? 700 : 600,
              lineHeight: 1.6,
              whiteSpace: 'nowrap',
            }}
          >
            {isRecommended && (
              <span aria-hidden="true" style={{ fontSize: 9 }}>
                ★
              </span>
            )}
            {isRecommended ? '推荐' : `候选 ${index + 1}`}
            {showScores && typeof candidate.score === 'number' && (
              <span
                data-optimize-score="true"
                style={{
                  fontSize: 9,
                  fontVariantNumeric: 'tabular-nums',
                  opacity: isActive ? 0.9 : 0.7,
                }}
              >
                {candidate.score}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/**
 * 候选底部：改进点 + 字数 + 操作。
 *
 * 放在正文滚动区**之外**：正文很长时用户往下滚，操作入口仍然在。
 */
function CandidateFooter({
  candidate,
  charCount,
  evaluating,
  reEvaluate,
  onEvaluate,
  onUse,
}: {
  candidate: PromptCandidate;
  charCount: number;
  evaluating: boolean;
  /** 评估结果已产出：按钮语义变成「重新评估」，而不是把入口整个撤掉。 */
  reEvaluate: boolean;
  onEvaluate?: () => void;
  onUse: () => void;
}) {
  return (
    <div
      style={{
        flexShrink: 0,
        borderTop: '1px solid var(--border-subtle)',
        padding: '6px 10px 7px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      {candidate.improvements.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
          {candidate.improvements.map((improvement, index) => (
            <span
              key={`${index}-${improvement}`}
              style={{
                fontSize: 9,
                padding: '1px 5px',
                borderRadius: 999,
                background: 'color-mix(in oklch, var(--accent) 8%, transparent)',
                color: 'color-mix(in oklch, var(--accent) 70%, var(--fg-on-accent) 30%)',
                whiteSpace: 'nowrap',
              }}
            >
              {improvement}
            </span>
          ))}
        </div>
      )}
      {/* 窄屏兜底：320px 宽下「N 字」+「评估此候选」+「使用此候选」会挤成一行溢出，
          flex 默认不换行 → 右侧按钮被推出可视区。允许换行后按钮整体落到下一行，
          始终完整可见。按钮自身 flexShrink: 0，不会被压成图标。 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 9.5, color: 'var(--fg-subtle)' }}>{charCount} 字</span>
        <div
          style={{
            marginLeft: 'auto',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
          }}
        >
          {onEvaluate && (
            <button
              type="button"
              onClick={onEvaluate}
              disabled={evaluating}
              data-optimize-action="evaluate"
              style={{
                border: '1px solid var(--border-subtle)',
                borderRadius: 6,
                background: evaluating
                  ? 'color-mix(in oklch, var(--accent) 8%, transparent)'
                  : 'transparent',
                color: 'var(--accent)',
                padding: '2px 7px',
                cursor: evaluating ? 'wait' : 'pointer',
                fontSize: 9,
                fontWeight: 600,
                lineHeight: 1.6,
              }}
            >
              {evaluating ? '评估中…' : reEvaluate ? '重新评估' : '评估此候选'}
            </button>
          )}
          <button
            type="button"
            data-optimize-use="true"
            onClick={onUse}
            style={{
              border: '1px solid color-mix(in oklch, var(--accent) 45%, transparent)',
              borderRadius: 6,
              background: 'color-mix(in oklch, var(--accent) 14%, transparent)',
              color: 'var(--accent)',
              padding: '2px 9px',
              cursor: 'pointer',
              fontSize: 9,
              fontWeight: 700,
              lineHeight: 1.6,
            }}
          >
            使用此候选
          </button>
        </div>
      </div>
    </div>
  );
}
