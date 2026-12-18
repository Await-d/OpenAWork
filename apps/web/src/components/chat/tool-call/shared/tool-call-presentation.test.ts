import { describe, expect, it } from 'vitest';

import { toolDisplayName } from './tool-call-presentation.js';

describe('toolDisplayName', () => {
  it('提问工具的两条通道都给中文名（英文驼峰不摊给用户）', () => {
    expect(toolDisplayName('AskUserQuestion')).toBe('提问');
    expect(toolDisplayName('question')).toBe('提问');
    expect(toolDisplayName('  ASKUSERQUESTION  ')).toBe('提问');
  });

  it('短工具名保持原样（用户已认得，翻译反而对不上文档）', () => {
    expect(toolDisplayName('read')).toBe('read');
    expect(toolDisplayName('bash')).toBe('bash');
    expect(toolDisplayName('codegraph_search')).toBe('codegraph_search');
  });

  it('空名 / 占位名落到「工具调用」', () => {
    expect(toolDisplayName('')).toBe('工具调用');
    expect(toolDisplayName('   ')).toBe('工具调用');
    expect(toolDisplayName('tool')).toBe('工具调用');
  });

  it('权限类别 id 也走映射（审批请求落库的是类别，不是工具名）', () => {
    // `createPendingPermissionRequest(sessionId, category, …)` 写的是类别 id，
    // 而类别 id 与工具名不总一致：不映射就会在审批弹窗标题上摊 `code_exec`。
    expect(toolDisplayName('run_code')).toBe('运行代码');
    expect(toolDisplayName('code_exec')).toBe('运行代码');
    expect(toolDisplayName('task_run')).toBe('子代理');
    expect(toolDisplayName('custom')).toBe('自定义工具');
    expect(toolDisplayName('unclassified')).toBe('未分类工具');
    // 类别名与工具名一致的（bash / edit / write / mcp_call …）仍原样返回。
    expect(toolDisplayName('edit')).toBe('edit');
  });
});
