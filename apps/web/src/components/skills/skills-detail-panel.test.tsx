/**
 * `/skills` 中列详情的内容契约：
 *
 *   1. 描述只在头部 `.skills-detail__subtitle` 出现一次——概览里不再重复「简介」块
 *      （现场截图里同一段英文在头部与概览各出现一次）。
 *   2. 概览仍保留「基本信息」。
 */

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { MarketSkillDetail } from '@openAwork/shared-ui';
import { SkillsDetailPanel } from './skills-detail-panel.js';
import type { SkillRow } from './skills-page-model.js';

afterEach(cleanup);

const DESCRIPTION = 'Automate API security directly in Claude Code with 42Crunch.';

const row: SkillRow = {
  id: 'skill-1',
  name: '42crunch-api-security-testing',
  version: '1.0.0',
  description: DESCRIPTION,
  category: 'system',
  tags: ['security'],
  downloads: 0,
  verified: true,
  installable: true,
  source: 'claude-marketplace:anthropics-official',
  installedVersion: null,
  latestVersion: null,
  enabled: null,
  preinstalled: false,
  hasUpdate: false,
  actionLabel: '安装',
  dirPath: null,
  workspaceRelativePath: null,
  systemSourced: false,
};

const detail: MarketSkillDetail = {
  id: row.id,
  name: row.name,
  version: row.version,
  description: DESCRIPTION,
  category: row.category,
  tags: row.tags,
  downloads: 0,
  verified: true,
  installable: true,
  author: '42Crunch',
  license: '',
  readme: '',
  permissions: [],
};

function renderDetail() {
  return render(
    <SkillsDetailPanel
      tab="market"
      row={row}
      detail={detail}
      detailLoading={false}
      busy={false}
      onInstall={() => undefined}
      onToggle={() => undefined}
      onUpdate={() => undefined}
      onUninstall={() => undefined}
    />,
  );
}

describe('SkillsDetailPanel 概览', () => {
  it('描述只在头部出现一次，概览不再重复简介', () => {
    const { container } = renderDetail();

    const occurrences = (container.textContent ?? '').split(DESCRIPTION).length - 1;
    expect(occurrences).toBe(1);
    expect(container.querySelector('.skills-doc h3')?.textContent).toBe('基本信息');
  });
});
