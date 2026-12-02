/**
 * system prompt chain 槽位顺序锁定测试。
 *
 * buildSystemPromptChain / buildTwoPartSystemPrompts 用「固定槽位 + 占位符」保证
 * prompt-cache 前缀稳定（注释明确「fixed position — no conditional concatenation」）。
 * 本测试锁定关键槽位的相对顺序，防止后续重构无意打乱顺序导致：
 *   - prompt-cache 前缀抖动（命中率下降）
 *   - team 7 层指令栈不在末尾 / 不在 stable 段
 */

import { describe, expect, it } from 'vitest';
import {
  buildWebSearchRoutingSystemPrompt,
  buildSystemPromptChain,
  buildTwoPartSystemPrompts,
  isRunCodePromptEnabled,
} from '../../routes/stream-system-prompts.js';

// 给每个可控槽位塞一个唯一标记，便于在输出里定位顺序。
const INPUT = {
  routeSystemPrompt: '<<ROUTE>>',
  workspaceCtx: '<<WORKSPACE>>',
  dynamicAgentPrompt: '<<DYNAMIC_AGENT>>',
  startWorkContext: '<<START_WORK>>',
  commandContext: '<<COMMAND>>',
  lspGuidance: '<<LSP>>',
  dialogueModePrompt: '<<DIALOGUE>>',
  yoloModePrompt: '<<YOLO>>',
  thinkingLanguagePrompt: '<<THINKING>>',
  pinnedSkillsPrompt: '<<PINNED_SKILLS>>',
  teamInstructionStack: '<<TEAM_STACK>>',
  toolCatalogPrompt: '<<TOOL_CATALOG>>',
  capabilityCatalogPrompt: '<<CAPABILITY_CATALOG>>',
};

function orderOf(haystack: string, ...needles: string[]): number[] {
  return needles.map((n) => haystack.indexOf(n));
}

describe('buildSystemPromptChain · 槽位顺序', () => {
  it('route → workspace → dynamicAgent → startWork → command → lsp → dialogue → yolo → thinking → pinnedSkills → teamStack → toolCatalog → capabilityCatalog 固定顺序', () => {
    const chain = buildSystemPromptChain(INPUT);
    const joined = chain.join('\n');
    const idx = orderOf(
      joined,
      '<<ROUTE>>',
      '<<WORKSPACE>>',
      '<<DYNAMIC_AGENT>>',
      '<<START_WORK>>',
      '<<COMMAND>>',
      '<<LSP>>',
      '<<DIALOGUE>>',
      '<<YOLO>>',
      '<<THINKING>>',
      '<<PINNED_SKILLS>>',
      '<<TEAM_STACK>>',
      '<<TOOL_CATALOG>>',
      '<<CAPABILITY_CATALOG>>',
    );
    // 全部出现
    for (const i of idx) expect(i).toBeGreaterThanOrEqual(0);
    // 严格递增（即顺序锁定）
    for (let k = 1; k < idx.length; k++) {
      expect(idx[k]!).toBeGreaterThan(idx[k - 1]!);
    }
  });

  it('能力目录位于链末尾（工具折叠目录之后）', () => {
    const chain = buildSystemPromptChain(INPUT);
    const joined = chain.join('\n');
    const capabilityIdx = joined.indexOf('<<CAPABILITY_CATALOG>>');
    for (const marker of [
      '<<ROUTE>>',
      '<<WORKSPACE>>',
      '<<LSP>>',
      '<<PINNED_SKILLS>>',
      '<<TEAM_STACK>>',
      '<<TOOL_CATALOG>>',
    ]) {
      expect(joined.indexOf(marker)).toBeLessThan(capabilityIdx);
    }
  });
});

describe('buildTwoPartSystemPrompts · stable / dynamic 分段', () => {
  it('team 指令栈、工具目录与能力目录进 stable 段（prompt-cache 友好），能力目录收尾', () => {
    const { stable, dynamic } = buildTwoPartSystemPrompts(INPUT);
    expect(stable).toContain('<<TEAM_STACK>>');
    expect(stable).toContain('<<TOOL_CATALOG>>');
    expect(stable).toContain('<<CAPABILITY_CATALOG>>');
    expect(dynamic).not.toContain('<<TEAM_STACK>>');
    expect(dynamic).not.toContain('<<TOOL_CATALOG>>');
    expect(dynamic).not.toContain('<<CAPABILITY_CATALOG>>');
    // stable 段内：pinnedSkills → teamStack → toolCatalog → capabilityCatalog
    expect(stable.indexOf('<<PINNED_SKILLS>>')).toBeLessThan(stable.indexOf('<<TEAM_STACK>>'));
    expect(stable.indexOf('<<TEAM_STACK>>')).toBeLessThan(stable.indexOf('<<TOOL_CATALOG>>'));
    expect(stable.indexOf('<<TOOL_CATALOG>>')).toBeLessThan(
      stable.indexOf('<<CAPABILITY_CATALOG>>'),
    );
  });

  it('stable 段包含并行调用纪律（对齐参考库 Prefer parallelizing independent tool calls）', () => {
    const { stable } = buildTwoPartSystemPrompts(INPUT);
    expect(stable).toContain('同一条回复里一起发出');
    expect(stable).toContain('batch');
    expect(stable).toContain('tool_search');
  });

  it('PTC 可用时在 stable 段注入选择策略，关闭时不提示 run_code', () => {
    const enabled = buildTwoPartSystemPrompts({ ...INPUT, runCodeEnabled: true });
    const disabled = buildTwoPartSystemPrompts({ ...INPUT, runCodeEnabled: false });

    expect(enabled.stable).toContain('PTC（`run_code`）工具选择规则');
    expect(enabled.stable).toContain('动手前先自问两句');
    expect(enabled.stable).toContain('典型必须用');
    expect(enabled.stable).toContain('结果彼此独立且你必须逐条亲眼看完整内容');
    expect(disabled.stable).not.toContain('PTC（`run_code`）工具选择规则');
  });

  // 回归：PTC 段落原本与工具纪律**并列且冲突**——纪律第一条把 `batch` 批量提交
  // 当作独立调用首选，PTC 段落要求多步优先 `run_code`。模型服从更靠前、更具体的
  // 那条，`batch` 因此长期压过 `run_code`。修法是 PTC 开启时换成纪律变体，而不是
  // 取消纪律（其余条目原样保留，`batch` 仍适用于独立且需逐条查看的调用）。
  it('PTC 开启时工具纪律换成 run_code 优先变体，且不丢失其余纪律', () => {
    const ptc = buildTwoPartSystemPrompts({ ...INPUT, runCodeEnabled: true });
    const legacy = buildTwoPartSystemPrompts({ ...INPUT, runCodeEnabled: false });

    expect(ptc.stable).toContain('多步工具协作**优先用 `run_code` 编排**');
    expect(legacy.stable).toContain('或使用 `batch` 工具批量提交');
    // 变体里不能再出现「用 batch 批量提交」这条首选建议。
    expect(ptc.stable).not.toContain('或使用 `batch` 工具批量提交');
    // 变体不是取消纪律：防重试 / 折叠工具等公共条目必须仍在。
    expect(ptc.stable).toContain('禁止出现任何换行');
    expect(ptc.stable).toContain('tool_search');
    expect(ptc.stable).toContain('只在**当前会话**有效');
  });

  it('PTC 指导仅在工具未被全局或会话设置禁用时启用', () => {
    expect(isRunCodePromptEnabled('{}')).toBe(true);
    expect(isRunCodePromptEnabled('{"runCodeDisabled":true}')).toBe(false);
    expect(isRunCodePromptEnabled('invalid-json')).toBe(false);
  });

  // 回归：澄清模式的工具面白名单（`session/clarify-mode-tool-policy.ts`）不含
  // `run_code`，`filterEnabledGatewayToolsForDialogueMode` 会把该工具整体剔除。
  // 若此时仍注入「默认优先用 `run_code`」，模型拿到的是一条做不到的指令 ——
  // 这是「提示词怎么改都不触发」的根因，注入必须与工具面同口径。
  it('澄清模式下不注入 PTC 指导（该模式工具面不含 run_code）', () => {
    expect(isRunCodePromptEnabled('{"dialogueMode":"clarify"}')).toBe(false);
    expect(isRunCodePromptEnabled('{"dialogueMode":"coding"}')).toBe(true);
    expect(isRunCodePromptEnabled('{"dialogueMode":"programmer"}')).toBe(true);
  });

  // 回归：工具面用的是**本轮实际生效**的模式（`interactionModes.dialogueMode`，
  // 请求优先、元数据兜底）。只读 metadata 会在「元数据已切 coding、客户端仍带
  // clarify」这类过渡请求上分叉——工具被剔除、提示却照常注入，等于没修。
  it('本轮模式优先于元数据（与工具面同源）', () => {
    expect(isRunCodePromptEnabled('{"dialogueMode":"coding"}', 'clarify')).toBe(false);
    expect(isRunCodePromptEnabled('{"dialogueMode":"clarify"}', 'coding')).toBe(true);
    // 调用方未提供时回落到 metadata。
    expect(isRunCodePromptEnabled('{"dialogueMode":"coding"}', undefined)).toBe(true);
    expect(isRunCodePromptEnabled('{"dialogueMode":"clarify"}', undefined)).toBe(false);
  });

  // 回归（2026-10-18 排障）：本批 202 项异常里，重复最多的是模型对已明确拒绝的
  // 调用姿势反复重试（多行 bash ×15、batch 内 mcp_call ×6、tavily 无 Key ×2、
  // 跨会话 toolCallId ×2）。这些约束必须进 stable 段，逐轮生效。
  it('stable 段固化防重试纪律：多行 bash / mcp_call 禁入 batch / provider 无 Key / toolCallId 不跨会话', () => {
    const { stable } = buildTwoPartSystemPrompts(INPUT);

    expect(stable).toContain('禁止出现任何换行');
    expect(stable).toContain('不能**作为 batch 的子调用');
    expect(stable).toContain('只在**当前会话**有效');
    expect(stable).toContain('不要**再指定这个 provider');
  });

  it('dynamicAgent / startWork / command 进 dynamic 段（每轮可变）', () => {
    const { stable, dynamic } = buildTwoPartSystemPrompts(INPUT);
    expect(dynamic).toContain('<<DYNAMIC_AGENT>>');
    expect(dynamic).toContain('<<START_WORK>>');
    expect(dynamic).toContain('<<COMMAND>>');
    expect(stable).not.toContain('<<DYNAMIC_AGENT>>');
  });

  it('stable 段固定顺序：route → workspace → lsp → dialogue → yolo → thinking → pinnedSkills → teamStack → toolCatalog → capabilityCatalog', () => {
    const { stable } = buildTwoPartSystemPrompts(INPUT);
    const idx = orderOf(
      stable,
      '<<ROUTE>>',
      '<<WORKSPACE>>',
      '<<LSP>>',
      '<<DIALOGUE>>',
      '<<YOLO>>',
      '<<THINKING>>',
      '<<PINNED_SKILLS>>',
      '<<TEAM_STACK>>',
      '<<TOOL_CATALOG>>',
      '<<CAPABILITY_CATALOG>>',
    );
    for (const i of idx) expect(i).toBeGreaterThanOrEqual(0);
    for (let k = 1; k < idx.length; k++) {
      expect(idx[k]!).toBeGreaterThan(idx[k - 1]!);
    }
  });
});

describe('buildWebSearchRoutingSystemPrompt · MCP 工具面一致性', () => {
  it('flat MCP 模式不提示模型调用隐藏的 legacy 包装工具', () => {
    const prompt = buildWebSearchRoutingSystemPrompt({ flatMcpToolsEnabled: true });

    expect(prompt).toContain('mcp__open_websearch__fetch_web');
    expect(prompt).toContain('mcp__websearch__web_search_exa');
    expect(prompt).toContain('mcp__grep_app__');
    expect(prompt).not.toContain('mcp_call({');
    expect(prompt).not.toContain('mcp_list_tools');
  });

  it('legacy MCP 模式才提示 mcp_call 包装工具', () => {
    const prompt = buildWebSearchRoutingSystemPrompt({ flatMcpToolsEnabled: false });

    expect(prompt).toContain('mcp_call({ serverId: "open_websearch"');
    expect(prompt).toContain('toolName: "fetch_web"');
    expect(prompt).toContain('mcp_call({ serverId: "websearch"');
    expect(prompt).toContain('mcp_call({ serverId: "grep_app"');
    expect(prompt).not.toContain('mcp__open_websearch__search');
  });

  it('不再把已收口的 open_websearch.search 当搜索入口（否则每次先白失败一次）', () => {
    for (const flatMcpToolsEnabled of [true, false]) {
      const prompt = buildWebSearchRoutingSystemPrompt({ flatMcpToolsEnabled });

      // 命中即会返回 `MCP tool search is disabled for server open_websearch`。
      expect(prompt).not.toContain('__open_websearch__search');
      expect(prompt).not.toContain('toolName: "search"');
      // 网页发现的默认入口必须是原生 websearch。
      expect(prompt).toContain('网页发现默认用原生 `websearch` 工具');
      expect(prompt).toContain('已收口');
    }
  });

  it('明确区分抓取已有网络图片与生成新图片', () => {
    const prompt = buildWebSearchRoutingSystemPrompt({ flatMcpToolsEnabled: true });

    expect(prompt).toContain('抓取、查找、获取、展示互联网上已经存在的图片');
    expect(prompt).toContain('webfetch');
    expect(prompt).toContain('generate_image');
    expect(prompt).toContain('不要把“抓取网络图片 / 展示已有图片”误路由到图片生成工具');
  });

  it('system prompt chain 会透传 flat MCP 开关，确保文案与真实工具面一致', () => {
    const { stable: flatStable } = buildTwoPartSystemPrompts({
      ...INPUT,
      flatMcpToolsEnabled: true,
    });
    const { stable: legacyStable } = buildTwoPartSystemPrompts({
      ...INPUT,
      flatMcpToolsEnabled: false,
    });

    expect(flatStable).toContain('mcp__websearch__web_search_exa');
    expect(flatStable).not.toContain('mcp_call({ serverId: "websearch"');
    expect(legacyStable).toContain('mcp_call({ serverId: "websearch"');
    expect(legacyStable).not.toContain('mcp__websearch__web_search_exa');
  });
});
