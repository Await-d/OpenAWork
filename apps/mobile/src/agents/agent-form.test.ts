import { describe, expect, it } from 'vitest';
import {
  agentFormValuesFromRecord,
  buildCreateAgentInput,
  buildUpdateAgentInput,
  validateAgentForm,
  validateAgentUpdateForm,
  type MobileAgentFormValues,
} from './agent-form';

const VALID: MobileAgentFormValues = {
  label: '  代码审查  ',
  description: ' 审查 PR  ',
  model: '  openai/gpt-5  ',
  systemPrompt: '  你是审查专家  ',
  enabled: true,
};

describe('validateAgentForm', () => {
  it('合法表单返回 null', () => {
    expect(validateAgentForm(VALID)).toBeNull();
  });

  it('名称与系统提示词必填', () => {
    expect(validateAgentForm({ ...VALID, label: '  ' })).toBe('请输入 Agent 名称');
    expect(validateAgentForm({ ...VALID, systemPrompt: '  ' })).toBe('请输入系统提示词');
  });

  it('限制名称、描述与模型长度', () => {
    expect(validateAgentForm({ ...VALID, label: 'a'.repeat(81) })).toBe(
      'Agent 名称不能超过 80 个字符',
    );
    expect(validateAgentForm({ ...VALID, description: 'a'.repeat(401) })).toBe(
      '描述不能超过 400 个字符',
    );
    expect(validateAgentForm({ ...VALID, model: 'a'.repeat(201) })).toBe('模型不能超过 200 个字符');
  });
});

describe('buildCreateAgentInput', () => {
  it('裁剪字段并保留可选模型', () => {
    expect(buildCreateAgentInput(VALID)).toEqual({
      aliases: [],
      description: '审查 PR',
      enabled: true,
      label: '代码审查',
      model: 'openai/gpt-5',
      systemPrompt: '你是审查专家',
    });
  });

  it('模型为空时不发送 model 字段', () => {
    const input = buildCreateAgentInput({ ...VALID, model: '   ' });
    expect(input).not.toHaveProperty('model');
    expect(input.systemPrompt).toBe('你是审查专家');
  });
});

describe('agentFormValuesFromRecord', () => {
  it('优先读取当前提示词，缺失时回落到内置默认提示词', () => {
    expect(
      agentFormValuesFromRecord({
        description: '描述',
        enabled: false,
        label: '审查',
        model: 'openai/gpt-5',
        systemPrompt: '当前提示词',
      }),
    ).toEqual({
      description: '描述',
      enabled: false,
      label: '审查',
      model: 'openai/gpt-5',
      systemPrompt: '当前提示词',
    });

    expect(
      agentFormValuesFromRecord({
        description: '',
        enabled: true,
        label: '内置',
        promptMetadata: { defaultText: '默认提示词', hasPromptOverride: false },
      }).systemPrompt,
    ).toBe('默认提示词');
  });
});

describe('validateAgentUpdateForm', () => {
  it('自定义 Agent 复用创建校验，内置 Agent 不要求名称与提示词', () => {
    expect(validateAgentUpdateForm({ ...VALID, label: ' ' }, 'custom')).toBe('请输入 Agent 名称');
    expect(
      validateAgentUpdateForm({ ...VALID, label: ' ', systemPrompt: '' }, 'builtin'),
    ).toBeNull();
    expect(validateAgentUpdateForm({ ...VALID, model: 'a'.repeat(201) }, 'builtin')).toBe(
      '模型不能超过 200 个字符',
    );
  });
});

describe('buildUpdateAgentInput', () => {
  it('自定义 Agent 提交可编辑字段并裁剪空白', () => {
    expect(buildUpdateAgentInput({ ...VALID, enabled: false }, 'custom')).toEqual({
      description: '审查 PR',
      enabled: false,
      label: '代码审查',
      model: 'openai/gpt-5',
      systemPrompt: '你是审查专家',
    });
    expect(buildUpdateAgentInput({ ...VALID, model: '  ' }, 'custom')).not.toHaveProperty('model');
  });

  it('内置 Agent 只提交模型与提示词，清空提示词表示恢复默认', () => {
    expect(buildUpdateAgentInput(VALID, 'builtin')).toEqual({
      model: 'openai/gpt-5',
      systemPrompt: '你是审查专家',
    });
    expect(buildUpdateAgentInput({ ...VALID, model: '', systemPrompt: '  ' }, 'builtin')).toEqual({
      systemPrompt: null,
    });
  });
});
