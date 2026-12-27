import { useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';

export interface InlineEditorProps {
  label: string;
  value: string;
  onSave: (value: string) => void;
}

export function InlineEditor({ label, value, onSave }: InlineEditorProps): ReactElement {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  function saveDraft() {
    const trimmed = draft.trim();
    if (trimmed.length > 0) onSave(trimmed);
    setIsEditing(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      saveDraft();
      return;
    }
    if (event.key === 'Escape') {
      setDraft(value);
      setIsEditing(false);
    }
  }

  return isEditing ? (
    <input
      aria-label={label}
      value={draft}
      onBlur={saveDraft}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={handleKeyDown}
    />
  ) : (
    <button
      type="button"
      aria-label={`${label}: ${value}`}
      onDoubleClick={() => {
        setDraft(value);
        setIsEditing(true);
      }}
    >
      {value}
    </button>
  );
}

export interface GenerativeUIMessage {
  payload?: Record<string, unknown>;
  type?: string;
}

export function GenerativeUIRenderer(_props: { message: GenerativeUIMessage }): ReactNode {
  return null;
}

export interface UnifiedCodeDiffProps {
  afterText?: string;
  beforeText?: string;
  chrome?: 'default' | 'minimal';
  diffText?: string;
  filePath?: string;
  maxHeight?: number;
  viewMode?: 'auto' | 'split' | 'unified';
}

export function UnifiedCodeDiff(props: UnifiedCodeDiffProps): ReactElement {
  return (
    <div data-testid="unified-code-diff">
      {props.filePath ? <div>{props.filePath}</div> : null}
      <pre>{props.diffText ?? `${props.beforeText ?? ''}${props.afterText ?? ''}`}</pre>
    </div>
  );
}

export interface AlwaysScopeLevel {
  label: string;
  description: string;
  pattern: string;
  category: 'full' | 'partial' | 'base';
}

export type PermissionDecision = 'reject' | 'once' | 'session' | 'permanent';

export interface PermissionPromptProps {
  requestId: string;
  toolName: string;
  scope: string;
  reason: string;
  riskLevel: 'low' | 'medium' | 'high';
  previewAction?: string;
  codePreview?: string;
  always?: string[];
  alwaysGroups?: Array<{ statement: string; partial: string; base: string }>;
  pendingDecision?: PermissionDecision | null;
  deciding?: boolean;
  errorMessage?: string;
  onDecide: (
    requestId: string,
    decision: PermissionDecision,
    scopeLevel?: AlwaysScopeLevel,
  ) => void;
  onScopeLevelChange?: (level: AlwaysScopeLevel) => void;
  sessionTitle?: string;
  onNavigateToSession?: () => void;
}

export function PermissionPrompt(props: PermissionPromptProps): ReactElement {
  const disabled =
    props.deciding === true ||
    (props.pendingDecision !== null && props.pendingDecision !== undefined);
  return (
    <div>
      <div>{props.toolName}</div>
      <div>{props.reason}</div>
      <div>{props.previewAction ?? props.scope}</div>
      {props.sessionTitle ? (
        props.onNavigateToSession ? (
          <button type="button" onClick={props.onNavigateToSession}>
            {props.sessionTitle}
          </button>
        ) : (
          <span>{props.sessionTitle}</span>
        )
      ) : null}
      {props.deciding === true ? <div>父代理正在自动裁决，请稍候…</div> : null}
      {props.errorMessage ? <div>{props.errorMessage}</div> : null}
      <button
        type="button"
        disabled={disabled}
        onClick={() => props.onDecide(props.requestId, 'once')}
      >
        允许一次
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={() => props.onDecide(props.requestId, 'session')}
      >
        本会话允许
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={() => props.onDecide(props.requestId, 'permanent')}
      >
        永久允许
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={() => props.onDecide(props.requestId, 'reject')}
      >
        拒绝
      </button>
    </div>
  );
}

// 权限档位提取是**纯函数**（无副作用，只依赖字符串与数组）：必须转发真实实现。
//
// 这里曾留着一份手写副本，结果与真实实现漂移了两次：先是缺 bash fallback
// （推导不出 `ls *`），后来又不做档位去重与「最宽有效档」默认（仍按三档 + 最后一档），
// 于是 web 侧依赖档位的测试其实在验证一个已经不存在的实现。
// mock 只应该替身有副作用 / 依赖重的组件，纯逻辑一律转发。
export {
  categorizeAlwaysPatterns,
  describeScopeLevelsUnavailable,
  formatAlwaysScopePattern,
  resolveAlwaysScopeSelection,
  resolveScopeLevelPatterns,
  selectAvailableScopeLevels,
} from '../../../../../packages/shared-ui/src/permissions/PermissionPrompt.js';
