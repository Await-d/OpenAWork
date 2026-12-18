import { describe, expect, test } from 'vitest';
import {
  groupMobileToolNames,
  selectCollapsibleToolCalls,
  summarizeMobileActivity,
} from './activity-summary.js';

describe('selectCollapsibleToolCalls', () => {
  test('run_code 与空白工具名不参与折叠', () => {
    const picked = selectCollapsibleToolCalls([
      { toolName: 'bash' },
      { toolName: 'run_code' },
      { toolName: '  ' },
      { toolName: 'edit' },
    ]);
    expect(picked.map((tool) => tool.toolName)).toEqual(['bash', 'edit']);
  });
});

describe('summarizeMobileActivity', () => {
  test('按共享口径计数：bash 命令、edit 编辑、其余工具归「工具」、思考原样带入', () => {
    const counts = summarizeMobileActivity(
      [
        { toolName: 'bash' },
        { toolName: 'bash' },
        { toolName: 'edit' },
        { toolName: 'read' },
        { toolName: 'run_code' },
      ],
      2,
    );
    expect(counts).toEqual({
      commands: 2,
      edits: 1,
      thoughts: 2,
      others: 1,
      totalTools: 4,
    });
  });

  test('只有 run_code 时计数全零（不渲染统计行，交给 RunCodeCard）', () => {
    expect(summarizeMobileActivity([{ toolName: 'run_code' }], 0)).toEqual({
      commands: 0,
      edits: 0,
      thoughts: 0,
      others: 0,
      totalTools: 0,
    });
  });
});

describe('groupMobileToolNames', () => {
  test('同名工具按首次出现序合并计数，run_code 不出现', () => {
    const groups = groupMobileToolNames([
      { toolName: 'bash' },
      { toolName: 'edit' },
      { toolName: 'bash' },
      { toolName: 'run_code' },
      { toolName: 'bash' },
    ]);
    expect(groups).toEqual([
      { toolName: 'bash', count: 3 },
      { toolName: 'edit', count: 1 },
    ]);
  });

  test('空清单返回空数组', () => {
    expect(groupMobileToolNames([])).toEqual([]);
  });
});
