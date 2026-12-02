import { describe, expect, it } from 'vitest';
import { listAdapters } from '../../handoff/workflow/role-adapter.js';
import { BUILTIN_ADAPTERS, resolveRoleAdapter } from '../../handoff/workflow/workflow-resolver.js';
import {
  WORKFLOW_ROLE_LAYERS,
  WORKFLOW_ROLE_PROMPTS,
} from '../../handoff/workflow/role-prompts.js';

describe('five-layer workflow role prompt contract', () => {
  it('gives every layer a distinct, explicitly scoped contract', () => {
    const prompts = WORKFLOW_ROLE_LAYERS.map((role) => WORKFLOW_ROLE_PROMPTS[role]);

    expect(new Set(prompts).size).toBe(WORKFLOW_ROLE_LAYERS.length);
    for (const [index, role] of WORKFLOW_ROLE_LAYERS.entries()) {
      const prompt = WORKFLOW_ROLE_PROMPTS[role];
      expect(prompt).toContain(`<role-contract role="${role}">`);
      expect(prompt).toContain('</role-contract>');
      expect(prompt).not.toContain(`role="${WORKFLOW_ROLE_LAYERS[(index + 1) % 5]}"`);
    }
  });

  it('both role adapter registries consume the same shared prompt for each layer', () => {
    expect(BUILTIN_ADAPTERS.map((adapter) => adapter.roleLayer)).toEqual(WORKFLOW_ROLE_LAYERS);

    const displayAdapters = listAdapters();
    for (const role of WORKFLOW_ROLE_LAYERS) {
      const workflowAdapter = resolveRoleAdapter(role);
      const displayAdapter = displayAdapters.find((adapter) => adapter.key === `${role}-default`);

      expect(workflowAdapter, role).toBeDefined();
      expect(displayAdapter, role).toBeDefined();
      expect(
        workflowAdapter?.resolve({ userId: 'u', workflowId: 'w', stepId: 's' }).promptSuffix,
      ).toBe(WORKFLOW_ROLE_PROMPTS[role]);
      expect(
        displayAdapter?.resolve({
          userId: 'u',
          teamWorkspaceId: null,
          workflowId: null,
          upstreamSummary: '',
        }).promptSuffix,
      ).toBe(WORKFLOW_ROLE_PROMPTS[role]);
    }
  });

  it('keeps permission semantics in runtime policy and retains role-specific safety boundaries', () => {
    expect(WORKFLOW_ROLE_PROMPTS.reception).toContain('不能代表用户授权副作用');
    expect(WORKFLOW_ROLE_PROMPTS.pm1).toContain('计划，不是实现结果');
    expect(WORKFLOW_ROLE_PROMPTS.pm2).toContain(
      '工具权限以运行时 capability/permission policy 为准',
    );
    expect(WORKFLOW_ROLE_PROMPTS.executor).toContain('网关权限阶梯与用户审批');
    expect(WORKFLOW_ROLE_PROMPTS.reviewer).toContain('不得仅凭执行者摘要、自述或测试名称认定通过');
  });
});
