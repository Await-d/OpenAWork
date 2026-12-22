import type { AIProvider, UpstreamPrefixRule } from '@openAwork/agent-core';
import { afterEach, describe, expect, it } from 'vitest';
import '../../provider/plugins/index.js';
import {
  resolveCompactionRoute,
  resolveModelRoute,
  resolveModelRouteFromProvider,
} from '../../provider/model-router.js';
import { parseStoredGlobalUpstreamPrefixRules } from '../../provider/provider-config.js';

const makeProvider = (overrides: Partial<AIProvider> = {}): AIProvider => ({
  id: 'test-provider',
  type: 'custom',
  name: 'Test Provider',
  enabled: true,
  baseUrl: 'https://relay.example.test/v1',
  apiKey: 'test-key',
  defaultModels: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const rule = (
  prefix: string,
  protocol: UpstreamPrefixRule['protocol'],
  enabled = true,
): UpstreamPrefixRule => ({ prefix, protocol, enabled });

afterEach(() => {
  delete process.env['AI_API_BASE_URL'];
  delete process.env['OPENAI_API_KEY'];
  delete process.env['AI_API_KEY'];
});

describe('模型前缀路由（方案 C：显式 > Provider 覆盖 > 全局 > 插件 > 启发式）', () => {
  it('全局规则命中时按前缀选择协议', () => {
    const route = resolveModelRouteFromProvider(
      makeProvider(),
      'qwen3.8-max',
      { temperature: 0 },
      { globalUpstreamPrefixRules: [rule('qwen3.', 'anthropic_messages')] },
    );
    expect(route.upstreamProtocol).toBe('anthropic_messages');
  });

  it('Provider 覆盖规则优先于全局规则（整层优先，不比较前缀长度）', () => {
    const route = resolveModelRouteFromProvider(
      makeProvider({
        upstreamPrefixRules: [rule('gpt-', 'responses')],
      }),
      'gpt-5.6-luna',
      { temperature: 0 },
      {
        globalUpstreamPrefixRules: [rule('gpt-5.6-luna', 'chat_completions')],
      },
    );
    expect(route.upstreamProtocol).toBe('responses');
  });

  it('显式 upstreamProtocol 始终最优先', () => {
    const route = resolveModelRouteFromProvider(
      makeProvider({
        upstreamProtocol: 'chat_completions',
        upstreamPrefixRules: [rule('qwen3.', 'responses')],
      }),
      'qwen3.8-max',
      { temperature: 0 },
      { globalUpstreamPrefixRules: [rule('qwen3.', 'anthropic_messages')] },
    );
    expect(route.upstreamProtocol).toBe('chat_completions');
  });

  it('禁用的 Provider 规则被跳过，回退到全局规则', () => {
    const route = resolveModelRouteFromProvider(
      makeProvider({
        upstreamPrefixRules: [rule('qwen3.', 'responses', false)],
      }),
      'qwen3.8-max',
      { temperature: 0 },
      { globalUpstreamPrefixRules: [rule('qwen3.', 'anthropic_messages')] },
    );
    expect(route.upstreamProtocol).toBe('anthropic_messages');
  });

  it('全局规则优先于 OpenAI 插件的默认 chat_completions', () => {
    const route = resolveModelRouteFromProvider(
      makeProvider({
        id: 'openai',
        type: 'openai',
        baseUrl: 'https://api.openai.com/v1',
      }),
      'gpt-4o',
      { temperature: 0 },
      { globalUpstreamPrefixRules: [rule('gpt-', 'responses')] },
    );
    expect(route.upstreamProtocol).toBe('responses');
  });

  it('未命中前缀规则时保持原有插件 / 启发式行为', () => {
    const openaiRoute = resolveModelRouteFromProvider(
      makeProvider({
        id: 'openai',
        type: 'openai',
        baseUrl: 'https://api.openai.com/v1',
      }),
      'gpt-4o',
      { temperature: 0 },
      { globalUpstreamPrefixRules: [rule('claude', 'anthropic_messages')] },
    );
    expect(openaiRoute.upstreamProtocol).toBe('chat_completions');

    const customRoute = resolveModelRouteFromProvider(
      makeProvider(),
      'deepseek-chat',
      { temperature: 0 },
      { globalUpstreamPrefixRules: [rule('claude', 'anthropic_messages')] },
    );
    expect(customRoute.upstreamProtocol).toBe('chat_completions');
  });

  it('env fallback 路由也应用全局前缀规则', () => {
    const route = resolveModelRoute(
      { model: 'qwen3.8-max', temperature: 0 },
      { globalUpstreamPrefixRules: [rule('qwen3.', 'anthropic_messages')] },
    );
    expect(route.upstreamProtocol).toBe('anthropic_messages');
  });

  it('压缩路由与主对话共用同一套前缀规则', () => {
    const provider = makeProvider({
      upstreamPrefixRules: [rule('qwen3.', 'responses')],
    });
    const route = resolveCompactionRoute(provider, 'qwen3.8-max', {
      globalUpstreamPrefixRules: [rule('qwen3.', 'anthropic_messages')],
    });
    expect(route.upstreamProtocol).toBe('responses');
  });
});

describe('parseStoredGlobalUpstreamPrefixRules', () => {
  it('缺失 / 非数组回落默认推荐规则', () => {
    const rules = parseStoredGlobalUpstreamPrefixRules(undefined);
    expect(rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ prefix: 'gpt-', protocol: 'responses' }),
        expect.objectContaining({ prefix: 'claude', protocol: 'anthropic_messages' }),
      ]),
    );
  });

  it('空数组表示用户显式关闭全局规则', () => {
    expect(parseStoredGlobalUpstreamPrefixRules([])).toEqual([]);
  });

  it('保留用户保存的规则顺序与启用态', () => {
    expect(
      parseStoredGlobalUpstreamPrefixRules([
        { prefix: 'deepseek', protocol: 'responses', enabled: true },
        { prefix: 'glm', protocol: 'chat_completions', enabled: false },
      ]),
    ).toEqual([
      { prefix: 'deepseek', protocol: 'responses', enabled: true },
      { prefix: 'glm', protocol: 'chat_completions', enabled: false },
    ]);
  });
});
