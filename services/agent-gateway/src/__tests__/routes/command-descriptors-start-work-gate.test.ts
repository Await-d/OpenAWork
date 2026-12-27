import { describe, expect, it } from 'vitest';
import { buildCommandDescriptors } from '../../routes/command-descriptors.js';

describe('start-work gate command descriptors', () => {
  it('暴露 executor done claim 与 reviewer verdict 两个 server slash 命令', () => {
    const byId = new Map(buildCommandDescriptors().map((command) => [command.id, command]));

    expect(byId.get('slash-start-work-done')).toMatchObject({
      action: { kind: 'submit_start_work_done_claim' },
      execution: 'server',
      label: '/start-work-done',
      hidden: true,
    });
    expect(byId.get('slash-start-work-review')).toMatchObject({
      action: { kind: 'review_start_work_done_claim' },
      execution: 'server',
      label: '/start-work-review',
      hidden: true,
    });
  });

  it('内部工作流指令标记 hidden，用户可见指令不标记', () => {
    const byId = new Map(buildCommandDescriptors().map((command) => [command.id, command]));

    for (const id of [
      'slash-start-work-done',
      'slash-start-work-review',
      'slash-ulw-verify',
      'slash-stop-continuation',
    ]) {
      expect(byId.get(id)?.hidden, id).toBe(true);
    }
    for (const id of ['slash-compact', 'slash-handoff', 'slash-start-work', 'slash-cancel-ralph']) {
      expect(byId.get(id)?.hidden, id).toBeUndefined();
    }
  });
});
