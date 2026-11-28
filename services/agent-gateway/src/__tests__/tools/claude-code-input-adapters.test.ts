import { describe, expect, it } from 'vitest';

import {
  normalizeInputForCanonical,
  UnsupportedToolError,
} from '../../claude-code/claude-code-input-adapters.js';
import { buildGatewayToolDefinitions } from '../../tools/tool-definitions.js';

describe('Claude Code 输入适配', () => {
  it('将后台 Bash 请求路由到后台执行工具', () => {
    const normalized = normalizeInputForCanonical('Bash', {
      command: 'pnpm dev',
      description: '启动开发服务',
      run_in_background: true,
      timeout: 60_000,
      workdir: 'E:/01.Projects/OpenAWork',
    });

    expect(normalized).toEqual({
      canonicalName: 'run_bash_in_background',
      normalizedFields: {
        command: 'pnpm dev',
        description: '启动开发服务',
        timeout: 60_000,
        workdir: 'E:/01.Projects/OpenAWork',
      },
      remapped: true,
    });
  });

  it.each([
    {
      input: { url: 'https://example.com', prompt: '提取标题' },
      presentedName: 'WebFetch',
    },
    {
      input: { query: 'OpenAWork', allowed_domains: ['github.com'] },
      presentedName: 'WebSearch',
    },
    {
      input: { pattern: 'TODO', multiline: true },
      presentedName: 'Grep',
    },
    {
      input: { file_path: 'report.pdf', pages: '1-2' },
      presentedName: 'Read',
    },
    {
      input: { skill: 'programming', args: 'strict' },
      presentedName: 'Skill',
    },
    {
      input: { command: 'git status', dangerouslyDisableSandbox: true },
      presentedName: 'Bash',
    },
  ])('拒绝无法等价实现的 $presentedName 字段', ({ input, presentedName }) => {
    expect(() => normalizeInputForCanonical(presentedName, input)).toThrow(UnsupportedToolError);
  });

  it('保留 AskUserQuestion 选项预览数据', () => {
    const normalized = normalizeInputForCanonical('AskUserQuestion', {
      questions: [
        {
          question: '选择环境？',
          header: '环境',
          options: [{ label: '预览', description: '预览环境', preview: 'preview.example.com' }],
        },
      ],
    });

    expect(normalized.normalizedFields).toMatchObject({
      questions: [
        {
          options: [{ preview: 'preview.example.com' }],
        },
      ],
    });
  });

  it('透传 AskUserQuestion 的 nodeId / round / recommended 字段', () => {
    // 这三个字段都在 `question` 工具的 zod 契约里（`recommended` 还驱动前端
    // 「推荐」徽标），适配层此前静默丢弃，模型传了也不生效。
    const normalized = normalizeInputForCanonical('AskUserQuestion', {
      questions: [
        {
          question: '选择环境？',
          header: '环境',
          nodeId: 'agent-commission-closure',
          round: 1,
          options: [{ label: '预览', description: '预览环境', recommended: true }],
        },
      ],
    });

    expect(normalized.normalizedFields).toMatchObject({
      questions: [
        {
          nodeId: 'agent-commission-closure',
          round: 1,
          options: [{ label: '预览', recommended: true }],
        },
      ],
    });
  });

  it('AskUserQuestion 的非对象元素原样透传，交给下游 zod 报真实类型错误', () => {
    const normalized = normalizeInputForCanonical('AskUserQuestion', {
      questions: ['annotations":{"round":1}Junkdata 1 Here:'],
    });

    const questions = normalized.normalizedFields['questions'] as unknown[];
    expect(typeof questions[0]).toBe('string');
    expect(questions[0]).toBe('annotations":{"round":1}Junkdata 1 Here:');
  });

  it('拒绝缺少子代理类型的 Agent 请求', () => {
    expect(() =>
      normalizeInputForCanonical('Agent', {
        description: '检查仓库',
        prompt: '检查当前仓库的工具实现。',
      }),
    ).toThrow(UnsupportedToolError);
  });

  it('拒绝包含本网关未实现执行语义的 Agent 请求', () => {
    expect(() =>
      normalizeInputForCanonical('Agent', {
        description: '检查仓库',
        prompt: '检查当前仓库的工具实现。',
        subagent_type: 'explore',
        model: 'opus',
      }),
    ).toThrow(UnsupportedToolError);
  });

  it('向模型声明的提问 schema 与本地 question 契约对齐', () => {
    const tool = buildGatewayToolDefinitions().find(
      (definition) => definition.function.name === 'AskUserQuestion',
    );
    const serialized = JSON.stringify(tool?.function.parameters.properties['questions']);

    // 可透传字段：选项预览 + 推荐标记 + 澄清轮次绑定。
    expect(serialized).toContain('"preview"');
    expect(serialized).toContain('"recommended"');
    expect(serialized).toContain('"nodeId"');
    expect(serialized).toContain('"round"');
    // 从未被任何代码消费，且会诱使模型把注解塞进 questions 数组。
    expect(serialized).not.toContain('annotations');
  });
});
