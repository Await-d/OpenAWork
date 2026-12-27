import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatWorkspaceTaskSnapshotForPrompt,
  parseWorkspaceTasksContent,
  readWorkspaceTaskSnapshot,
} from '../../team/workspace-task-snapshot.js';

describe('workspace-task-snapshot', () => {
  it('解析 tasks.md 中已完成/未完成任务', () => {
    const tasks = parseWorkspaceTasksContent(
      [
        '# 任务清单',
        '- [ ] T001 [KIND:build] [SURFACE:cross-cutting] 初始化项目基础 - 可启动',
        '- [x] T002 [KIND:build] [SURFACE:data] 实现 Repository - 可读文章',
        '  - Create: `src/article.ts`',
      ].join('\n'),
    );
    expect(tasks).toEqual([
      { completed: false, id: 'T001', title: expect.stringContaining('初始化项目基础') },
      { completed: true, id: 'T002', title: expect.stringContaining('实现 Repository') },
    ]);
  });

  it('读取工作区 .agentdocs 并生成提示摘要', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'openawork-workspace-task-snapshot-'));
    try {
      mkdirSync(join(workspace, '.agentdocs'), { recursive: true });
      writeFileSync(
        join(workspace, '.agentdocs', 'tasks.md'),
        ['- [ ] T001 初始化博客项目基础 - 项目可启动', '- [x] T002 已完成任务 - 已验证'].join('\n'),
      );
      writeFileSync(join(workspace, '.agentdocs', 'spec.md'), '# Spec');
      writeFileSync(join(workspace, '.agentdocs', 'plan.md'), '# Plan');

      const snapshot = await readWorkspaceTaskSnapshot(workspace);
      expect(snapshot?.totalTaskCount).toBe(2);
      expect(snapshot?.pendingTaskCount).toBe(1);
      expect(snapshot?.completedTaskCount).toBe(1);
      expect(snapshot?.artifactFiles).toEqual(['plan.md', 'spec.md', 'tasks.md']);

      const prompt = formatWorkspaceTaskSnapshotForPrompt(snapshot!);
      expect(prompt).toContain('工作区 .agentdocs/tasks.md 识别到任务 2 个');
      expect(prompt).toContain('T001 初始化博客项目基础');
      expect(prompt).toContain('.agentdocs/plan.md');
    } finally {
      rmSync(workspace, { force: true, recursive: true });
    }
  });

  it('工作区没有 tasks.md 时返回 null', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'openawork-workspace-no-tasks-'));
    try {
      expect(await readWorkspaceTaskSnapshot(workspace)).toBeNull();
    } finally {
      rmSync(workspace, { force: true, recursive: true });
    }
  });
});
