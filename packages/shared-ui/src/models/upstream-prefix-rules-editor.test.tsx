// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AIProviderRef, UpstreamPrefixRuleRef } from './provider-settings.types.js';
import {
  UPSTREAM_PREFIX_RULE_PRESETS,
  UpstreamPrefixRulesEditor,
  findBestPrefixRule,
  resolveUpstreamPrefixPreview,
} from './upstream-prefix-rules-editor.js';

afterEach(cleanup);

const makeProvider = (overrides: Partial<AIProviderRef> = {}): AIProviderRef => ({
  id: 'openai',
  type: 'openai',
  name: 'OpenAI',
  enabled: true,
  defaultModels: [],
  ...overrides,
});

const recommendedRules: UpstreamPrefixRuleRef[] = [
  { prefix: 'claude', protocol: 'anthropic_messages', enabled: true },
  { prefix: 'gpt-', protocol: 'responses', enabled: true },
];

describe('前缀路由预览纯函数', () => {
  it('最长前缀优先，同长度按顺序', () => {
    expect(
      findBestPrefixRule('GPT-5.6-LUNA', [
        { prefix: 'gpt-', protocol: 'responses', enabled: true },
        { prefix: 'gpt-5.6-luna', protocol: 'chat_completions', enabled: true },
      ])?.protocol,
    ).toBe('chat_completions');
  });

  it('显式上游协议 > Provider 覆盖 > 全局规则 > 未命中', () => {
    const provider = makeProvider({
      upstreamPrefixRules: [{ prefix: 'qwen3.', protocol: 'responses', enabled: true }],
    });
    expect(
      resolveUpstreamPrefixPreview({
        modelId: 'qwen3.8-max',
        provider: { ...provider, upstreamProtocol: 'chat_completions' },
        globalRules: recommendedRules,
      }),
    ).toEqual({ protocol: 'chat_completions', via: 'explicit' });

    expect(
      resolveUpstreamPrefixPreview({
        modelId: 'qwen3.8-max',
        provider,
        globalRules: [{ prefix: 'qwen3.', protocol: 'anthropic_messages', enabled: true }],
      }),
    ).toMatchObject({ protocol: 'responses', via: 'provider', matchedPrefix: 'qwen3.' });

    expect(
      resolveUpstreamPrefixPreview({
        modelId: 'claude-opus-4-0',
        provider,
        globalRules: recommendedRules,
      }),
    ).toMatchObject({ protocol: 'anthropic_messages', via: 'global', matchedPrefix: 'claude' });

    expect(
      resolveUpstreamPrefixPreview({
        modelId: 'deepseek-chat',
        provider,
        globalRules: recommendedRules,
      }),
    ).toEqual({ protocol: null, via: 'fallback' });
  });
});

describe('UpstreamPrefixRulesEditor', () => {
  it('渲染全局规则、Provider 覆盖与解析预览', () => {
    render(
      <UpstreamPrefixRulesEditor
        providers={[makeProvider()]}
        globalRules={recommendedRules}
        onUpdateGlobalRules={vi.fn()}
        onUpdateProviderRules={vi.fn()}
      />,
    );

    expect(screen.getByText('模型前缀路由')).toBeTruthy();
    expect(screen.getByText('全局规则')).toBeTruthy();
    expect(screen.getByText('Provider 覆盖规则')).toBeTruthy();
    expect(screen.getByText('解析预览')).toBeTruthy();
    expect(screen.getByLabelText('解析预览的模型 ID')).toBeTruthy();
    expect(screen.getByDisplayValue('gpt-5.4')).toBeTruthy();
    expect(screen.getByTestId('upstream-prefix-preview-protocol').textContent).toBe('Responses');
    expect(screen.getByText('/v1/responses')).toBeTruthy();
  });

  it('点击添加规则追加一条默认规则', () => {
    const onUpdateGlobalRules = vi.fn();
    render(
      <UpstreamPrefixRulesEditor
        providers={[makeProvider()]}
        globalRules={recommendedRules}
        onUpdateGlobalRules={onUpdateGlobalRules}
        onUpdateProviderRules={vi.fn()}
      />,
    );

    const addButtons = screen.getAllByRole('button', { name: '+ 添加规则' });
    fireEvent.click(addButtons[0]!);
    expect(onUpdateGlobalRules).toHaveBeenCalledWith([
      ...recommendedRules,
      { prefix: '', protocol: 'chat_completions', enabled: true },
    ]);
  });

  it('修改前缀输入框失焦后提交', () => {
    const onUpdateGlobalRules = vi.fn();
    render(
      <UpstreamPrefixRulesEditor
        providers={[makeProvider()]}
        globalRules={recommendedRules}
        onUpdateGlobalRules={onUpdateGlobalRules}
        onUpdateProviderRules={vi.fn()}
      />,
    );

    const prefixInput = screen.getByLabelText('全局规则 1 前缀');
    fireEvent.change(prefixInput, { target: { value: '  claude-code  ' } });
    fireEvent.blur(prefixInput);
    expect(onUpdateGlobalRules).toHaveBeenCalledWith([
      { prefix: 'claude-code', protocol: 'anthropic_messages', enabled: true },
      recommendedRules[1],
    ]);
  });

  it('切换协议与启用状态立即提交', () => {
    const onUpdateGlobalRules = vi.fn();
    render(
      <UpstreamPrefixRulesEditor
        providers={[makeProvider()]}
        globalRules={recommendedRules}
        onUpdateGlobalRules={onUpdateGlobalRules}
        onUpdateProviderRules={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('全局规则 2 协议'), {
      target: { value: 'anthropic_messages' },
    });
    expect(onUpdateGlobalRules).toHaveBeenLastCalledWith([
      recommendedRules[0],
      { prefix: 'gpt-', protocol: 'anthropic_messages', enabled: true },
    ]);

    fireEvent.click(screen.getByLabelText('全局规则 1 启用'));
    expect(onUpdateGlobalRules).toHaveBeenLastCalledWith([
      { prefix: 'claude', protocol: 'anthropic_messages', enabled: false },
      recommendedRules[1],
    ]);
  });

  it('载入预设规则集', () => {
    const onUpdateGlobalRules = vi.fn();
    render(
      <UpstreamPrefixRulesEditor
        providers={[makeProvider()]}
        globalRules={recommendedRules}
        onUpdateGlobalRules={onUpdateGlobalRules}
        onUpdateProviderRules={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('载入全局规则预设'), {
      target: { value: 'empty' },
    });
    expect(onUpdateGlobalRules).toHaveBeenCalledWith([]);

    const recommended = UPSTREAM_PREFIX_RULE_PRESETS.find((preset) => preset.id === 'recommended');
    fireEvent.change(screen.getByLabelText('载入全局规则预设'), {
      target: { value: 'recommended' },
    });
    expect(onUpdateGlobalRules).toHaveBeenLastCalledWith(
      recommended?.rules.map((rule) => ({ ...rule })),
    );
  });

  it('复制全局规则到当前 Provider 覆盖层', () => {
    const onUpdateProviderRules = vi.fn();
    render(
      <UpstreamPrefixRulesEditor
        providers={[makeProvider()]}
        globalRules={recommendedRules}
        onUpdateGlobalRules={vi.fn()}
        onUpdateProviderRules={onUpdateProviderRules}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '复制全局规则' }));
    expect(onUpdateProviderRules).toHaveBeenCalledWith('openai', recommendedRules);
  });

  it('显式上游协议时预览提示前缀规则不会生效', () => {
    render(
      <UpstreamPrefixRulesEditor
        providers={[makeProvider({ upstreamProtocol: 'chat_completions' })]}
        globalRules={recommendedRules}
        onUpdateGlobalRules={vi.fn()}
        onUpdateProviderRules={vi.fn()}
      />,
    );

    expect(screen.getByTestId('upstream-prefix-preview-protocol').textContent).toBe(
      'Chat Completions',
    );
    expect(screen.getByText('/v1/chat/completions')).toBeTruthy();
    expect(screen.getByText(/显式「上游协议」最优先/)).toBeTruthy();
    expect(screen.getByText(/前缀规则不会生效/)).toBeTruthy();
  });

  it('未命中规则时显示回退提示', () => {
    render(
      <UpstreamPrefixRulesEditor
        providers={[makeProvider()]}
        globalRules={recommendedRules}
        onUpdateGlobalRules={vi.fn()}
        onUpdateProviderRules={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('解析预览的模型 ID'), {
      target: { value: 'deepseek-chat' },
    });
    expect(screen.getByText(/未命中前缀规则/)).toBeTruthy();
    expect(screen.getByText(/实际协议由内置插件/)).toBeTruthy();
  });
});
