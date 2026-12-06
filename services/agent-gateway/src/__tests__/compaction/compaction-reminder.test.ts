import { describe, expect, it } from 'vitest';
import {
  appendReminderBlock,
  buildCompactionReminder,
  sectionRunningBackgroundTasks,
  sectionRunningSubagents,
  sectionTodoList,
} from '../../compaction/compaction-reminder.js';

const tools = { poll: 'background_output', cancel: 'background_cancel' } as const;

describe('压缩后运行时状态提醒（对齐 grok reminder.rs）', () => {
  describe('Running Background Tasks', () => {
    it('渲染 taskId / 命令 / 状态 / 工具名', () => {
      const section = sectionRunningBackgroundTasks([
        { taskId: 'bash-1', command: 'npm run dev', status: 'running', toolName: 'bash' },
      ]);

      expect(section).toBe(
        [
          '## Running Background Tasks',
          'These tasks are still running:',
          '- "bash-1": `npm run dev` (running, bash)',
        ].join('\n'),
      );
    });

    it('命令里的换行折叠成空格', () => {
      const section = sectionRunningBackgroundTasks([
        { taskId: 'b1', command: 'echo a\necho  b', status: 'running' },
      ]);

      expect(section).toContain('`echo a echo b`');
    });

    it('无任务时返回 null（不输出空标题）', () => {
      expect(sectionRunningBackgroundTasks([])).toBeNull();
    });
  });

  describe('TODO List', () => {
    it('只列 actionable 项，completed / cancelled 折叠成计数', () => {
      const section = sectionTodoList([
        { content: '修压缩边界', status: 'in_progress' },
        { content: '补测试', status: 'pending', priority: 'high' },
        { content: '已做', status: 'completed' },
        { content: '已取消', status: 'cancelled' },
        { content: '也做了', status: 'completed' },
      ]);

      expect(section).toContain('- [in_progress] 修压缩边界');
      expect(section).toContain('- [pending] 补测试 (high)');
      // completed / cancelled 不出现在明细里
      expect(section).not.toContain('- [completed]');
      expect(section).not.toContain('- [cancelled]');
      expect(section).toContain('(2 completed, 1 cancelled)');
    });

    it('没有 actionable 项时返回 null（哪怕有已完成项）', () => {
      expect(sectionTodoList([{ content: '做完', status: 'completed' }])).toBeNull();
    });

    it('只有 completed 时 trailer 只报 completed', () => {
      const section = sectionTodoList([
        { content: '在做', status: 'pending' },
        { content: '做完', status: 'completed' },
      ]);

      expect(section).toContain('(1 completed)');
      expect(section).not.toContain('cancelled');
    });
  });

  describe('Running Subagents', () => {
    it('用解析到的工具名，不硬编码', () => {
      const section = sectionRunningSubagents(
        [{ subagentId: 'sub-1', status: 'running', kind: 'explore', description: '分析调用链' }],
        tools,
      );

      expect(section).toContain('Use `background_output` with the subagent_id');
      expect(section).toContain('Use `background_cancel` with the subagent_id');
      expect(section).toContain('- "sub-1": `分析调用链` (running, explore)');
    });

    it('工具名缺失时整段省略（指向错名字比不提醒更糟）', () => {
      const subagents = [{ subagentId: 'sub-1', status: 'running' }];

      expect(sectionRunningSubagents(subagents, null)).toBeNull();
      expect(sectionRunningSubagents(subagents, { poll: '', cancel: 'x' })).toBeNull();
    });

    it('无 description 时回落到 kind，再回落到 subagent', () => {
      const withKind = sectionRunningSubagents(
        [{ subagentId: 's1', status: 'running', kind: 'deep' }],
        tools,
      );
      expect(withKind).toContain('`deep`');

      const bare = sectionRunningSubagents([{ subagentId: 's2', status: 'running' }], tools);
      expect(bare).toContain('`subagent`');
    });
  });

  describe('整体拼装', () => {
    it('三个 section 全空时返回 null（不留空外壳）', () => {
      expect(
        buildCompactionReminder({
          backgroundTasks: [],
          todos: [],
          subagents: [],
          subagentTools: tools,
        }),
      ).toBeNull();
    });

    it('只输出非空 section，并用 system-reminder 包裹', () => {
      const reminder = buildCompactionReminder({
        todos: [{ content: '继续', status: 'in_progress' }],
        subagentTools: tools,
      });

      expect(reminder?.startsWith('<system-reminder>')).toBe(true);
      expect(reminder?.endsWith('</system-reminder>')).toBe(true);
      expect(reminder).toContain('## TODO List');
      // 另外两段没有数据，不该出现标题
      expect(reminder).not.toContain('## Running Background Tasks');
      expect(reminder).not.toContain('## Running Subagents');
    });

    it('appendReminderBlock 空提醒时原样返回摘要', () => {
      expect(appendReminderBlock('摘要正文', null)).toBe('摘要正文');
      expect(appendReminderBlock('摘要正文', '   ')).toBe('摘要正文');
    });

    it('appendReminderBlock 用空行分隔（摘要尾部追加，marker 字节落库后固定）', () => {
      expect(
        appendReminderBlock('摘要正文', '<system-reminder>\n## TODO List\n</system-reminder>'),
      ).toBe('摘要正文\n\n<system-reminder>\n## TODO List\n</system-reminder>');
    });
  });
});
