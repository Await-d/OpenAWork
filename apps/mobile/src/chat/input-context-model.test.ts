import { describe, expect, it } from 'vitest';
import { buildInputContextItems, countInputContextItems } from './input-context-model';

describe('buildInputContextItems', () => {
  it('把待办与最近 3 条消息转成上下文项，字符串与分段消息都支持', () => {
    const items = buildInputContextItems({
      todos: [
        { content: '收紧输入坞', priority: 'high', status: 'in_progress' },
        { content: '   ' },
      ],
      messages: [
        { id: 'm1', role: 'user', content: '第一条' },
        { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '第二条' }] },
        { id: 'm3', role: 'user', content: '第三条' },
        { id: 'm4', role: 'assistant', content: [{ type: 'thinking', text: '忽略' }] },
        { id: 'm5', role: 'assistant', content: '第四条' },
      ],
      artifacts: [],
      workspaceFiles: [],
    });

    expect(items.map((item) => item.type)).toEqual(['todo', 'message', 'message']);
    expect(items[0]).toMatchObject({
      type: 'todo',
      label: '收紧输入坞',
      description: '优先级：high · 状态：in_progress',
      quote: '上下文（待办 · in_progress）：收紧输入坞',
    });
    expect(items.slice(1).map((item) => item.id)).toEqual(['msg-m3', 'msg-m5']);
    expect(items[1]?.quote).toBe('上下文（用户消息）：第三条');
    expect(items[2]?.quote).toBe('上下文（助手消息）：第四条');
  });

  it('会话文件按类型标注图片/语音/文件，并展示大小', () => {
    const items = buildInputContextItems({
      todos: [],
      messages: [],
      artifacts: [
        { id: 'a1', name: 'reference.png', type: 'file', mimeType: 'image/png', sizeBytes: 2048 },
        { id: 'a2', name: 'voice.m4a', type: 'file', mimeType: 'audio/mp4', sizeBytes: 1024 },
        { id: 'a3', name: 'brief.pdf', type: 'file', sizeBytes: 512 },
        { id: 'a1', name: '重复.png' },
      ],
      workspaceFiles: [],
    });

    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      id: 'file-a1',
      label: 'reference.png',
      description: '图片 · 2.0 KB · image/png',
      type: 'file',
      quote: '上下文（会话图片「reference.png」）：图片 · 2.0 KB · image/png',
    });
    expect(items[1]?.description).toBe('语音 · 1.0 KB · audio/mp4');
    expect(items[1]?.quote).toContain('会话语音「voice.m4a」');
    expect(items[2]?.description).toBe('文件 · 512 B');
  });

  it('工作区文件引用去重并带上工作区根说明', () => {
    const items = buildInputContextItems({
      todos: [],
      messages: [],
      artifacts: [],
      workspaceFiles: ['src/auth.ts', '', 'src/auth.ts', 'src/retry.test.ts'],
      workspaceRoot: '/workspace/app',
    });
    expect(items.map((item) => item.type)).toEqual(['reference', 'reference']);
    expect(items[0]).toMatchObject({
      id: 'ref-src/auth.ts',
      label: 'src/auth.ts',
      description: '工作区文件 · /workspace/app',
      quote: '上下文（工作区文件）：src/auth.ts',
    });
    expect(items[1]?.label).toBe('src/retry.test.ts');
  });
});

describe('countInputContextItems', () => {
  it('按类型统计上下文项', () => {
    const items = buildInputContextItems({
      todos: [{ content: '待办' }],
      messages: [{ role: 'user', content: '消息' }],
      artifacts: [{ id: 'a1', name: 'a.ts', type: 'code', sizeBytes: 10 }],
      workspaceFiles: ['a.ts'],
    });
    expect(countInputContextItems(items)).toEqual({
      todo: 1,
      message: 1,
      file: 1,
      reference: 1,
      total: 4,
    });
  });
});
