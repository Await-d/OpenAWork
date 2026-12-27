// @vitest-environment jsdom
/**
 * TeamTemplatesPage · 小屏 / 手机端响应式布局回归。
 *
 * 缺陷：`/settings/templates` 页面此前是「256px 左栏 + 1fr 工作区」固定双栏，
 * 375px 手机上工作区只剩 ~87px；页头一排按钮也不折行，整页横向溢出。
 *
 * 现在的口径（断点与设置页 `useCompactSettingsLayout` 同源）：
 *  - ≤1179（belowDesktop）：body 收成单列、列表改由 `TemplateListDrawer` 抽屉承载；
 *  - ≤767（mobile）：页头副标题隐藏；
 *  - ≥1180：仍是左栏 256px + 1fr 双栏，列表内联，不出现「打开模板列表」按钮。
 *
 * 测试放在 `pages/settings/` 而不是紧挨页面：`pages/team/runtime/shared/team-dead-modules.test.ts`
 * 把 team 内的 import 一律当「团队内引用」，路由级入口 `TeamTemplatesPage.tsx` 一旦被 team 内
 * 测试 import，`EXTERNAL_REFERENCED_MODULES` 的「零团队内引用」判据就会失效。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowTemplateRecord } from '@openAwork/web-client';
import type { FixedTeamMemberSlot } from '@openAwork/shared';

const TEMPLATE: WorkflowTemplateRecord = {
  id: 'tpl-1',
  name: '测试模板',
  description: '响应式布局用夹具',
  category: 'team-playbook',
  metadata: {
    teamTemplate: {
      memberSlots: [
        {
          id: 'reception:intake',
          layer: 'reception',
          specialty: 'intake',
          displayName: '接待官',
          personaKey: 'reception:intake',
          toolsets: ['read'],
          required: true,
        } as FixedTeamMemberSlot,
      ],
    },
  },
  nodes: [],
  edges: [],
};

vi.mock('../team/runtime/hooks/use-team-workflow-templates.js', () => ({
  useTeamWorkflowTemplates: () => ({
    busy: false,
    canCreateTemplate: true,
    createTemplate: vi.fn(async () => true),
    duplicateTemplate: vi.fn(async () => true),
    error: null,
    loading: false,
    refresh: vi.fn(),
    removeTemplate: vi.fn(async () => true),
    templates: [TEMPLATE],
    templateCount: 1,
    updateTemplate: vi.fn(async () => true),
  }),
}));

vi.mock('../team/views/templates/use-model-catalog.js', () => ({
  useModelCatalog: () => ({
    providers: [],
    allModels: [],
    loading: false,
    error: null,
    reload: vi.fn(),
  }),
}));

vi.mock('../team/views/templates/use-capability-catalog.js', () => ({
  useCapabilityCatalog: () => ({
    skills: [],
    mcpServers: [],
    loading: false,
    error: null,
    reload: vi.fn(),
  }),
}));

vi.mock('../team/views/templates/use-template-preferences.js', () => ({
  useTemplatePreferences: () => ({
    prefs: { favorites: [], recent: {}, usage: {} },
    isFavorite: () => false,
    toggleFavorite: vi.fn(),
    recordUsage: vi.fn(),
    prune: vi.fn(),
  }),
}));

import TeamTemplatesPage from '../team/views/TeamTemplatesPage.js';

function installMatchMedia(width: number): () => void {
  const originalMatchMedia = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const maxWidth = /max-width:\s*(\d+)px/.exec(query)?.[1];
      const minWidth = /min-width:\s*(\d+)px/.exec(query)?.[1];
      const matches = maxWidth
        ? width <= Number(maxWidth)
        : minWidth
          ? width >= Number(minWidth)
          : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
  return () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/settings/templates']}>
      <TeamTemplatesPage />
    </MemoryRouter>,
  );
}

/** 页面根下第二个子节点是 body 双栏容器（第一个是 header）。 */
function readBodyGridColumns(): string {
  const pageRoot = document.querySelector('.page-root');
  const body = pageRoot?.children[1] as HTMLElement | undefined;
  return body?.style.gridTemplateColumns ?? '';
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TeamTemplatesPage · 小屏响应式', () => {
  it('手机（375px）：body 收成单列、列表进抽屉，不再渲染 256px 固定左栏', async () => {
    const restore = installMatchMedia(375);
    try {
      renderPage();

      expect(readBodyGridColumns()).toBe('minmax(0, 1fr)');
      // 列表不再内联：搜索框只在抽屉里出现
      expect(screen.queryByPlaceholderText('搜索模板 / 成员…')).toBeNull();

      const openListButton = screen.getByRole('button', { name: '打开模板列表' });
      fireEvent.click(openListButton);

      await waitFor(() => {
        expect(screen.getByRole('dialog', { name: '模板列表' })).not.toBeNull();
      });
      expect(screen.getByPlaceholderText('搜索模板 / 成员…')).not.toBeNull();

      fireEvent.click(screen.getByRole('button', { name: '关闭模板列表' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: '模板列表' })).toBeNull();
      });
    } finally {
      restore();
    }
  });

  it('手机（375px）：页头副标题隐藏，不挤占窄屏标题行', () => {
    const restore = installMatchMedia(375);
    try {
      renderPage();
      expect(screen.queryByText('五层 roster · 复用至新建会话向导')).toBeNull();
    } finally {
      restore();
    }
  });

  it('桌面（1440px）：仍为 256px 左栏 + 1fr 双栏，列表内联且无抽屉入口', () => {
    const restore = installMatchMedia(1440);
    try {
      renderPage();

      expect(readBodyGridColumns()).toBe('256px 1fr');
      expect(screen.getByPlaceholderText('搜索模板 / 成员…')).not.toBeNull();
      expect(screen.queryByRole('button', { name: '打开模板列表' })).toBeNull();
      expect(screen.getByText('五层 roster · 复用至新建会话向导')).not.toBeNull();
    } finally {
      restore();
    }
  });
});
