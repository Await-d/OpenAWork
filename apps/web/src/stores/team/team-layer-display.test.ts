import { describe, expect, it } from 'vitest';
import {
  resolveDisplayHandoffLayer,
  resolveDisplayRoleLayer,
  resolveDisplayRosterLayer,
} from './team-layer-display.js';

describe('team-layer-display', () => {
  it('executor:qa 会话投影到测试层，其余 executor 保持不变', () => {
    expect(resolveDisplayRoleLayer({ roleLayer: 'executor', personaKey: 'executor:qa' })).toBe(
      'tester',
    );
    expect(resolveDisplayRoleLayer({ roleLayer: 'executor', specialty: 'qa' })).toBe('tester');
    expect(resolveDisplayRoleLayer({ roleLayer: 'executor', personaKey: 'executor:backend' })).toBe(
      'executor',
    );
    expect(resolveDisplayRoleLayer({ roleLayer: 'reviewer', personaKey: 'reviewer:quality' })).toBe(
      'reviewer',
    );
  });

  it('QA handoff / verify 任务投影到测试层，reviewer handoff 不受影响', () => {
    expect(
      resolveDisplayHandoffLayer('executor', {
        assignedMember: { personaKey: 'executor:qa', specialty: 'qa' },
      }),
    ).toBe('tester');
    expect(resolveDisplayHandoffLayer('executor', { taskProfile: { kind: 'verify' } })).toBe(
      'tester',
    );
    expect(
      resolveDisplayHandoffLayer('executor', {
        assignedMember: { personaKey: 'executor:backend', specialty: 'backend' },
        taskProfile: { kind: 'build' },
      }),
    ).toBe('executor');
    expect(resolveDisplayHandoffLayer('reviewer', { taskProfile: { kind: 'review' } })).toBe(
      'reviewer',
    );
  });

  it('编制中的 executor:qa 槽位归入测试层', () => {
    expect(
      resolveDisplayRosterLayer({
        layer: 'executor',
        specialty: 'qa',
        personaKey: 'executor:qa',
      }),
    ).toBe('tester');
    expect(
      resolveDisplayRosterLayer({
        layer: 'executor',
        specialty: 'backend',
        personaKey: 'executor:backend',
      }),
    ).toBe('executor');
  });
});
