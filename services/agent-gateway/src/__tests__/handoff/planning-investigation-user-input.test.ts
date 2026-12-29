import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  investigatePlanningProject,
  type PlanningInvestigationResumeState,
} from '../../handoff/runner/planning-investigation.js';

const roots: string[] = [];

function createWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'openawork-planning-user-input-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('investigatePlanningProject · 用户长输入文件', () => {
  it('工作区只有 .openAwork/user-input 文件时也能调查并读取原文', async () => {
    const root = createWorkspace();
    const relativePath = '.openAwork/user-input/user-input-0123456789abcdef.md';
    const longText = '# 长需求\n需要规划团队处理的完整需求内容。';
    mkdirSync(join(root, '.openAwork', 'user-input'), { recursive: true });
    writeFileSync(join(root, relativePath), longText, 'utf8');

    const actions = [
      JSON.stringify({ action: 'read', path: relativePath }),
      JSON.stringify({ action: 'finish', summary: '已读取长需求文件' }),
    ];
    let index = 0;
    const result = await investigatePlanningProject({
      directory: root,
      intent: `用户长输入已转为文件：${relativePath}`,
      initialContext: '项目快照',
      signal: new AbortController().signal,
      callLlm: async () => actions[index++] ?? actions[actions.length - 1]!,
    });

    expect(index).toBe(2);
    expect(result).toContain(longText);
    expect(result).toContain('调查结论：已读取长需求文件');
  });

  it('允许只读调查 .agentdocs 下的项目文档，但仍拒绝其中的隐藏文件', async () => {
    const root = createWorkspace();
    mkdirSync(join(root, '.agentdocs'), { recursive: true });
    writeFileSync(join(root, 'README.md'), '# 项目', 'utf8');
    writeFileSync(join(root, '.agentdocs', 'spec.md'), '# 当前 spec 文档', 'utf8');
    writeFileSync(join(root, '.agentdocs', '.env'), 'AGENTDOCS_SECRET=must-not-read', 'utf8');

    const actions = [
      JSON.stringify({ action: 'read', path: '.agentdocs/spec.md' }),
      JSON.stringify({ action: 'read', path: '.agentdocs/.env' }),
      JSON.stringify({ action: 'finish', summary: '已读取 agentdocs' }),
    ];
    let index = 0;
    const result = await investigatePlanningProject({
      directory: root,
      intent: '需求',
      initialContext: '项目快照',
      signal: new AbortController().signal,
      callLlm: async () => actions[index++] ?? actions[actions.length - 1]!,
    });

    expect(result).toContain('# 当前 spec 文档');
    expect(result).toContain('拒绝访问：.agentdocs/.env');
    expect(result).not.toContain('AGENTDOCS_SECRET');
  });

  it('工作区只有 .agentdocs 文档时仍进入调查，并支持 offset/limit 分页读取', async () => {
    const root = createWorkspace();
    mkdirSync(join(root, '.agentdocs'), { recursive: true });
    writeFileSync(join(root, '.agentdocs', 'spec.md'), '0123456789abcdef', 'utf8');

    const actions = [
      JSON.stringify({ action: 'read', path: '.agentdocs/spec.md', offset: 4, limit: 6 }),
      JSON.stringify({ action: 'finish', summary: '已分页读取 spec' }),
    ];
    let index = 0;
    const result = await investigatePlanningProject({
      directory: root,
      intent: '需求',
      initialContext: '项目快照',
      signal: new AbortController().signal,
      callLlm: async () => actions[index++] ?? actions[actions.length - 1]!,
    });

    expect(result).toContain('offset=4，最多 6 字节');
    expect(result).toContain('456789');
    expect(result).not.toContain('0123456789abcdef');
  });

  it('仍然拒绝读取 .git 等隐藏路径，但不影响读取用户长输入文件', async () => {
    const root = createWorkspace();
    const relativePath = '.openAwork/user-input/user-input-fedcba9876543210.md';
    mkdirSync(join(root, '.openAwork', 'user-input'), { recursive: true });
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, relativePath), '长需求原文', 'utf8');
    writeFileSync(join(root, '.git', 'config'), '[core]\n', 'utf8');

    const actions = [
      JSON.stringify({ action: 'read', path: '.git/config' }),
      JSON.stringify({ action: 'read', path: relativePath }),
      JSON.stringify({ action: 'finish', summary: '已读取需求' }),
    ];
    let index = 0;
    const result = await investigatePlanningProject({
      directory: root,
      intent: '需求',
      initialContext: '项目快照',
      signal: new AbortController().signal,
      callLlm: async () => actions[index++] ?? actions[actions.length - 1]!,
    });

    expect(result).toContain('拒绝访问：.git/config');
    expect(result).toContain('长需求原文');
    expect(result).not.toContain('[core]');
  });

  it('从持久化断点继续调查，复用已有观察与访问记录', async () => {
    const root = createWorkspace();
    writeFileSync(join(root, 'a.md'), 'A 文档', 'utf8');
    writeFileSync(join(root, 'b.md'), 'B 文档', 'utf8');
    const prompts: string[] = [];
    const progresses: PlanningInvestigationResumeState[] = [];
    let calls = 0;
    const result = await investigatePlanningProject({
      directory: root,
      intent: '需求',
      initialContext: '项目快照',
      signal: new AbortController().signal,
      resumeState: {
        round: 2,
        observations: ['文件 a.md（offset=0，最多 8000 字节）：\nA 文档'],
        visited: ['read:a.md:0'],
        repeatedActions: 0,
        successfulReads: 1,
      },
      onProgress: (state) => progresses.push(state),
      callLlm: async (_system, prompt) => {
        prompts.push(prompt);
        calls += 1;
        if (calls === 1) return JSON.stringify({ action: 'read', path: 'b.md' });
        return JSON.stringify({ action: 'finish', summary: '已补齐证据' });
      },
    });

    expect(calls).toBe(2);
    expect(prompts[0]).toContain('文件 a.md');
    expect(result).toContain('文件 b.md');
    expect(result).toContain('已补齐证据');
    expect(progresses.at(-1)?.round).toBe(3);
    expect(progresses.at(-1)?.visited).toContain('read:b.md:0');
  });
});
