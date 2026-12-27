/**
 * 知识图谱 · 全景视图（默认展示方式）。
 *
 * 力导向图在节点密集时容易挤成一团、标签互相遮挡。全景视图改为「分类总览 + 派生目录」：
 *   - 顶部四张分类卡：节点数、已入库进度，点击即可只看该分类；
 *   - 中部工作区条：当前可见范围内的节点 / 关系 / 已入库统计；
 *   - 分类目录：知识产物按 `derives` 关系缩进成树，其余分类平铺展示；
 *   - 右侧检查器由调用方注入，与关系图共用同一套节点详情与入库操作。
 */

import type { CSSProperties, JSX, ReactNode } from 'react';
import type { GraphNode } from '../../data/build-knowledge-graph.js';
import { ROLE_LAYER_LABELS } from './graph/knowledge-graph-constants.js';
import {
  memoryTypeLabel,
  nodeKindLabel,
  phaseLabel,
} from './workspace-knowledge-graph-view-helpers.js';
import {
  knowledgeMapCategoryLabel,
  type KnowledgeMapCategory,
  type KnowledgeMapModel,
  type KnowledgeMapRow,
  type KnowledgeMapSection,
} from './workspace-knowledge-map-model.js';

export interface WorkspaceKnowledgeMapProps {
  readonly activeCategory: KnowledgeMapCategory | null;
  readonly inspector: ReactNode;
  readonly model: KnowledgeMapModel;
  readonly selectedNodeId: string | null;
  readonly onSelectCategory: (category: KnowledgeMapCategory | null) => void;
  readonly onSelectNode: (nodeId: string) => void;
}

const MAX_ROW_INDENT_DEPTH = 5;
const ROW_INDENT_STEP = 22;

export function WorkspaceKnowledgeMap({
  activeCategory,
  inspector,
  model,
  onSelectCategory,
  onSelectNode,
  selectedNodeId,
}: WorkspaceKnowledgeMapProps): JSX.Element {
  const activeSection = activeCategory
    ? (model.sections.find((section) => section.group === activeCategory) ?? null)
    : null;
  const visibleSections = activeCategory
    ? model.sections.filter((section) => section.group === activeCategory)
    : model.sections;

  return (
    <div className="workspace-knowledge-map">
      <div className="workspace-knowledge-map-overview" role="group" aria-label="知识分类总览">
        {model.sections.map((section) => (
          <KnowledgeMapCategoryTile
            key={section.group}
            active={activeCategory === section.group}
            section={section}
            onToggle={() =>
              onSelectCategory(activeCategory === section.group ? null : section.group)
            }
          />
        ))}
      </div>

      <div className="workspace-knowledge-map-body">
        <div className="workspace-knowledge-map-board">
          {model.workspace ? (
            <header className="workspace-knowledge-map-workspace">
              <div className="workspace-knowledge-map-workspace-main">
                <span className="workspace-knowledge-map-workspace-kicker">工作区</span>
                <h3 className="workspace-knowledge-map-workspace-title">{model.workspace.label}</h3>
                <p className="workspace-knowledge-map-workspace-desc">
                  {model.workspace.detail ?? '工作区知识资产总览'}
                </p>
              </div>
              <div className="workspace-knowledge-map-workspace-stats">
                <span className="workspace-knowledge-map-stat">
                  <strong>{model.totalContentCount}</strong>
                  <span>节点</span>
                </span>
                <span className="workspace-knowledge-map-stat">
                  <strong>{model.totalEdgeCount}</strong>
                  <span>关系</span>
                </span>
                <span className="workspace-knowledge-map-stat is-persisted">
                  <strong>{model.totalPersistedCount}</strong>
                  <span>已入库</span>
                </span>
              </div>
            </header>
          ) : null}

          {activeCategory ? (
            <div className="workspace-knowledge-map-filter-bar">
              <span className="workspace-knowledge-map-filter-label">
                当前分类：{activeSection?.label ?? knowledgeMapCategoryLabel(activeCategory)}
              </span>
              <button
                type="button"
                className="workspace-knowledge-map-clear-filter"
                onClick={() => onSelectCategory(null)}
              >
                查看全部分类
              </button>
            </div>
          ) : null}

          {visibleSections.length === 0 ? (
            <div className="workspace-knowledge-map-empty" role="status">
              <span className="workspace-knowledge-map-empty-title">当前分类下暂无匹配节点</span>
              <span className="workspace-knowledge-map-empty-desc">
                可以清除分类筛选，或调整搜索与层级条件。
              </span>
              <button
                type="button"
                className="workspace-knowledge-map-clear-filter"
                onClick={() => onSelectCategory(null)}
              >
                查看全部分类
              </button>
            </div>
          ) : (
            visibleSections.map((section) => (
              <KnowledgeMapSectionBlock
                key={section.group}
                section={section}
                selectedNodeId={selectedNodeId}
                onSelectNode={onSelectNode}
              />
            ))
          )}
        </div>
        {inspector}
      </div>
    </div>
  );
}

function KnowledgeMapCategoryTile({
  active,
  onToggle,
  section,
}: {
  readonly active: boolean;
  readonly onToggle: () => void;
  readonly section: KnowledgeMapSection;
}) {
  const persistedPercent =
    section.totalCount === 0 ? 0 : Math.round((section.persistedCount / section.totalCount) * 100);

  return (
    <button
      type="button"
      className={`workspace-knowledge-map-tile is-${section.group}${active ? ' is-active' : ''}`}
      aria-pressed={active}
      title={active ? `取消筛选 ${section.label}` : `只看 ${section.label}`}
      onClick={onToggle}
    >
      <span className="workspace-knowledge-map-tile-head">
        <span className="workspace-knowledge-map-tile-dot" aria-hidden="true" />
        <span className="workspace-knowledge-map-tile-label">{section.label}</span>
        <span className="workspace-knowledge-map-tile-count">{section.totalCount}</span>
      </span>
      <span className="workspace-knowledge-map-tile-desc">{section.description}</span>
      <span className="workspace-knowledge-map-tile-foot">
        <span className="workspace-knowledge-map-tile-bar" aria-hidden="true">
          <span
            className="workspace-knowledge-map-tile-bar-fill"
            style={{ width: `${persistedPercent}%` }}
          />
        </span>
        <span className="workspace-knowledge-map-tile-persisted">
          已入库 {section.persistedCount}
        </span>
      </span>
    </button>
  );
}

function KnowledgeMapSectionBlock({
  onSelectNode,
  section,
  selectedNodeId,
}: {
  readonly onSelectNode: (nodeId: string) => void;
  readonly section: KnowledgeMapSection;
  readonly selectedNodeId: string | null;
}) {
  const headingId = `knowledge-map-section-${section.group}`;

  return (
    <section
      className={`workspace-knowledge-map-section is-${section.group}`}
      aria-labelledby={headingId}
    >
      <header className="workspace-knowledge-map-section-head">
        <span className="workspace-knowledge-map-section-dot" aria-hidden="true" />
        <h3 id={headingId} className="workspace-knowledge-map-section-title">
          {section.label}
        </h3>
        <span className="workspace-knowledge-map-section-count">{section.totalCount}</span>
        <span className="workspace-knowledge-map-section-desc">{section.description}</span>
        <span className="workspace-knowledge-map-section-persisted">
          已入库 {section.persistedCount}/{section.totalCount}
        </span>
      </header>
      <div className="workspace-knowledge-map-rows">
        {section.rows.map((row) => (
          <KnowledgeMapRowButton
            key={row.node.id}
            row={row}
            selected={row.node.id === selectedNodeId}
            onSelect={onSelectNode}
          />
        ))}
      </div>
    </section>
  );
}

function KnowledgeMapRowButton({
  onSelect,
  row,
  selected,
}: {
  readonly onSelect: (nodeId: string) => void;
  readonly row: KnowledgeMapRow;
  readonly selected: boolean;
}) {
  const { node } = row;
  const indent = Math.min(row.depth, MAX_ROW_INDENT_DEPTH) * ROW_INDENT_STEP;
  const badgeLabel = node.kind === 'artifact' ? phaseLabel(node.state) : nodeKindLabel(node);
  const summary = knowledgeMapRowSummary(node);
  const roleLabels = node.roleLayers?.map((layer) => ROLE_LAYER_LABELS[layer]) ?? [];
  const memoryLabel =
    node.kind !== 'artifact' && node.memoryType ? memoryTypeLabel(node.memoryType) : null;
  const hasMeta = Boolean(
    memoryLabel || roleLabels.length > 0 || row.parentLabel || row.visibleChildCount > 0,
  );

  return (
    <button
      type="button"
      className={`workspace-knowledge-map-row${selected ? ' is-selected' : ''}${row.depth > 0 ? ' is-nested' : ''}`}
      style={{ '--map-row-indent': `${indent}px` } as CSSProperties}
      aria-pressed={selected}
      title={node.label}
      onClick={() => onSelect(node.id)}
    >
      <span className="workspace-knowledge-map-row-body">
        <span className="workspace-knowledge-map-row-head">
          {row.depth > 0 ? (
            <span className="workspace-knowledge-map-row-branch" aria-hidden="true">
              ↳
            </span>
          ) : null}
          <span className="workspace-knowledge-map-kind">{badgeLabel}</span>
          <span className="workspace-knowledge-map-row-title">{node.label}</span>
          {node.persistedMemoryId ? (
            <span className="workspace-knowledge-map-row-status is-persisted">已入库</span>
          ) : null}
        </span>
        {summary ? <span className="workspace-knowledge-map-row-summary">{summary}</span> : null}
        {hasMeta ? (
          <span className="workspace-knowledge-map-row-meta">
            {memoryLabel ? (
              <span className="workspace-knowledge-map-meta-text">{memoryLabel}</span>
            ) : null}
            {roleLabels.length > 0 ? (
              <span className="workspace-knowledge-map-role-chip">
                层级 {roleLabels.join(' / ')}
              </span>
            ) : null}
            {row.parentLabel ? (
              <span className="workspace-knowledge-map-relation-chip">源自 {row.parentLabel}</span>
            ) : null}
            {row.visibleChildCount > 0 ? (
              <span className="workspace-knowledge-map-relation-chip">
                派生 {row.visibleChildCount} 项
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function knowledgeMapRowSummary(node: GraphNode): string | null {
  const detail = node.detail?.trim();
  if (!detail) {
    return null;
  }
  if (detail === node.label) {
    return null;
  }
  if (node.kind === 'artifact' && node.state && detail === phaseLabel(node.state)) {
    return null;
  }
  return detail;
}
