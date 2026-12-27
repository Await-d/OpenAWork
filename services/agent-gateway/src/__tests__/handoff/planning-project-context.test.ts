import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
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
