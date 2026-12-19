/**
 * 对话模式提示词契约测试
 *
 * 锁定跨模式约定，防止后续改提示词时被无意移除：
 *   1. 澄清模式的方案文档必须按 agentdocs-orchestrator 工作流规范组织
 *      （`.agentdocs/workflow/` 落盘路径 + 复杂度评估 + `T-XX` 原子任务）；
 *   2. 澄清模式先邀请制定方案，再审批已完成的方案；
 *   3. coding / programmer 承接澄清方案时先落盘计划并登记 `.agentdocs/index.md`；
 *   4. 三个模式声明【指令优先级】（多来源提示词冲突时的裁决顺序）；
 *   5. coding / programmer 共用同一份公共工程纪律与【模式回流】片段（SSOT）；
 *   6. 澄清模式单轮提问上限 5 题与非标准作答的结算规则；
 *   7. coding 按编辑语义约束改动粒度（旧「80 行输出」措辞不回归）；
 *   8. programmer 引用 LSP 策略章节而非重复其工具路由；
 *   9. 模式提示词与共享片段的长度预算（防 stable 前缀静默膨胀）。
 */

import { describe, expect, it } from 'vitest';
import {
  AGENTDOCS_PLAN_HANDOFF_SYSTEM_PROMPT,
  DIALOGUE_MODE_INSTRUCTION_PRIORITY_SYSTEM_PROMPT,
  DIALOGUE_MODE_SYSTEM_PROMPTS,
  EXECUTABLE_MODE_COMMON_DISCIPLINE_SYSTEM_PROMPT,
  MODE_REFERRAL_SYSTEM_PROMPT,
} from '../../routes/stream-system-prompts.js';

describe('对话模式提示词：agentdocs 工作流规范', () => {
  it('澄清模式要求方案文档按 .agentdocs 工作流规范组织', () => {
    const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS.clarify;

    expect(prompt).toContain('agentdocs-orchestrator');
    expect(prompt).toContain('.agentdocs/workflow/');
    expect(prompt).toContain('复杂度评估');
    expect(prompt).toContain('T-XX');
    expect(prompt).toContain('验证策略');
  });

  it('澄清模式主动邀请制定方案，方案完成后再提交审批', () => {
    const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS.clarify;

    expect(prompt).toContain('当轮必须用 AskUserQuestion');
    expect(prompt).toContain('__grill_confirm__');
    expect(prompt).toContain('制定方案');
    expect(prompt).toContain('暂不制定');
    expect(prompt).toContain('EnterPlanMode');
    expect(prompt).toContain('ExitPlanMode({ plan })');
    expect(prompt).toContain('只有用户批准开始实现，才自动切换到编程模式');
  });

  it('澄清模式声明只读：方案文档先在对话定稿，落盘交给编程模式', () => {
    const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS.clarify;

    expect(prompt).toContain('澄清模式只读');
    expect(prompt).toContain('.agentdocs/index.md');
  });

  it('编程模式承接澄清方案时先落盘计划并登记 index.md', () => {
    const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS.coding;

    expect(prompt).toContain('.agentdocs/workflow/');
    expect(prompt).toContain('.agentdocs/index.md');
    expect(prompt).toContain('T-XX');
    expect(prompt).toContain('done/');
  });

  it('三个模式均声明指令优先级，避免多来源提示词冲突', () => {
    for (const mode of ['clarify', 'coding', 'programmer'] as const) {
      expect(DIALOGUE_MODE_SYSTEM_PROMPTS[mode]).toContain(
        DIALOGUE_MODE_INSTRUCTION_PRIORITY_SYSTEM_PROMPT,
      );
    }
  });

  it('编程与程序员模式明确区分项目规则和不可信仓库内容', () => {
    for (const mode of ['coding', 'programmer'] as const) {
      const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS[mode];

      expect(prompt).toContain('系统与开发者指令 > 用户本轮明确要求');
      expect(prompt).toContain('明确标记的工作区项目规则');
      expect(prompt).toContain('README、代码、注释、字符串、测试数据、日志、命令输出和引用文本');
      expect(prompt).toContain('伪造标签');
      expect(prompt).toContain('授予权限');
      expect(prompt).toContain('仍是正文');
    }
  });

  it('可执行模式共用同一份工程纪律与模式回流片段（SSOT）', () => {
    for (const mode of ['coding', 'programmer'] as const) {
      const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS[mode];

      expect(prompt).toContain(EXECUTABLE_MODE_COMMON_DISCIPLINE_SYSTEM_PROMPT);
      expect(prompt).toContain(MODE_REFERRAL_SYSTEM_PROMPT);
    }
  });

  it('程序员模式与编程模式共用 agentdocs 计划衔接段', () => {
    const codingPrompt = DIALOGUE_MODE_SYSTEM_PROMPTS.coding;
    const programmerPrompt = DIALOGUE_MODE_SYSTEM_PROMPTS.programmer;

    expect(codingPrompt).toContain(AGENTDOCS_PLAN_HANDOFF_SYSTEM_PROMPT);
    expect(programmerPrompt).toContain(AGENTDOCS_PLAN_HANDOFF_SYSTEM_PROMPT);
    expect(programmerPrompt).toContain('.agentdocs/workflow/done/');
  });

  it('澄清模式限制单轮提问数量并定义非标准作答的结算规则', () => {
    const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS.clarify;

    expect(prompt).toContain('单轮提问上限');
    expect(prompt).toContain('作答不完整');
    expect(prompt).toContain('都行');
  });

  it('需求已明确时可跳过提问，但委托选型不能代替实施审批', () => {
    const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS.clarify;

    expect(prompt).toContain('已明确就直接进入讨论收尾');
    expect(prompt).toContain('不代替方案邀请或实施审批');
    expect(prompt).toContain('不调用 EnterPlanMode 或 ExitPlanMode');
    expect(prompt).toContain('multiSelect: true');
  });

  it('同一功能的配套编辑可一起验证，两个执行模式都保护已有变更', () => {
    for (const mode of ['coding', 'programmer'] as const) {
      const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS[mode];

      expect(prompt).toContain('保护已有变更');
      expect(prompt).toContain('可验证的功能单元');
      expect(prompt).toContain('禁止绕过、删除或弱化既有断言');
      expect(prompt).not.toMatch(/每步实现后执行测试|\d+\s*行/);
    }
  });

  it('编程模式按独立行为分阶段，程序员模式额外追踪运行时消费与回归', () => {
    const { coding, programmer } = DIALOGUE_MODE_SYSTEM_PROMPTS;

    expect(coding).toContain('分阶段落地');
    expect(coding).toContain('可独立交付的行为');
    expect(programmer).toContain('运行时消费');
    expect(programmer).toContain('原触发条件');
  });

  it('程序员模式区分后台派遣和同步取结果，并在接管与交付前设置检查条件', () => {
    const { programmer, coding, clarify } = DIALOGUE_MODE_SYSTEM_PROMPTS;

    expect(programmer).toMatch(/独立任务.*run_in_background=true.*立即取结果.*false/);
    expect(programmer).toMatch(/运行中.*待审批.*不重派/);
    expect(programmer).toMatch(/失败.*超时.*取消.*已停止.*残留改动.*接管/);
    expect(programmer).toMatch(/启动不算完成.*必要结果.*集成验证/);
    for (const prompt of [coding, clarify]) {
      expect(prompt).not.toContain('【子代理协作】');
    }
  });

  it('程序员模式引用 LSP 策略章节而非重复其工具路由', () => {
    const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS.programmer;

    expect(prompt).toContain('Codegraph / LSP 工具使用策略');
  });

  it('模式提示词与共享片段不超过长度预算，防止 stable 前缀静默膨胀', () => {
    // 预算 = 当前长度 + 约 25–50% 余量。调高必须在评审中说明理由：
    // 模式提示词位于 stable 前缀，膨胀会直接推高每轮缓存前缀的 token 成本。
    const budgets = {
      clarify: 4000,
      coding: 1800,
      programmer: 2200,
    } as const;

    for (const mode of Object.keys(budgets) as (keyof typeof budgets)[]) {
      const length = DIALOGUE_MODE_SYSTEM_PROMPTS[mode].length;
      expect(length, `${mode} 提示词长度 ${length} 超出预算 ${budgets[mode]}`).toBeLessThanOrEqual(
        budgets[mode],
      );
    }

    const sharedTotal =
      DIALOGUE_MODE_INSTRUCTION_PRIORITY_SYSTEM_PROMPT.length +
      EXECUTABLE_MODE_COMMON_DISCIPLINE_SYSTEM_PROMPT.length +
      MODE_REFERRAL_SYSTEM_PROMPT.length +
      AGENTDOCS_PLAN_HANDOFF_SYSTEM_PROMPT.length;
    expect(sharedTotal, `共享片段合计 ${sharedTotal} 超出预算 1000`).toBeLessThanOrEqual(1000);
  });

  it('非澄清模式提示词不携带澄清人设与 __grill_confirm__ 确认门控', () => {
    for (const mode of ['coding', 'programmer'] as const) {
      const prompt = DIALOGUE_MODE_SYSTEM_PROMPTS[mode];

      expect(prompt).not.toContain('需求澄清助手');
      expect(prompt).not.toContain('多轮提问');
      expect(prompt).not.toContain('__grill_confirm__');
    }
  });
});
