import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectAgentdocsPlanningContext,
  collectPlanningProjectContext,
  formatPlanningProjectInvestigationFailure,
} from '../../handoff/runner/planning-project-context.js';

describe('规划项目证据', () => {
  it('收集目录与脚本并排除依赖和环境密钥', async () => {
    const root = await mkdtemp(join(tmpdir(), 'planning-context-'));
    try {
      await mkdir(join(root, 'src'));
      await mkdir(join(root, 'node_modules'));
      await writeFile(join(root, 'src', 'main.ts'), 'export const main = 1;');
      await writeFile(join(root, '.env'), 'SECRET=must-not-read');
      await writeFile(join(root, 'node_modules', 'private.txt'), 'dependency');
      await writeFile(join(root, 'package.json'), '{"scripts":{"test":"vitest run"}}');
      await writeFile(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["crates/blog"]');
      const context = await collectPlanningProjectContext(root);
      expect(context).toContain('main.ts');
      expect(context).toContain('vitest run');
      expect(context).toContain('crates/blog');
      expect(context).not.toContain('must-not-read');
      expect(context).not.toContain('private.txt');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('安全读取 .agentdocs 的规则 / 索引 / 活跃 workflow，忽略 done、隐藏文件与外部符号链接', async () => {
    const root = await mkdtemp(join(tmpdir(), 'planning-agentdocs-'));
    const outside = await mkdtemp(join(tmpdir(), 'planning-agentdocs-outside-'));
    try {
      await mkdir(join(root, '.agentdocs', 'workflow', 'done'), { recursive: true });
      await writeFile(
        join(root, '.agentdocs', 'local-rules.md'),
        'local rules: keep T001 stable and no direct SQL',
      );
      await writeFile(join(root, '.agentdocs', 'index.md'), 'index: current task 261227-game');
      await writeFile(join(root, '.agentdocs', '.env'), 'AGENTDOCS_SECRET=must-not-read');
      await writeFile(
        join(root, '.agentdocs', 'workflow', '261227-current.md'),
        'active workflow decision: use React + Vite',
      );
      await writeFile(
        join(root, '.agentdocs', 'workflow', 'done', '261001-old.md'),
        'archived workflow should not leak',
      );
      const secretFile = join(outside, 'secret.md');
      await writeFile(secretFile, 'external secret through symlink');
      await symlink(secretFile, join(root, '.agentdocs', 'workflow', 'linked.md'));

      const context = await collectPlanningProjectContext(root);
      expect(context).toContain('local rules: keep T001 stable and no direct SQL');
      expect(context).toContain('index: current task 261227-game');
      expect(context).toContain('active workflow decision: use React + Vite');
      expect(context).toContain('工作区 agentdocs 上下文');
      expect(context).not.toContain('archived workflow should not leak');
      expect(context).not.toContain('AGENTDOCS_SECRET');
      expect(context).not.toContain('external secret through symlink');
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('.agentdocs 上下文有字符上限并按活跃度选择 workflow 文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'planning-agentdocs-limit-'));
    try {
      await mkdir(join(root, '.agentdocs', 'workflow'), { recursive: true });
      await writeFile(join(root, '.agentdocs', 'index.md'), 'index');
      for (let index = 0; index < 6; index += 1) {
        await writeFile(
          join(root, '.agentdocs', 'workflow', `task-${index}.md`),
          `workflow-${index} ` + 'x'.repeat(300),
        );
      }
      const context = await collectAgentdocsPlanningContext(root, 900);
      expect(context.length).toBeLessThanOrEqual(1050);
      expect(context).toContain('已截断');
      expect(
        context.match(/--- \.agentdocs\/workflow\/task-\d\.md ---/g)?.length ?? 0,
      ).toBeLessThanOrEqual(4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('单个 .agentdocs 文件超过字节上限时明确标记已截断', async () => {
    const root = await mkdtemp(join(tmpdir(), 'planning-agentdocs-file-limit-'));
    try {
      await mkdir(join(root, '.agentdocs'), { recursive: true });
      await writeFile(join(root, '.agentdocs', 'index.md'), `index-prefix ${'x'.repeat(7000)}`);
      const context = await collectAgentdocsPlanningContext(root);
      expect(context).toContain('index-prefix');
      expect(context).toContain('已截断');
      expect(context.length).toBeLessThan(7000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('调查阶段失败时保留已采集的项目目录/配置证据，只有没采集到才说目录不可读', () => {
    const collected = '项目根目录：/home/await/project/blog\ncrates/\nCargo.toml';
    const preserved = formatPlanningProjectInvestigationFailure({
      collectedContext: collected,
      errorMessage: 'upstream generate timeout (180000ms)',
      workingDir: '/home/await/project/blog',
    });
    expect(preserved).toContain(collected);
    expect(preserved).toContain('项目调查阶段失败');
    expect(preserved).not.toContain('当前不可读');
    expect(preserved).not.toContain('没有任何项目文件依据');

    const missing = formatPlanningProjectInvestigationFailure({
      collectedContext: null,
      errorMessage: 'ENOENT',
      workingDir: '/missing',
    });
    expect(missing).toContain('当前不可读');
    expect(missing).toContain('没有任何项目文件依据');
  });
});
