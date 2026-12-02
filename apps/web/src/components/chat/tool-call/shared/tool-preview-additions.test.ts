import { describe, expect, it } from 'vitest';

import { resolveToolInvokeBridge } from './tool-invoke-alias.js';
import { buildPermissionDetailView } from './permission-detail-view.js';

/**
 * 两个「补齐可视化」的视图模型。
 *
 * 它们共同的失败形态是**静默降级**：解析器返回 null 后调用方走通用字段表，
 * 界面不报错、只是变成一坨 JSON。所以每条用例都要同时断言「命中」与「不命中」
 * 两个方向——只测命中会让「永远返回 null」的实现也通过。
 *
 * （`workspace_review_diff` 不在这里：它的输出形状已被 `shared-ui` 的
 * `resolveDiffView` 识别，走 block 卡的文件头 + `UnifiedCodeDiff` 既有分支，
 * 不需要专属视图模型。）
 */

describe('resolveToolInvokeBridge', () => {
  it('解出内层工具名、内层参数与输出', () => {
    const bridge = resolveToolInvokeBridge(
      'tool_invoke',
      { rows: [1, 2] },
      { tool: 'codegraph_search', arguments: { query: 'router' } },
    );

    expect(bridge).toEqual({
      toolName: 'codegraph_search',
      input: { query: 'router' },
      output: { rows: [1, 2] },
    });
  });

  it('`arguments` 是 JSON 字符串时也还原成对象（否则下游分支拿不到字段）', () => {
    const bridge = resolveToolInvokeBridge('tool_invoke', 'ok', {
      tool: 'lsp_symbols',
      arguments: '{"filePath":"src/a.ts"}',
    });

    expect(bridge?.input).toEqual({ filePath: 'src/a.ts' });
  });

  it('拒绝嵌套调用（网关侧同样拒绝，这里不认才有意义）', () => {
    expect(resolveToolInvokeBridge('tool_invoke', null, { tool: 'tool_invoke' })).toBeNull();
    expect(resolveToolInvokeBridge('tool_invoke', null, { tool: 'tool_search' })).toBeNull();
  });

  it('不是 tool_invoke、或缺少 tool 字段时返回 null（保持原有渲染路径）', () => {
    expect(resolveToolInvokeBridge('codegraph_search', null, {})).toBeNull();
    expect(resolveToolInvokeBridge('tool_invoke', null, {})).toBeNull();
    expect(resolveToolInvokeBridge('tool_invoke', null, undefined)).toBeNull();
  });
});

describe('buildPermissionDetailView', () => {
  const REQUEST = {
    requestId: 'req-1',
    toolName: 'bash',
    scope: 'bash:rm -rf *',
    reason: '需要清理构建产物',
    riskLevel: 'high',
    status: 'approved',
    decision: 'allow',
    createdAt: '2026-01-02 03:04:05',
    updatedAt: '2026-01-02 03:05:00',
    execution: {
      available: true,
      toolCallId: 'call-1',
      rawInput: { command: 'rm -rf dist' },
    },
  };

  it('拆出工具名 / 风险 / 状态 / 原因 / 字段 / 原始参数', () => {
    const view = buildPermissionDetailView({ request: REQUEST });

    if (view?.kind !== 'detail') throw new Error('期望 detail 视图');
    expect(view.toolName).toBe('bash');
    expect(view.riskLabel).toBe('高风险');
    expect(view.riskTone).toBe('danger');
    expect(view.statusLabel).toBe('已批准');
    expect(view.statusTone).toBe('approved');
    expect(view.reason).toBe('需要清理构建产物');
    expect(view.rawInput).toEqual({ command: 'rm -rf dist' });
    expect(view.fields.map((field) => field.label)).toEqual(
      expect.arrayContaining(['授权范围', '裁决', '请求 ID', '创建时间', '工具调用 ID']),
    );
  });

  it('`{ request: null }` 是明确结论，与解析失败分开', () => {
    expect(buildPermissionDetailView({ request: null })).toEqual({ kind: 'not-found' });
  });

  it('参数不可用时把原因带出来（不静默成「没有参数」）', () => {
    const view = buildPermissionDetailView({
      request: {
        ...REQUEST,
        execution: { available: false, reason: '未保存工具原始参数' },
      },
    });

    if (view?.kind !== 'detail') throw new Error('期望 detail 视图');
    expect(view.rawInput).toBeUndefined();
    expect(view.unavailableReason).toBe('未保存工具原始参数');
  });

  it('未收录的状态 / 风险等级原样展示（不猜中文）', () => {
    const view = buildPermissionDetailView({
      request: { ...REQUEST, status: 'weird', riskLevel: 'catastrophic' },
    });

    if (view?.kind !== 'detail') throw new Error('期望 detail 视图');
    expect(view.statusLabel).toBe('weird');
    expect(view.statusTone).toBe('neutral');
    // 未收录的风险等级不造中文，整个 chip 不渲染。
    expect(view.riskLabel).toBeUndefined();
  });

  it('形状不符时返回 null', () => {
    expect(buildPermissionDetailView({})).toBeNull();
    expect(buildPermissionDetailView({ request: { status: 'approved' } })).toBeNull();
    expect(buildPermissionDetailView('nope')).toBeNull();
  });
});
