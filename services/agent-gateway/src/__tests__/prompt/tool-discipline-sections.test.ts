/**
 * P0 工具注入调整回归：
 *  - 环境上下文块（对齐 Codex `<environment_context>`）进入 stable 段；
 *  - bash / todo 的行为纪律从工具描述迁到「工具使用指南」章节（按工具面筛选）；
 *  - 描述里不再重复已迁出的内容。
 */
import { describe, expect, it } from 'vitest';
import {
  buildEnvironmentContextPrompt,
  buildTwoPartSystemPrompts,
} from '../../routes/stream-system-prompts.js';
import { buildToolDisciplineSections } from '../../prompt/tool-sections.js';
import { bashToolDefinition } from '../../tools/bash-tools.js';
import { codeRunToolDefinition } from '../../tools/code-tools.js';
import { todoWriteTool } from '../../tools/todo-tools.js';

describe('环境上下文块（<environment_context>）', () => {
  it('按注入字段渲染 OS / Shell / 日期', () => {
    const prompt = buildEnvironmentContextPrompt({
      platform: 'linux',
      arch: 'x64',
      shell: 'bash',
      date: '2026-12-17',
    });

    expect(prompt).toContain('<environment_context>');
    expect(prompt).toContain('操作系统：Linux（linux，x64）');
    expect(prompt).toContain('默认 Shell：bash');
    expect(prompt).toContain('当前日期：2026-12-17');
    expect(prompt).toContain('</environment_context>');
  });

  it('Windows 平台按 win32 渲染', () => {
    const prompt = buildEnvironmentContextPrompt({
      platform: 'win32',
      arch: 'x64',
      date: '2026-12-17',
    });

    expect(prompt).toContain('操作系统：Windows（win32，x64）');
    expect(prompt).toContain('默认 Shell：');
  });

  it('stable 段：环境上下文在 workspace 之后、lsp 之前；工具纪律章节在 lsp 之后', () => {
    const { stable } = buildTwoPartSystemPrompts({
      routeSystemPrompt: '<<ROUTE>>',
      workspaceCtx: '<<WORKSPACE>>',
      environmentContextPrompt: '<<ENV>>',
      lspGuidance: '<<LSP>>',
      toolUsageSectionsPrompt: '<<TOOLS>>',
    });

    expect(stable).toContain('<<ENV>>');
    expect(stable).toContain('<<TOOLS>>');
    expect(stable.indexOf('<<WORKSPACE>>')).toBeLessThan(stable.indexOf('<<ENV>>'));
    expect(stable.indexOf('<<ENV>>')).toBeLessThan(stable.indexOf('<<LSP>>'));
    expect(stable.indexOf('<<LSP>>')).toBeLessThan(stable.indexOf('<<TOOLS>>'));
  });
});

describe('buildToolDisciplineSections（工具描述迁出的纪律章节）', () => {
  it('按工具面筛选：bash / todo 各自独立', () => {
    const bashOnly = buildToolDisciplineSections(new Set(['bash']));
    expect(bashOnly).toContain('bash 工具使用纪律');
    expect(bashOnly).toContain('文件操作一律用专用工具');
    expect(bashOnly).not.toContain('任务清单（todo）使用策略');

    const todoOnly = buildToolDisciplineSections(new Set(['todowrite']));
    expect(todoOnly).toContain('任务清单（todo）使用策略');
    expect(todoOnly).not.toContain('bash 工具使用纪律');

    expect(buildToolDisciplineSections(new Set(['read']))).toBe('');
  });
});

describe('工具描述瘦身（纪律已迁出到系统提示）', () => {
  it('bash 描述不再重复 OS / Shell 与文件操作纪律', () => {
    expect(bashToolDefinition.description).not.toContain('请注意：操作系统');
    expect(bashToolDefinition.description).not.toContain('文件操作一律用专用工具');
    // 接口语义与守卫约束仍保留在描述里。
    expect(bashToolDefinition.description).toContain('workdir');
    expect(bashToolDefinition.description).toContain('命令替换');
  });

  it('run_code 描述不再重复 PTC 工具选择规则（系统提示已有）', () => {
    expect(codeRunToolDefinition.description).not.toContain('多步工具协作的首选工具');
    expect(codeRunToolDefinition.description).toContain('执行一段 JavaScript 编排脚本');
  });

  it('todowrite 描述只留接口语义与指引指针，不再内嵌长示例', () => {
    expect(todoWriteTool.description).not.toContain('<example>');
    expect(todoWriteTool.description).toContain('任务清单（todo）使用策略');
  });
});
