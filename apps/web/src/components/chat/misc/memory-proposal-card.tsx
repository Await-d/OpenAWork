/**
 * 会话内联「记忆提议确认卡」（chat 转录尾部、composer 上方）。
 *
 * 纯展示 + 回调：不取数、不持有请求状态——数据层在
 * `pages/chat-page/hooks/use-pending-memory-proposals.ts`。这样卡片可以在测试里被
 * 单独渲染，取数语义（世代号 / 乐观移除 / 失败回滚）也只在一处实现。
 *
 * 三条设计约束：
 * 1. **视觉语言跟随 composer 上方状态栈**：几何取 `STATUS_STACK_CARD_STYLE`（860 上限
 *    宽度 + 居中 + 圆角），色板取 `STATUS_STACK_TONES.accent`（CTA 是主强调色「记住」）。
 *    不要再给这类卡片单写满宽贴边条——宽屏下会与邻居形成两套视觉语言。
 * 2. **没有 CSS 文件**：同一状态栈里的兄弟组件都用内联 style 对象（`SessionRunStateBar` /
 *    `ChatStreamErrorBar`），hover 态按同一约定用 `onMouseEnter` 改 `currentTarget.style`。
 *    焦点环由 `index.css` 的全局 `:focus-visible` 规则提供（2px `--accent`），无需重复声明。
 * 3. **375px 不横向溢出**：正文 `overflowWrap: 'anywhere'` + `minWidth: 0`，按钮行
 *    `flexWrap: 'wrap'`。
 *
 * 「不要」必须一次点击就生效：网关在 `reject` 决策里落抑制记录，相同内容不会再被抽取
 * 成新提议——这条承诺只有写进 UI 才敢让用户放心点（帮助文案见 `REJECT_HELPER_TEXT`）。
 */

import { useState } from 'react';
import type { CSSProperties } from 'react';
import type {
  MemoryProposal,
  MemoryProposalAction,
  MemoryProposalOrigin,
} from '@openAwork/web-client';
import {
  STATUS_STACK_CARD_STYLE,
  STATUS_STACK_TONES,
} from '../../conversation-runtime/views/status-stack-tone.js';

/**
 * 来源文案。
 *
 * 与 `pages/settings/memory/memory-proposal-presentation.ts` 的 `PROPOSAL_ORIGIN_LABELS`
 * 同类但**刻意不复用**：那份是设置页的标签表（「自动抽取」这类名词短语），这里的卡片要
 * 的是「来自…」的句子形态；跨产品页 import 一张标签表会让两边的文案改动互相牵制。
 */
export const MEMORY_PROPOSAL_ORIGIN_LABELS: Record<MemoryProposalOrigin, string> = {
  auto_extract: '来自自动抽取',
  manual_extract: '来自本次对话',
  tool: '来自本次对话',
  team_init: '来自团队初始化',
  maintenance: '来自整理任务',
  channel: '来自渠道对话',
  api: '来自接口调用',
};

/** 提议动作文案（新增 / 修改 / 归档 …）。 */
export const MEMORY_PROPOSAL_ACTION_LABELS: Record<MemoryProposalAction, string> = {
  create: '新增',
  update: '修改',
  archive: '归档',
  restore: '恢复',
  merge: '合并',
  rule: '规则',
};

/** 值超过这个字符数就提供「展开」（jsdom 无布局，只能按字符数判，见下）。 */
export const MEMORY_VALUE_EXPAND_CHAR_THRESHOLD = 120;

/** 收起态最多显示几行。 */
export const MEMORY_VALUE_MAX_LINES = 4;

/** 一次最多在转录里堆几张卡（其余引导去设置页）。 */
export const MAX_VISIBLE_MEMORY_PROPOSAL_CARDS = 3;

/** 「不要」帮助文案：说清这是抑制而不是删除。 */
const REJECT_HELPER_TEXT = '「不要」会记录抑制，相同内容不再询问';

/** 提议正文字段（`rule` 类提议用 name/body 承载内容）。 */
export function describeProposalContent(proposal: MemoryProposal): {
  key: string;
  type: string;
  value: string;
} {
  const payload = proposal.payload;
  return {
    key: payload.key ?? payload.name ?? '（未提供键）',
    type: payload.type ?? '',
    value: payload.value ?? payload.body ?? '（未提供内容）',
  };
}

/**
 * 是否需要「展开」按钮。
 *
 * jsdom 不做布局（`.agentdocs/index.md` 已知陷阱），因此这里不用测量，改用
 * 「字符数 / 行数」的确定性判据：超过 4 行或 120 字就给展开入口。宁可早一点给出按钮，
 * 也不要让长记忆卡把输入框顶走。
 */
export function shouldOfferExpand(value: string): boolean {
  if (value.length > MEMORY_VALUE_EXPAND_CHAR_THRESHOLD) {
    return true;
  }
  return value.split('\n').length > MEMORY_VALUE_MAX_LINES;
}

const ORIGIN_CHIP_STYLE: CSSProperties = {
  fontSize: 10,
  color: 'var(--fg-muted)',
  whiteSpace: 'nowrap',
};

const ACTION_CHIP_STYLE: CSSProperties = {
  fontSize: 10,
  fontWeight: 600,
  color: 'var(--fg-subtle)',
  whiteSpace: 'nowrap',
};

const KEY_STYLE: CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: 'var(--fg-strong)',
  minWidth: 0,
  overflowWrap: 'anywhere',
};

const TYPE_CHIP_STYLE: CSSProperties = {
  fontSize: 10,
  fontFamily: 'var(--font-mono, monospace)',
  color: 'var(--fg-muted)',
  background: 'var(--bg-surface)',
  border: '1px solid var(--border-default)',
  borderRadius: 'var(--radius-sm, 4px)',
  padding: '1px 6px',
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const VALUE_STYLE: CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: 1.6,
  color: 'var(--fg-default)',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
  minWidth: 0,
};

/** 4 行钳制；`-webkit-box` 是唯一在 Chrome/Safari/Firefox 都生效的多行钳制写法。 */
const VALUE_CLAMP_STYLE: CSSProperties = {
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: MEMORY_VALUE_MAX_LINES,
  overflow: 'hidden',
};

const PRIMARY_BUTTON_STYLE: CSSProperties = {
  height: 24,
  padding: '0 12px',
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--fg-on-accent)',
  background: 'var(--accent)',
  border: '1px solid var(--accent)',
  borderRadius: 999,
  cursor: 'pointer',
  transition: 'background 120ms ease, transform 120ms ease',
  flexShrink: 0,
};

const PRIMARY_BUTTON_DISABLED_STYLE: CSSProperties = {
  ...PRIMARY_BUTTON_STYLE,
  opacity: 0.55,
  cursor: 'not-allowed',
};

const SECONDARY_BUTTON_STYLE: CSSProperties = {
  height: 24,
  padding: '0 12px',
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--fg-default)',
  background: 'transparent',
  border: '1px solid var(--border-emphasis)',
  borderRadius: 999,
  cursor: 'pointer',
  transition: 'background 120ms ease, border-color 120ms ease',
  flexShrink: 0,
};

const DISMISS_BUTTON_STYLE: CSSProperties = {
  width: 20,
  height: 20,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 0,
  marginLeft: 'auto',
  fontSize: 13,
  lineHeight: 1,
  color: 'var(--fg-muted)',
  background: 'transparent',
  border: 'none',
  borderRadius: 'var(--radius-sm, 4px)',
  cursor: 'pointer',
  flexShrink: 0,
};

const EXPAND_BUTTON_STYLE: CSSProperties = {
  alignSelf: 'flex-start',
  padding: 0,
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--accent)',
  background: 'transparent',
  border: 'none',
  cursor: 'pointer',
};

const ERROR_STYLE: CSSProperties = {
  margin: 0,
  fontSize: 11,
  color: 'var(--danger)',
  overflowWrap: 'anywhere',
};

const HELPER_STYLE: CSSProperties = {
  fontSize: 10,
  color: 'var(--fg-subtle)',
  minWidth: 0,
};

export interface MemoryProposalCardProps {
  proposal: MemoryProposal;
  /** 该条正在提交决策：两个按钮禁用并显示等待文案。 */
  pending: boolean;
  /** 该条决策失败的原因（就地显示）。 */
  error?: string | null;
  onApprove: () => void;
  onDismiss: () => void;
  onReject: () => void;
}

export function MemoryProposalCard({
  proposal,
  pending,
  error = null,
  onApprove,
  onDismiss,
  onReject,
}: MemoryProposalCardProps) {
  const [expanded, setExpanded] = useState(false);
  const content = describeProposalContent(proposal);
  const offerExpand = shouldOfferExpand(content.value);
  const clamped = offerExpand && !expanded;
  const tone = STATUS_STACK_TONES.accent;

  return (
    <div style={{ padding: '0 10px 4px', flexShrink: 0 }} data-testid="memory-proposal-card">
      <div
        role="group"
        aria-label={`待确认记忆：${content.key}`}
        style={{
          ...STATUS_STACK_CARD_STYLE,
          flexDirection: 'column',
          alignItems: 'stretch',
          gap: 6,
          padding: '10px 12px',
          background: tone.background,
          border: tone.border,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span
            aria-hidden="true"
            style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: tone.dotColor,
              boxShadow: tone.dotShadow,
              flexShrink: 0,
            }}
          />
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              color: 'var(--fg-strong)',
              whiteSpace: 'nowrap',
            }}
          >
            记住这条记忆？
          </span>
          <span style={ORIGIN_CHIP_STYLE}>
            {MEMORY_PROPOSAL_ORIGIN_LABELS[proposal.origin] ?? '来自本次对话'}
          </span>
          <span style={ACTION_CHIP_STYLE}>
            · {MEMORY_PROPOSAL_ACTION_LABELS[proposal.action] ?? proposal.action}
          </span>
          <button
            aria-label="暂时收起这条记忆建议（不做处理）"
            disabled={pending}
            onClick={onDismiss}
            style={DISMISS_BUTTON_STYLE}
            title="暂时收起，不做处理"
            type="button"
            onMouseEnter={(event) => {
              event.currentTarget.style.color = 'var(--fg-default)';
              event.currentTarget.style.background = 'var(--bg-hover)';
            }}
            onMouseLeave={(event) => {
              event.currentTarget.style.color = 'var(--fg-muted)';
              event.currentTarget.style.background = 'transparent';
            }}
          >
            ×
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
          {content.type.length > 0 && <span style={TYPE_CHIP_STYLE}>{content.type}</span>}
          <span style={KEY_STYLE}>{content.key}</span>
        </div>

        <p
          data-clamped={clamped ? 'true' : 'false'}
          data-testid="memory-proposal-value"
          style={clamped ? { ...VALUE_STYLE, ...VALUE_CLAMP_STYLE } : VALUE_STYLE}
        >
          {content.value}
        </p>

        {offerExpand && (
          <button
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
            style={EXPAND_BUTTON_STYLE}
            type="button"
          >
            {expanded ? '收起' : '展开'}
          </button>
        )}

        {error !== null && (
          <p role="alert" style={ERROR_STYLE}>
            {error}
          </p>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            disabled={pending}
            onClick={onApprove}
            style={pending ? PRIMARY_BUTTON_DISABLED_STYLE : PRIMARY_BUTTON_STYLE}
            type="button"
            onMouseEnter={(event) => {
              if (pending) return;
              event.currentTarget.style.background = 'var(--accent-hover)';
              event.currentTarget.style.borderColor = 'var(--accent-hover)';
            }}
            onMouseLeave={(event) => {
              if (pending) return;
              event.currentTarget.style.background = 'var(--accent)';
              event.currentTarget.style.borderColor = 'var(--accent)';
            }}
          >
            {pending ? '提交中…' : '记住'}
          </button>
          <button
            disabled={pending}
            onClick={onReject}
            style={SECONDARY_BUTTON_STYLE}
            type="button"
            onMouseEnter={(event) => {
              if (pending) return;
              event.currentTarget.style.background = 'var(--bg-hover)';
              event.currentTarget.style.borderColor = 'var(--border-strong)';
            }}
            onMouseLeave={(event) => {
              if (pending) return;
              event.currentTarget.style.background = 'transparent';
              event.currentTarget.style.borderColor = 'var(--border-emphasis)';
            }}
          >
            不要
          </button>
          <span style={HELPER_STYLE}>{REJECT_HELPER_TEXT}</span>
        </div>
      </div>
    </div>
  );
}

export interface MemoryProposalCardStackProps {
  proposals: readonly MemoryProposal[];
  /** 正在提交决策的提议 id（该卡片的按钮禁用）。 */
  decidingProposalId?: string | null;
  /** 决策失败的文案；仅在 `errorProposalId` 命中的卡片上渲染。 */
  error?: string | null;
  errorProposalId?: string | null;
  onApprove: (proposalId: string) => void;
  onDismiss: (proposalId: string) => void;
  onReject: (proposalId: string) => void;
}

/**
 * 卡组：最多 `MAX_VISIBLE_MEMORY_PROPOSAL_CARDS` 张，其余折叠成一行指引。
 *
 * 没有待确认提议时返回 `null`（不占位），调用方因此不需要额外的显隐判断。
 */
export function MemoryProposalCardStack({
  proposals,
  decidingProposalId = null,
  error = null,
  errorProposalId = null,
  onApprove,
  onDismiss,
  onReject,
}: MemoryProposalCardStackProps) {
  if (proposals.length === 0) {
    return null;
  }
  const visible = proposals.slice(0, MAX_VISIBLE_MEMORY_PROPOSAL_CARDS);
  const hiddenCount = proposals.length - visible.length;

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
      data-testid="memory-proposal-stack"
    >
      {visible.map((proposal) => (
        <MemoryProposalCard
          error={errorProposalId === proposal.id ? error : null}
          key={proposal.id}
          pending={decidingProposalId === proposal.id}
          proposal={proposal}
          onApprove={() => onApprove(proposal.id)}
          onDismiss={() => onDismiss(proposal.id)}
          onReject={() => onReject(proposal.id)}
        />
      ))}
      {hiddenCount > 0 && (
        <p
          style={{
            margin: 0,
            padding: '0 12px',
            fontSize: 10,
            color: 'var(--fg-subtle)',
            textAlign: 'center',
          }}
        >
          还有 {hiddenCount} 条待确认，可在「设置 → 记忆」中处理
        </p>
      )}
    </div>
  );
}
