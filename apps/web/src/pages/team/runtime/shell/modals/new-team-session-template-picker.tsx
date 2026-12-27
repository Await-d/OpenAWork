/**
 * NewTeamSessionTemplatePicker · 新建团队会话的模板选择面板
 *
 * 从 NewTeamSessionModal 抽出的「已保存模板」页签，负责：
 * - 搜索：按 name / description / metaLine 过滤（不区分大小写）
 * - 偏好：读取 template-preferences 的收藏 / 最近使用 / 使用次数，按「收藏 → 常用模板 → 分组」排序并打标
 * - 预览：卡片内展开花名册（按 layer 分组）与 defaultBindings 角色 → agent 摘要
 * - 快捷创建：卡片上「用此模板创建」应用模板后直接进入 review 步骤
 */

import { useState } from 'react';
import type { AgentTeamsWorkflowTemplateCard } from '../../data/team-runtime-types.js';
import {
  isFavorite,
  loadPreferences,
  recentTemplateIds,
  type TemplatePreferences,
} from '../../../views/templates/template-preferences.js';
import { CheckIcon } from '../../shared/TeamIcons.js';
import {
  BADGE_BASE_STYLE,
  CARD_BASE_STYLE,
  CARD_DESC_STYLE,
  CARD_SELECTED_STYLE,
  CARD_TITLE_STYLE,
  HINT_STYLE,
  ICON_TEMPLATE,
  INPUT_STYLE,
  SECTION_HEADER_RULE_STYLE,
  SECTION_HEADER_STYLE,
  TEMPLATE_ACTION_BTN_STYLE,
  TEMPLATE_CARD_BODY_STYLE,
  TEMPLATE_PREVIEW_CHIP_STYLE,
  TEMPLATE_PREVIEW_PANEL_STYLE,
  TEMPLATE_QUICK_CREATE_BTN_STYLE,
  badgeToneStyle,
  filterTemplatesBySearch,
  groupTemplatesForDisplay,
  summarizeTemplateRoster,
  type TemplateRosterSummary,
} from './new-team-session-modal-config.js';

interface NewTeamSessionTemplatePickerProps {
  templates: AgentTeamsWorkflowTemplateCard[];
  refreshing: boolean;
  selectedTemplateId: string | null;
  agentLabelById: ReadonlyMap<string, string>;
  onSelectTemplate: (template: AgentTeamsWorkflowTemplateCard) => void;
  onQuickCreate: (template: AgentTeamsWorkflowTemplateCard) => void;
}

const EMPTY_PANEL_STYLE = {
  padding: '32px 24px',
  textAlign: 'center' as const,
  borderRadius: 12,
  border: '1px dashed color-mix(in srgb, var(--border-default) 60%, transparent)',
  color: 'var(--fg-muted)',
  fontSize: 12,
  display: 'grid',
  gap: 8,
  justifyItems: 'center',
};

function TemplateRosterPreview({
  agentLabelById,
  summary,
}: {
  agentLabelById: ReadonlyMap<string, string>;
  summary: TemplateRosterSummary;
}) {
  return (
    <div style={TEMPLATE_PREVIEW_PANEL_STYLE}>
      <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--fg-default)' }}>
        花名册（{summary.totalMembers} 人
        {summary.usesDefaultRoster ? ' · 模板未指定，使用默认花名册' : ''}）
      </div>
      <div style={{ display: 'grid', gap: 6 }}>
        {summary.layers.map((layer) => (
          <div
            key={layer.key}
            style={{
              display: 'grid',
              gridTemplateColumns: 'auto 1fr',
              gap: 8,
              alignItems: 'start',
            }}
          >
            <span
              style={{
                ...BADGE_BASE_STYLE,
                background: `color-mix(in srgb, ${layer.color} 16%, transparent)`,
                color: layer.color,
                whiteSpace: 'nowrap',
              }}
            >
              {layer.label} · {layer.members.length} 人
            </span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {layer.members.map((member) => (
                <span
                  key={member.id}
                  style={TEMPLATE_PREVIEW_CHIP_STYLE}
                  title={member.specialtyLabel}
                >
                  {member.name}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--fg-default)' }}>角色绑定</div>
      {summary.bindings.length === 0 ? (
        <span style={HINT_STYLE}>未覆盖默认绑定，沿用系统固定核心角色。</span>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {summary.bindings.map((binding) => {
            const label = agentLabelById.get(binding.agentId);
            return (
              <span
                key={`${binding.role}-${binding.agentId}`}
                style={TEMPLATE_PREVIEW_CHIP_STYLE}
                title={`${binding.role} → ${binding.agentId}`}
              >
                {binding.role} → {binding.agentId}
                {label && label !== binding.agentId ? `（${label}）` : ''}
              </span>
            );
          })}
        </div>
      )}
      {summary.optionalAgentIds.length > 0 ? (
        <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
          额外增援：{summary.optionalAgentIds.join(' / ')}
        </div>
      ) : null}
      {summary.defaultProvider ? (
        <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
          默认 Provider：{summary.defaultProvider}
        </div>
      ) : null}
    </div>
  );
}

export function NewTeamSessionTemplatePicker({
  templates,
  refreshing,
  selectedTemplateId,
  agentLabelById,
  onSelectTemplate,
  onQuickCreate,
}: NewTeamSessionTemplatePickerProps) {
  const [search, setSearch] = useState('');
  const [expandedTemplateId, setExpandedTemplateId] = useState<string | null>(null);
  const [prefs] = useState<TemplatePreferences>(() => loadPreferences());

  if (refreshing) {
    return (
      <div
        style={{
          padding: 24,
          textAlign: 'center',
          color: 'var(--fg-muted)',
          fontSize: 12,
        }}
      >
        正在加载模板…
      </div>
    );
  }

  if (templates.length === 0) {
    return (
      <div style={EMPTY_PANEL_STYLE}>
        <span style={{ fontSize: 24 }}>📋</span>
        <span>暂无可用模板</span>
        <span style={{ fontSize: 11 }}>切换到「空白会话」即可继续创建。</span>
      </div>
    );
  }

  const recentIdSet = new Set(recentTemplateIds(prefs));
  const filteredTemplates = filterTemplatesBySearch(templates, search);
  const sections = groupTemplatesForDisplay(filteredTemplates, prefs);
  const trimmedSearch = search.trim();

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'grid', gap: 6 }}>
        <input
          type="search"
          aria-label="搜索模板"
          placeholder="搜索模板名称、描述或说明…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          style={INPUT_STYLE}
        />
        {trimmedSearch.length > 0 ? (
          <span style={HINT_STYLE}>
            匹配 {filteredTemplates.length} / {templates.length} 个模板
          </span>
        ) : null}
      </div>

      {filteredTemplates.length === 0 ? (
        <div style={EMPTY_PANEL_STYLE}>
          <span>没有匹配「{trimmedSearch}」的模板</span>
          <button type="button" onClick={() => setSearch('')} style={TEMPLATE_ACTION_BTN_STYLE}>
            清除搜索
          </button>
        </div>
      ) : (
        sections.map((section) => (
          <div key={section.id} style={{ display: 'grid', gap: 8 }}>
            <div style={SECTION_HEADER_STYLE}>
              <span>{section.title}</span>
              <span style={{ ...BADGE_BASE_STYLE, ...badgeToneStyle() }}>
                {section.items.length}
              </span>
              <span style={SECTION_HEADER_RULE_STYLE} />
            </div>
            {section.items.map((template) => {
              const selected = selectedTemplateId === template.id;
              const favorite = isFavorite(prefs, template.id);
              const recent = recentIdSet.has(template.id);
              const usageCount = prefs.usage[template.id] ?? 0;
              const expanded = expandedTemplateId === template.id;
              const summary = summarizeTemplateRoster(template);
              return (
                <div
                  key={template.id}
                  data-template-id={template.id}
                  style={selected ? CARD_SELECTED_STYLE : CARD_BASE_STYLE}
                >
                  <button
                    type="button"
                    onClick={() => onSelectTemplate(template)}
                    aria-pressed={selected}
                    style={TEMPLATE_CARD_BODY_STYLE}
                  >
                    <div style={{ ...CARD_TITLE_STYLE, flexWrap: 'wrap' }}>
                      <span
                        style={{
                          width: 28,
                          height: 28,
                          borderRadius: 8,
                          display: 'grid',
                          placeItems: 'center',
                          background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                          color: 'var(--accent)',
                        }}
                      >
                        {ICON_TEMPLATE}
                      </span>
                      <span style={{ flex: 1, minWidth: 0 }}>{template.name}</span>
                      {favorite ? (
                        <span style={{ ...BADGE_BASE_STYLE, ...badgeToneStyle('warning') }}>
                          ★ 收藏
                        </span>
                      ) : null}
                      {recent ? (
                        <span style={{ ...BADGE_BASE_STYLE, ...badgeToneStyle('accent') }}>
                          最近使用
                        </span>
                      ) : null}
                      {usageCount > 0 ? (
                        <span style={{ ...BADGE_BASE_STYLE, ...badgeToneStyle() }}>
                          使用 {usageCount} 次
                        </span>
                      ) : null}
                      {selected ? <CheckIcon size={14} color="var(--accent)" /> : null}
                    </div>
                    {template.badges && template.badges.length > 0 ? (
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {template.badges.map((badge) => (
                          <span
                            key={`${template.id}-${badge.label}`}
                            style={{
                              ...BADGE_BASE_STYLE,
                              ...badgeToneStyle(badge.tone),
                            }}
                          >
                            {badge.label}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <div style={CARD_DESC_STYLE}>{template.description ?? '已保存的团队模板'}</div>
                    <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
                      采用后会自动带入模板的默认花名册、额外增援成员与默认模型策略。
                    </div>
                    {template.metaLine ? (
                      <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.5 }}>
                        {template.metaLine}
                      </div>
                    ) : null}
                  </button>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setExpandedTemplateId(expanded ? null : template.id)}
                      style={TEMPLATE_ACTION_BTN_STYLE}
                    >
                      {expanded ? '收起花名册与绑定' : '查看花名册与绑定'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onQuickCreate(template)}
                      style={TEMPLATE_QUICK_CREATE_BTN_STYLE}
                    >
                      用此模板创建
                    </button>
                    <span
                      style={{
                        marginLeft: 'auto',
                        fontSize: 10,
                        color: 'var(--fg-muted)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      花名册 {summary.totalMembers} 人
                    </span>
                  </div>
                  {expanded ? (
                    <TemplateRosterPreview agentLabelById={agentLabelById} summary={summary} />
                  ) : null}
                </div>
              );
            })}
          </div>
        ))
      )}
    </div>
  );
}
