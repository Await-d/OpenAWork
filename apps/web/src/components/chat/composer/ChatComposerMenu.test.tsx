// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatComposerMenu } from './ChatComposerMenu.js';
import type {
  ComposerMenuState,
  MentionItem,
  SlashCommandItem,
} from '../../conversation-runtime/messages/support.js';

type MenuProps = React.ComponentProps<typeof ChatComposerMenu>;

// 项目未开启 vitest globals，testing-library 的自动清理不会生效，这里显式清理。
afterEach(() => {
  cleanup();
});

const MENTION_MENU: NonNullable<ComposerMenuState> = {
  type: 'mention',
  query: 'chat',
  start: 0,
  end: 5,
  selectedIndex: 0,
};

function renderMenu(overrides: Partial<MenuProps> = {}) {
  const props: MenuProps = {
    composerMenu: MENTION_MENU,
    currentItems: [],
    slashIncludesWorkspaceCatalog: false,
    composerListRef: { current: null },
    composerItemRefs: { current: [] },
    onComposerHover: vi.fn(),
    onApplyComposerSelection: vi.fn(),
    hasWorkspaceFiles: true,
    ...overrides,
  };

  return render(<ChatComposerMenu {...props} />);
}

describe('ChatComposerMenu 空列表状态', () => {
  it('mentionError 非空时展示错误行，并压过 loading 与空状态', () => {
    renderMenu({
      mentionLoading: true,
      mentionError: '检索工作区文件失败，请稍后重试。',
    });

    expect(screen.getByText('检索工作区文件失败，请稍后重试。')).toBeTruthy();
    expect(screen.queryByText('正在检索工作区文件…')).toBeNull();
    expect(screen.queryByText('未找到匹配「chat」的文件')).toBeNull();
    expect(screen.queryByText('暂无可引用的文件')).toBeNull();
  });

  it('无错误时按 loading → 无匹配 → 暂无可引用 顺序展示', () => {
    renderMenu({ mentionLoading: true });
    expect(screen.getByText('正在检索工作区文件…')).toBeTruthy();

    cleanup();
    renderMenu({ hasWorkspaceFiles: true });
    expect(screen.getByText('未找到匹配「chat」的文件')).toBeTruthy();

    cleanup();
    renderMenu({ hasWorkspaceFiles: false });
    expect(screen.getByText('暂无可引用的文件')).toBeTruthy();
  });
});

const DIRECTORY_ITEM: MentionItem = {
  id: 'dir:src/components',
  kind: 'mention',
  label: 'components/',
  description: 'src',
  insertText: '@src/components/',
  isDirectory: true,
};

const FILE_ITEM: MentionItem = {
  id: 'src/main.ts',
  kind: 'mention',
  label: 'main.ts',
  description: 'src',
  insertText: '@src/main.ts ',
};

describe('ChatComposerMenu 提及行图标', () => {
  it('目录行使用共享目录图标并传入目录名', () => {
    const { container } = renderMenu({ currentItems: [DIRECTORY_ITEM] });

    const leadingIcon = container.querySelector('[data-folder-icon-name="components"]');
    expect(leadingIcon).toBeTruthy();
    expect(leadingIcon?.getAttribute('width')).toBe('14');
    expect(container.querySelector('[data-file-icon-path]')).toBeNull();
  });

  it('文件行使用共享文件图标并传入相对路径', () => {
    const { container } = renderMenu({ currentItems: [FILE_ITEM] });

    const leadingIcon = container.querySelector('[data-file-icon-path="src/main.ts"]');
    expect(leadingIcon).toBeTruthy();
    expect(leadingIcon?.getAttribute('width')).toBe('14');
  });

  it('父目录提示渲染目录图标，名称取描述的最后一个路径段', () => {
    const { container } = renderMenu({
      currentItems: [{ ...FILE_ITEM, description: 'src/components' }],
    });

    const hintIcon = container.querySelector('[data-folder-icon-name="components"]');
    expect(hintIcon).toBeTruthy();
    expect(hintIcon?.getAttribute('width')).toBe('12');
  });

  it('工作区根目录（description 为空）不渲染父目录提示', () => {
    const { container } = renderMenu({
      currentItems: [{ ...FILE_ITEM, description: '' }],
    });

    expect(container.querySelector('[data-file-icon-path="src/main.ts"]')).toBeTruthy();
    expect(container.querySelector('[data-folder-icon-name]')).toBeNull();
  });
});

describe('ChatComposerMenu 刷新工作区索引', () => {
  it('mention 菜单渲染刷新按钮，点击触发回调', () => {
    const onRefreshMention = vi.fn();
    renderMenu({ onRefreshMention });

    const button = screen.getByRole('button', { name: '刷新工作区索引' });
    fireEvent.click(button);

    expect(onRefreshMention).toHaveBeenCalledTimes(1);
  });

  it('检索中禁用刷新按钮并展示刷新中提示', () => {
    renderMenu({ onRefreshMention: vi.fn(), mentionLoading: true });

    const button = screen.getByRole('button', { name: '刷新工作区索引' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('title')).toBe('正在刷新索引…');
  });

  it('slash 菜单不渲染刷新按钮', () => {
    renderMenu({
      composerMenu: { type: 'slash', query: '', start: 0, end: 1, selectedIndex: 0 },
      onRefreshMention: vi.fn(),
    });

    expect(screen.queryByRole('button', { name: '刷新工作区索引' })).toBeNull();
  });
});

const SLASH_MENU: NonNullable<ComposerMenuState> = {
  type: 'slash',
  query: '',
  start: 0,
  end: 1,
  selectedIndex: 0,
};

function slashItem(
  id: string,
  source: SlashCommandItem['source'],
  label: string,
  badgeLabel: string,
): SlashCommandItem {
  return {
    id,
    kind: 'slash',
    source,
    type: 'insert',
    label,
    description: `${label} 的说明`,
    badgeLabel,
    insertText: `${label} `,
    onSelect: async () => undefined,
  };
}

const GROUPED_SLASH_ITEMS: SlashCommandItem[] = [
  slashItem('client:dispatch', 'quick', '/dispatch', '快捷'),
  slashItem('cmd:compact', 'command', 'compact', '命令'),
  slashItem('skill:tdd', 'skill', 'tdd', '技能'),
  slashItem('skill:review', 'skill', 'review', '技能'),
  slashItem('tool:bash', 'tool', 'bash', '工具'),
  slashItem('agent:hephaestus', 'agent', 'hephaestus', '内置Agent'),
  slashItem('mcp:grep', 'mcp', 'grep_app', 'MCP'),
];

describe('ChatComposerMenu 斜杠命令分组', () => {
  it('按来源分组展示标题与数量，组顺序固定且只渲染有命中的分组', () => {
    const { container } = renderMenu({
      composerMenu: SLASH_MENU,
      currentItems: GROUPED_SLASH_ITEMS,
      slashIncludesWorkspaceCatalog: true,
    });

    const groups = Array.from(container.querySelectorAll<HTMLElement>('[data-slash-group]'));
    expect(groups.map((group) => group.getAttribute('data-slash-group'))).toEqual([
      'quick',
      'command',
      'skill',
      'tool',
      'agent',
      'mcp',
    ]);
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual([
      '快捷命令',
      '命令',
      '技能',
      '工具',
      'Agent',
      'MCP',
    ]);

    const skillGroup = groups.find((group) => group.getAttribute('data-slash-group') === 'skill');
    expect(skillGroup?.textContent).toContain('技能');
    expect(skillGroup?.textContent).toContain('2');
    expect(skillGroup?.textContent).toContain('tdd');
    expect(skillGroup?.textContent).toContain('review');
  });

  it('查询过滤后空分组隐藏', () => {
    const { container } = renderMenu({
      composerMenu: { ...SLASH_MENU, query: 'tdd' },
      currentItems: [GROUPED_SLASH_ITEMS[0]!, GROUPED_SLASH_ITEMS[2]!],
      slashIncludesWorkspaceCatalog: true,
    });

    const groups = Array.from(container.querySelectorAll<HTMLElement>('[data-slash-group]'));
    expect(groups.map((group) => group.getAttribute('data-slash-group'))).toEqual([
      'quick',
      'skill',
    ]);
  });

  it('分组后仍保留扁平下标：悬浮与点击使用原列表位置定位条目', () => {
    const onComposerHover = vi.fn();
    const onApplyComposerSelection = vi.fn();
    renderMenu({
      composerMenu: { ...SLASH_MENU, selectedIndex: 2 },
      currentItems: GROUPED_SLASH_ITEMS,
      slashIncludesWorkspaceCatalog: true,
      onComposerHover,
      onApplyComposerSelection,
    });

    const reviewButton = screen.getByText('review').closest('button');
    expect(reviewButton).toBeTruthy();
    fireEvent.mouseEnter(reviewButton!);
    fireEvent.click(reviewButton!);

    expect(onComposerHover).toHaveBeenCalledWith(3);
    expect(onApplyComposerSelection).toHaveBeenCalledWith(GROUPED_SLASH_ITEMS[3]);
  });

  it('mention 菜单保持扁平列表，不渲染分组容器', () => {
    const { container } = renderMenu({ currentItems: [FILE_ITEM] });

    expect(container.querySelector('[data-slash-group]')).toBeNull();
  });
});
