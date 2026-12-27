/**
 * `/skills` 左列的布局契约（jsdom 只能测结构，行高 / 折行靠 harness 真机校验）：
 *
 *   1. 名字必须落在 `.skills-row__label` 上 —— 旧实现用
 *      `.skills-row__name > span:first-child` 做单行省略，带 ✓ 徽章时命中的是徽章，
 *      长名字折成两行（真机实测 70px vs 52px）。这条断言钉住「名字有自己的类名」。
 *   2. 分页条必须是「区间行 + 页码行」两段结构：单行塞不下（真机 296px 下折成 3 行、70px）。
 *   3. 页码与上下页必须带可读的无障碍名称，当前页带 `aria-current`。
 *   4. 只有一页时只显示区间，不渲染空页码行。
 */

import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SkillsCatalogList } from './skills-catalog-list.js';
import type { SkillRow } from './skills-page-model.js';

afterEach(cleanup);

function createRow(overrides: Partial<SkillRow> = {}): SkillRow {
  return {
    id: 'skill-1',
    name: '42crunch-api-security-testing',
    version: '1.0.0',
    description: '演示用技能',
    category: 'system',
    tags: [],
    downloads: 0,
    verified: true,
    installable: true,
    source: 'claude-marketplace.anthropic-official',
    installedVersion: null,
    latestVersion: null,
    enabled: null,
    preinstalled: false,
    hasUpdate: false,
    actionLabel: '安装',
    dirPath: null,
    workspaceRelativePath: null,
    systemSourced: false,
    ...overrides,
  };
}

function renderList(overrides: Partial<Parameters<typeof SkillsCatalogList>[0]> = {}) {
  const onPageChange = vi.fn();
  const view = render(
    <SkillsCatalogList
      activeTab="market"
      updateCount={0}
      onTabChange={() => undefined}
      query=""
      onQueryChange={() => undefined}
      onSearch={() => undefined}
      rows={[createRow()]}
      loading={false}
      error={null}
      selectedId="skill-1"
      onSelect={() => undefined}
      currentPage={1}
      total={356}
      pageSize={24}
      onPageChange={onPageChange}
      onCheckUpdates={() => undefined}
      onRescan={() => undefined}
      busy={false}
      {...overrides}
    />,
  );
  return { ...view, onPageChange };
}

describe('SkillsCatalogList 行结构', () => {
  it('名字落在 skills-row__label 上，而不是 ✓ 徽章', () => {
    const { container } = renderList();

    const label = container.querySelector('.skills-row__label');
    expect(label?.textContent).toBe('42crunch-api-security-testing');
    // 徽章是名字前面的独立节点；单行省略规则不得落在它身上。
    const badge = container.querySelector('.skills-row__name > .console-badge');
    expect(badge?.textContent).toBe('✓');
    expect(badge?.classList.contains('skills-row__label')).toBe(false);
  });

  it('未验证来源不渲染 ✓ 徽章，名字仍在 label 上', () => {
    const { container } = renderList({ rows: [createRow({ verified: false })] });

    expect(container.querySelector('.skills-row__name > .console-badge')).toBeNull();
    expect(container.querySelector('.skills-row__label')?.textContent).toBe(
      '42crunch-api-security-testing',
    );
  });

  it('整行不挂描述 tooltip，title 只落在名字上（避免 hover 盖住相邻行）', () => {
    const { container } = renderList();

    expect(container.querySelector('.skills-row')?.getAttribute('title')).toBeNull();
    expect(container.querySelector('.skills-row__label')?.getAttribute('title')).toBe(
      '42crunch-api-security-testing',
    );
    expect(container.querySelector('.skills-row__src')?.getAttribute('title')).toBeNull();
  });
});

describe('SkillsCatalogList 分页条', () => {
  it('区间行与页码行是两个独立段落', () => {
    const { container } = renderList();

    const range = container.querySelector('.skills-pager__range');
    expect(range?.textContent).toContain('显示');
    expect(range?.textContent).toContain('356');

    const pages = container.querySelector('.skills-pager__pages');
    expect(pages).not.toBeNull();
    // 区间必须在页码行**之外**：单行内两者同时存在时会折成三行。
    expect(pages?.contains(range ?? null)).toBe(false);
  });

  it('上下页与页码都带无障碍名称，当前页标 aria-current', () => {
    const { getByLabelText, container } = renderList({ currentPage: 2 });

    expect(getByLabelText('上一页')).toBeTruthy();
    expect(getByLabelText('下一页')).toBeTruthy();
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('2');
  });

  it('点击页码与上下页回调目标页', () => {
    const { getByLabelText, onPageChange } = renderList({ currentPage: 2 });

    fireEvent.click(getByLabelText('第 3 页'));
    expect(onPageChange).toHaveBeenLastCalledWith(3);

    fireEvent.click(getByLabelText('上一页'));
    expect(onPageChange).toHaveBeenLastCalledWith(1);

    fireEvent.click(getByLabelText('下一页'));
    expect(onPageChange).toHaveBeenLastCalledWith(3);
  });

  it('首 / 末页时对应方向按钮禁用', () => {
    const first = renderList({ currentPage: 1 });
    expect(first.getByLabelText('上一页').hasAttribute('disabled')).toBe(true);
    expect(first.getByLabelText('下一页').hasAttribute('disabled')).toBe(false);
    first.unmount();

    const last = renderList({ currentPage: 15 });
    expect(last.getByLabelText('下一页').hasAttribute('disabled')).toBe(true);
  });

  it('只有一页时只显示总数，不渲染页码行', () => {
    const { container } = renderList({ total: 8, pageSize: 24 });

    expect(container.querySelector('.skills-pager__pages')).toBeNull();
    expect(container.querySelector('.skills-pager__range')?.textContent).toContain('8');
  });
});
