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
});
