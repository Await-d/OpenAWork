import type { CSSProperties } from 'react';
import { useMemo } from 'react';
import { resolveToolVisualStatus, type ToolCallCardProps } from '@openAwork/shared-ui';
import { useToolExpandDefault } from '../../../../stores/settings/use-tool-expand-default.js';
import { formatElapsed } from '../shared/format.js';
import { extractErrorSummary } from '../shared/extract-error-summary.js';
import { ToolApprovalActions } from '../shared/tool-approval-actions.js';
import { useToolCallExpandState } from '../shared/use-tool-call-expand-state.js';
import { ToolIcon } from '../display/tool-icon.js';
import { ToolCallStatus } from '../shared/tool-call-presentation.js';
import {
  buildTeamInstructionView,
  type TeamInstructionListEntry,
  type TeamInstructionSection,
  type TeamInstructionTone,
} from './team-instruction/view-model.js';

/**
 * 团队内置指令（五层专属工具）的专属可视化卡片。
 *
 * 为什么不复用 `BlockToolCall`：内置指令的入参是有业务语义的结构化字段
 * （`sourceIntent` / `goal` / `taskId` / `checklist` / `items` ...），输出只有
 * 「一句确认 + data」，通用字段表会把它们全摊成一张 JSON 键值堆。这里按指令语义
 * 呈现层级、动作、关键字段、列表段（问题 / 条款 / checklist / 文件）、长文本和进度条，
 * 原始参数与结果收在可折叠详情里用于排查。
 *
 * 展开态沿用工具卡统一口径：`useToolExpandDefault`（设置里的折叠偏好）+ 失败/待审批
 * 自动展开；`embedded` 用于 batch 子行（外层已是 disclosure，直接摊开内容）。
 */
export function TeamInstructionToolCard({
  approvalActions,
  pendingPermissionRequestId,
  kind,
  toolName,
  input,
  output,
  status,
  isError,
  durationMs,
  embedded = false,
}: {
  approvalActions?: ToolCallCardProps['approvalActions'];
  pendingPermissionRequestId?: string;
  kind?: ToolCallCardProps['kind'];
  toolName: string;
  input: Record<string, unknown>;
  output?: unknown;
  status?: ToolCallCardProps['status'];
  isError?: boolean;
  durationMs?: number;
  /** 嵌在 batch 子行展开区里：外层已提供标题/状态，这里直接渲染内容本体。 */
  embedded?: boolean;
}) {
  const visualState = resolveToolVisualStatus({
    defaultStatus: 'running',
    isError,
    output,
    status,
  });

  const view = useMemo(
    () => buildTeamInstructionView({ toolName, input, output }),
    [input, output, toolName],
  );

  const shouldExpandByDefault = useToolExpandDefault()(toolName);
  const [open, toggleOpen] = useToolCallExpandState({
    shouldAutoExpand:
      visualState === 'failed' || Boolean(approvalActions || pendingPermissionRequestId),
    shouldExpandByDefault,
  });
  const effectiveOpen = embedded || open;

  const errorSummary = useMemo(
    () => (visualState === 'failed' ? extractErrorSummary(output, isError) : null),
    [isError, output, visualState],
  );

  if (!view) return null;

  const cardStyle = {
    '--team-instruction-accent': view.meta.layerColor,
  } as CSSProperties;

  return (
    <div
      className="team-instruction-card"
      data-tool-status={visualState}
      data-layer={view.meta.layer}
      style={cardStyle}
    >
      {!embedded && (
        <button
          type="button"
          className="team-instruction-header"
          onClick={toggleOpen}
          aria-expanded={open}
        >
          <ToolIcon kind={kind} toolName={view.meta.iconToolName} status={visualState} size={14} />
          <span className="team-instruction-layer">{view.meta.layerLabel}</span>
          <ToolCallStatus status={visualState} toolName={toolName} />
          <span className="team-instruction-action">{view.meta.actionTitle}</span>
          {view.outcome && (
            <span className="team-instruction-outcome" data-tone={view.outcome.tone}>
              {view.outcome.label}
            </span>
          )}
          <span className="team-instruction-headline" title={view.headline}>
            {view.headline}
          </span>
          {errorSummary && (
            <span className="team-instruction-error" title={errorSummary}>
              {errorSummary}
            </span>
          )}
          {visualState !== 'running' && durationMs != null && durationMs > 0 && (
            <span
              className="team-instruction-elapsed"
              data-duration-tier={
                durationMs >= 10_000 ? 'slow' : durationMs >= 1_000 ? 'normal' : 'fast'
              }
            >
              {formatElapsed(durationMs)}
            </span>
          )}
          <span className="team-instruction-chevron" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
        </button>
      )}

      {effectiveOpen && (
        <div className="team-instruction-body" data-embedded={embedded ? 'true' : undefined}>
          {view.details.length > 0 && (
            <dl className="team-instruction-details">
              {view.details.map((detail, index) => (
                <div
                  className="team-instruction-detail-row"
                  key={`${detail.label}-${index}`}
                  data-tone={detail.tone ?? 'default'}
                >
                  <dt className="team-instruction-detail-label">{detail.label}</dt>
                  <dd
                    className={
                      detail.mono
                        ? 'team-instruction-detail-value team-instruction-mono'
                        : 'team-instruction-detail-value'
                    }
                  >
                    {detail.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {view.sections.map((section) => (
            <TeamInstructionSectionBlock key={section.title} section={section} />
          ))}

          {view.progress && (
            <div className="team-instruction-progress">
              <div
                className="team-instruction-progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={view.progress.percent}
                aria-label={view.progress.label}
              >
                <div
                  className="team-instruction-progress-fill"
                  style={{ width: `${view.progress.percent}%` }}
                />
              </div>
              <span className="team-instruction-progress-label">{view.progress.label}</span>
            </div>
          )}

          {view.text && (
            <section className="team-instruction-text-block">
              <span className="team-instruction-section-title">{view.text.label}</span>
              <pre className="team-instruction-text">{view.text.content}</pre>
            </section>
          )}

          {view.resultMessage && (
            <div
              className="team-instruction-result"
              data-failed={visualState === 'failed' ? 'true' : undefined}
            >
              {view.resultMessage}
            </div>
          )}

          {(view.rawInput.length > 0 || view.rawOutput.length > 0) && (
            <details className="team-instruction-raw">
              <summary>原始参数与结果</summary>
              <div className="team-instruction-raw-body">
                {view.rawInput.length > 0 && (
                  <div className="team-instruction-raw-section">
                    <span className="team-instruction-section-title">参数</span>
                    <pre className="team-instruction-raw-pre">{view.rawInput}</pre>
                  </div>
                )}
                {view.rawOutput.length > 0 && (
                  <div className="team-instruction-raw-section">
                    <span className="team-instruction-section-title">输出</span>
                    <pre className="team-instruction-raw-pre">{view.rawOutput}</pre>
                  </div>
                )}
              </div>
            </details>
          )}
        </div>
      )}

      <ToolApprovalActions
        approvalActions={approvalActions}
        permissionRequestId={pendingPermissionRequestId}
      />
    </div>
  );
}

function toneOfEntry(entry: TeamInstructionListEntry): TeamInstructionTone {
  return entry.tone ?? 'default';
}

function TeamInstructionSectionBlock({ section }: { section: TeamInstructionSection }) {
  return (
    <section className="team-instruction-section">
      <span className="team-instruction-section-title">
        {section.title} · {section.entries.length}
      </span>
      <div className="team-instruction-list">
        {section.entries.map((entry, index) => (
          <div
            className="team-instruction-list-item"
            data-tone={toneOfEntry(entry)}
            key={`${entry.id ?? entry.title}-${index}`}
          >
            <span className="team-instruction-list-dot" aria-hidden="true" />
            <div className="team-instruction-list-main">
              <div className="team-instruction-list-title-row">
                {entry.id && entry.id !== entry.title && (
                  <span className="team-instruction-list-id">{entry.id}</span>
                )}
                <span
                  className={
                    section.mono
                      ? 'team-instruction-list-title team-instruction-mono'
                      : 'team-instruction-list-title'
                  }
                >
                  {entry.title}
                </span>
                {entry.meta && <span className="team-instruction-list-meta">{entry.meta}</span>}
              </div>
              {entry.detail && <span className="team-instruction-list-detail">{entry.detail}</span>}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
