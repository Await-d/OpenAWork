/**
 * `/skills` 三栏工作台的布局验收夹具。
 *
 * 只服务 harness（真实浏览器截图），不进产物、不被页面引用。数据刻意照抄真机现场：
 * 24 条 / 共 356 条 / 第 1 页，来源 `claude-marketplace.anthropic-official`（长串，
 * 用来暴露右列元信息表的换行行为），描述取真实长度（用来暴露中列的词行长）。
 */

import type { MarketSkillDetail } from '@openAwork/shared-ui';
import type { SkillRow } from '../src/components/skills/skills-page-model.js';

const LONG_DESCRIPTION =
  'Automate API security directly in Claude Code with 42Crunch - automatically audit OpenAPI specs, ' +
  'detect vulnerabilities aligned with OWASP API Security risks (including BOLA/BFLA), and apply ' +
  'AI-powered fixes. Designed for AI-assisted development workflows, it provides continuous ' +
  'guardrails through an audit->scan->remediate->validate loop, ensuring APIs meet enterprise ' +
  'security standards before deployment.';

const NAMES = [
  '42crunch-api-security-testing',
  'adobe-for-creativity',
  'agent-sdk-dev',
  'agentforce-adlc',
  'ai-plugins',
  'aikido',
  'airtable',
  'airwallex-agents',
  'algolia',
  'amplitude',
  'anthropic-internal-tools',
  'apollo-graphql',
  'asana',
  'atlassian-jira',
  'aws-cdk-helper',
  'azure-devops',
  'browser-automation-kit',
  'buildkite',
  'canva-design',
  'circleci',
  'clerk-auth',
  'cloudflare-workers',
  'codecov',
  'confluence-sync',
];

export const MARKET_ROWS: SkillRow[] = NAMES.map((name, index) => ({
  id: `skill-${index + 1}`,
  name,
  version: '1.0.0',
  description: LONG_DESCRIPTION,
  category: 'system',
  tags: ['security', '42Crunch'],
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
}));

export const MARKET_DETAIL: MarketSkillDetail = {
  id: MARKET_ROWS[0]!.id,
  name: MARKET_ROWS[0]!.name,
  version: '1.0.0',
  description: LONG_DESCRIPTION,
  category: 'system',
  tags: ['security', '42Crunch'],
  downloads: 0,
  verified: true,
  installable: true,
  author: '42Crunch',
  license: '',
  readme: '# 42Crunch\n\nAutomate API security directly in Claude Code.',
  permissions: [],
};

export const MARKET_TOTAL = 356;
