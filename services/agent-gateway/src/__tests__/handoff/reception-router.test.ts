import { describe, expect, it, vi } from 'vitest';
import {
  depthForReadOnlyDecision,
  resolveOrchestrationDepth,
} from '../../handoff/runner/orchestration-depth.js';
import {
  ROUTER_CLASSIFICATION_SYSTEM_PROMPT,
  RECEPTION_DECISION_TOOL_NAME,
  routeByLlm,
  type ReceptionDecision,
  type RouteLlmContext,
} from '../../handoff/runner/reception-router.js';

function decision(overrides: Partial<ReceptionDecision> = {}): ReceptionDecision {
  return {
    decision: 'orchestrate',
    reason: 'AI 分类理由',
    depth: 'L2',
    supersedeActiveWork: false,
    upgradeToFullWorkflow: false,
    continueExistingTask: false,
    changeExistingPlan: false,
    directExecutionOperation: false,
    ...overrides,
  };
}

describe('reception-router', () => {
  it('只读 / 前台直答 / 讨论决策恒为 L0，other 决策不由只读推导', () => {
    expect(depthForReadOnlyDecision('light')).toBe('L0');
    expect(depthForReadOnlyDecision('direct')).toBe('L0');
    expect(depthForReadOnlyDecision('discuss')).toBe('L0');
    expect(depthForReadOnlyDecision('orchestrate')).toBeNull();
  });

  describe('AI 结构化意图路由', () => {
    it('能力咨询由 AI 判定为 LIGHT，网关不做关键词拦截', async () => {
      let captured: Parameters<Parameters<typeof routeByLlm>[1]>[0] | undefined;
      const result = await routeByLlm('是否可以操作浏览器', async (input) => {
        captured = input;
        return decision({
          decision: 'light',
          reason: '用户询问能力边界，直接回答即可',
          depth: null,
        });
      });
      expect(result).toMatchObject({
        decision: 'light',
        decisionSource: 'llm',
        reason: '用户询问能力边界，直接回答即可',
        orchestrationDepth: 'L0',
      });
      expect(captured?.toolName).toBe(RECEPTION_DECISION_TOOL_NAME);
      expect(captured?.system).toBe(ROUTER_CLASSIFICATION_SYSTEM_PROMPT);
      expect(captured?.prompt).toContain('用户输入：是否可以操作浏览器');
      expect(captured?.system).toContain('能力/功能咨询');
      expect(captured?.signal).toBeInstanceOf(AbortSignal);
      expect(captured?.signal.aborted).toBe(false);
    });

    it('复杂实施请求由 AI 判定为 ORCHESTRATE 并携带深度与策略字段', async () => {
      const result = await routeByLlm('帮我把登录页改成手机号验证码登录', async () =>
        decision({
          decision: 'orchestrate',
          reason: '明确修改需求',
          depth: 'L2',
          continueExistingTask: true,
          directExecutionOperation: false,
        }),
      );
      expect(result).toMatchObject({
        decision: 'orchestrate',
        decisionSource: 'llm',
        orchestrationDepth: 'L2',
      });
      expect(result.strategy).toMatchObject({
        continueExistingTask: true,
        directExecutionOperation: false,
      });
    });

    it('AI 判定 GRILL / CANCEL / RESUME / DISCUSS / DIRECT / CLARIFY 均按结构化字段解析', async () => {
      const cases: Array<[ReceptionDecision['decision'], Partial<ReceptionDecision>]> = [
        ['grill', { reason: '高风险架构与数据迁移', depth: null }],
        ['cancel', { reason: '用户要求停止当前任务', depth: null }],
        ['resume', { reason: '继续上次任务', depth: null, continueExistingTask: true }],
        ['discuss', { reason: '讨论方案', depth: null }],
        ['direct', { reason: '问候语', depth: null }],
        ['clarify', { reason: '目标不明确', depth: null }],
      ];
      for (const [route, extras] of cases) {
        const result = await routeByLlm('测试输入', async () =>
          decision({ decision: route, ...extras }),
        );
        expect(result.decision).toBe(route);
        expect(result.decisionSource).toBe('llm');
      }
    });

    it('AI 返回的策略字段完整透传（是否替换/升级/沿用/改方案/直接执行）', async () => {
      const result = await routeByLlm('不想使用nextjs ，我想使用rust', async () =>
        decision({
          supersedeActiveWork: true,
          changeExistingPlan: true,
          continueExistingTask: false,
          directExecutionOperation: false,
        }),
      );
      expect(result.strategy).toEqual({
        supersedeActiveWork: true,
        upgradeToFullWorkflow: false,
        continueExistingTask: false,
        changeExistingPlan: true,
        directExecutionOperation: false,
      });
    });

    it('AI 输出不符合协议时安全交回接待层 light，不用关键词猜成 orchestrate', async () => {
      const result = await routeByLlm('请修复这个登录 bug', async () => ({
        decision: 'orchestrate',
      }));
      expect(result).toMatchObject({ decision: 'light', decisionSource: 'llm' });
      expect(result.llmError).toContain('LLM 输出格式不匹配');
      expect(result.strategy).toEqual({
        supersedeActiveWork: false,
        upgradeToFullWorkflow: false,
        continueExistingTask: false,
        changeExistingPlan: false,
        directExecutionOperation: false,
      });
    });

    it('结构化工具返回不符合协议时按解析失败交回 light，不当作网络故障升级', async () => {
      const schemaError = Object.assign(new Error('workflow object schema mismatch: decision'), {
        code: 'workflow-object-output',
        rawObject: { decision: 'ORCHESTRATE' },
      });
      const result = await routeByLlm('请修复这个登录 bug', async () => {
        throw schemaError;
      });
      expect(result).toMatchObject({ decision: 'light', decisionSource: 'llm' });
      expect(result.llmError).toContain('workflow object schema mismatch');
      expect(result.llmRawOutput).toContain('ORCHESTRATE');
    });

    it('AI 调用故障时安全澄清并保留 llmError，不按关键词自动续接或编排', async () => {
      const result = await routeByLlm('继续', async () => {
        throw new Error('upstream unavailable');
      });
      expect(result).toMatchObject({
        decision: 'clarify',
        decisionSource: 'llm',
        llmError: 'upstream unavailable',
        clarifyKind: 'ambiguous',
      });
    });

    it('prompt 包含历史任务上下文与对话历史', async () => {
      let capturedPrompt = '';
      const context: RouteLlmContext = {
        previousTaskSummary: '1. 实现 OAuth 登录（运行中 / executor）',
        incompleteTaskCount: 1,
        conversationHistory: '用户：我们刚聊到登录页\n助手：好的，继续用图形验证码。',
      };
      await routeByLlm(
        '继续',
        async (input) => {
          capturedPrompt = input.prompt;
          return decision({ decision: 'resume', depth: null, continueExistingTask: true });
        },
        context,
      );
      expect(capturedPrompt).toContain('历史任务上下文');
      expect(capturedPrompt).toContain('实现 OAuth 登录');
      expect(capturedPrompt).toContain('1 个未完成任务');
      expect(capturedPrompt).toContain('我们刚聊到登录页');
    });

    it('不传 context 时 prompt 标注无历史任务上下文', async () => {
      let capturedPrompt = '';
      await routeByLlm('继续', async (input) => {
        capturedPrompt = input.prompt;
        return decision({ decision: 'orchestrate' });
      });
      expect(capturedPrompt).toContain('无历史任务上下文');
    });

    it('超过超时时间会中止并安全澄清', async () => {
      vi.useFakeTimers();
      try {
        const pending = routeByLlm('测试超时', () => new Promise(() => {}));
        await vi.advanceTimersByTimeAsync(20_000);
        const result = await pending;
        expect(result.decision).toBe('clarify');
        expect(result.llmError).toContain('router LLM timeout');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('resolveOrchestrationDepth（AI 深度判据）', () => {
    it('由 AI 结构化返回深度与理由', async () => {
      const resolved = await resolveOrchestrationDepth({
        intent: '实现这个按钮的文案调整',
        callDecision: async ({ prompt, toolName }) => {
          expect(prompt).toContain('实现这个按钮的文案调整');
          expect(toolName).toBe('submit_orchestration_depth');
          return { depth: 'L1', reason: '单文件文案改动' };
        },
      });
      expect(resolved).toEqual({ depth: 'L1', source: 'llm', reason: '单文件文案改动' });
    });

    it('无模型或输出非法时保守降级为 L2 并标注 degraded', async () => {
      await expect(
        resolveOrchestrationDepth({ intent: '帮我搞一下那个东西' }),
      ).resolves.toMatchObject({ depth: 'L2', source: 'degraded' });

      await expect(
        resolveOrchestrationDepth({
          intent: '帮我搞一下那个东西',
          callDecision: async () => ({ depth: 'unknown' }),
        }),
      ).resolves.toMatchObject({ depth: 'L2', source: 'degraded' });
    });
  });
});
