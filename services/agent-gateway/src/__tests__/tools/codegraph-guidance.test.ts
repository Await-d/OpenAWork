import { describe, expect, it } from 'vitest';
import {
  CLARIFY_CODEGRAPH_TOOL_GUIDANCE_SYSTEM_PROMPT,
  CLARIFY_LSP_TOOL_GUIDANCE_SYSTEM_PROMPT,
  buildCodeIntelToolGuidance,
  buildRequestScopedSystemPrompts,
} from '../../routes/stream-system-prompts.js';
import { buildLayerCapabilitySummary } from '../../team/team-layer-capability-summary.js';

describe('codegraph guidance', () => {
  const codegraphTools = new Set([
    'codegraph_status',
    'codegraph_search',
    'codegraph_node',
    'codegraph_callers',
    'codegraph_impact',
    'codegraph_index',
  ]);
  const lspTools = new Set([
    'lsp_goto_definition',
    'lsp_goto_implementation',
    'lsp_find_references',
    'lsp_symbols',
    'lsp_hover',
    'lsp_call_hierarchy',
    'lsp_prepare_rename',
    'lsp_rename',
    'lsp_diagnostics',
    'lsp_touch',
  ]);

  it('treats codegraph as discovery cache while preserving LSP/grep/read fallbacks', () => {
    const prompts = buildRequestScopedSystemPrompts('请分析这个重构影响面', '', {
      dialogueMode: 'programmer',
      enabledToolNames: new Set([...codegraphTools, ...lspTools]),
    });
    const joined = prompts.join('\n');

    expect(joined).toContain('codegraph_status');
    expect(joined).toContain('发现缓存');
    expect(joined).toContain('LSP 工具使用策略');
    expect(joined).toContain('grep');
    expect(joined).toContain('read');
    expect(joined).toContain('codegraph_index 只写 gateway data dir');
  });

  it('keeps clarify guidance read-only and fallback-aware', () => {
    expect(CLARIFY_CODEGRAPH_TOOL_GUIDANCE_SYSTEM_PROMPT).toContain('codegraph_search');
    expect(CLARIFY_CODEGRAPH_TOOL_GUIDANCE_SYSTEM_PROMPT).toContain('回退到 grep、read');
    expect(CLARIFY_LSP_TOOL_GUIDANCE_SYSTEM_PROMPT).toContain('澄清模式下禁止');
  });

  it('injects codegraph and LSP guidance independently based on available tools', () => {
    expect(buildCodeIntelToolGuidance(codegraphTools, { clarify: false })).toContain(
      'codegraph_impact',
    );
    expect(buildCodeIntelToolGuidance(codegraphTools, { clarify: false })).not.toContain(
      'LSP 工具使用策略',
    );
    expect(buildCodeIntelToolGuidance(lspTools, { clarify: false })).toContain('LSP 工具使用策略');
    expect(buildCodeIntelToolGuidance(lspTools, { clarify: false })).not.toContain(
      'codegraph_impact',
    );
    expect(buildCodeIntelToolGuidance(new Set(), { clarify: false })).toBeNull();
    expect(buildCodeIntelToolGuidance(codegraphTools, { clarify: true })).toContain(
      'Codegraph 只读工具使用策略',
    );
    expect(buildCodeIntelToolGuidance(codegraphTools, { clarify: true })).not.toContain('LSP');
  });

  it('does not inject guidance when no code-intelligence tool names are available', () => {
    expect(
      buildRequestScopedSystemPrompts('请分析这个重构影响面', '', {
        dialogueMode: 'programmer',
        enabledToolNames: new Set(['read', 'grep']),
      }).join('\n'),
    ).not.toContain('codegraph');
  });

  it('surfaces codegraph in team read capability labels', () => {
    const executor = buildLayerCapabilitySummary('executor');
    const read = executor?.toolsetCategories.find((toolset) => toolset.id === 'read');
    expect(read?.description).toContain('codegraph');
  });
});
