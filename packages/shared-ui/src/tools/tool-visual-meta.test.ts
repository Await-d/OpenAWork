import { describe, expect, it } from 'vitest';
import {
  resolveToolIconKey,
  resolveToolKind,
  resolveToolStatusMeta,
  resolveToolVisualStatus,
} from './tool-visual-meta.js';

describe('tool visual meta', () => {
  it('prefers explicit capability kind over tool name heuristics', () => {
    expect(resolveToolKind('custom_runner', 'skill')).toBe('skill');
    expect(resolveToolIconKey('custom_runner', 'skill')).toBe('kind-skill');
    expect(resolveToolKind('external_lookup', 'mcp')).toBe('mcp');
    expect(resolveToolIconKey('external_lookup', 'mcp')).toBe('kind-mcp');
  });

  it('normalizes extended status values into the shared tool visual states', () => {
    expect(resolveToolVisualStatus({ status: 'done' })).toBe('completed');
    expect(resolveToolVisualStatus({ status: 'in_progress' })).toBe('running');
    expect(resolveToolVisualStatus({ status: 'pending' })).toBe('pending');
    expect(resolveToolVisualStatus({ status: 'cancelled' })).toBe('cancelled');
  });

  it('preserves paused question cards special labels in shared status metadata', () => {
    expect(resolveToolStatusMeta('paused', 'AskUserQuestion').label).toBe('等待回答');
    expect(resolveToolStatusMeta('paused', 'ExitPlanMode').label).toBe('等待确认');
    expect(resolveToolStatusMeta('paused', 'bash').label).toBe('等待权限');
  });

  it('maps pending-interaction notices to paused instead of failed', () => {
    const questionNotice =
      'Question request b4c2ae33-7d28-4fe7-bfd5-11fe3af547bf has been created. Ask the user to answer it, then resume the session.';
    expect(resolveToolVisualStatus({ isError: true, output: questionNotice })).toBe('paused');
    expect(resolveToolStatusMeta('paused', 'AskUserQuestion').label).toBe('等待回答');

    const approvalNotice =
      'Tool "bash" requires approval before it can run. Permission request r-1 has been created. Wait for the user to approve it; do not call this tool again. The system will resume automatically after approval.';
    expect(resolveToolVisualStatus({ isError: true, output: approvalNotice })).toBe('paused');
    expect(resolveToolStatusMeta('paused', 'bash').label).toBe('等待权限');
  });

  it('keeps real failures red even for the question tool', () => {
    // 入参 schema 校验失败：同样是 is_error，但文案不是流程提示 ⇒ 仍为 failed。
    expect(
      resolveToolVisualStatus({
        isError: true,
        output: 'Tool input validation failed for "question": questions: Required',
      }),
    ).toBe('failed');
    expect(resolveToolVisualStatus({ isError: true })).toBe('failed');
  });
});
