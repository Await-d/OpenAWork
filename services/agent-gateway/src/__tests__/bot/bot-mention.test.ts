import { describe, expect, it } from 'vitest';
import { parseBotMentions } from '../../bot/bot-mention.js';

const bots = [
  { id: 'bot-ops', name: '值班助手' },
  { id: 'bot-alpha', name: 'Alpha' },
  { id: 'bot-alpha-2', name: 'Alpha2' },
  { id: 'bot-data', name: 'Data' },
];

describe('parseBotMentions', () => {
  const cases: Array<{ name: string; message: string; expected: string[] }> = [
    { name: '空消息', message: '', expected: [] },
    { name: '普通文本无提及', message: '帮我巡检一下构建', expected: [] },
    { name: '中文名称 @name', message: '@值班助手 帮我巡检', expected: ['bot-ops'] },
    { name: '名称大小写不敏感', message: '@alpha 看一下', expected: ['bot-alpha'] },
    { name: '支持 @id', message: '@bot-data 总结', expected: ['bot-data'] },
    {
      name: '多个提及按出现顺序去重',
      message: '@Data 先看，再 @值班助手，最后 @alpha 和 @Data',
      expected: ['bot-data', 'bot-ops', 'bot-alpha'],
    },
    {
      name: '围栏代码块中的 @ 被忽略',
      message: '看这段：\n```\n@值班助手 在代码里\n```\n@alpha 在外面',
      expected: ['bot-alpha'],
    },
    {
      name: '行内代码中的 @ 被忽略',
      message: '执行 `@值班助手` 后问 @alpha',
      expected: ['bot-alpha'],
    },
    {
      name: 'URL 中的 @ 被忽略',
      message: '打开 https://example.com/@值班助手 然后 @alpha',
      expected: ['bot-alpha'],
    },
    {
      name: '邮箱中的 @ 被忽略',
      message: '联系 ops@值班助手.com 或 @alpha',
      expected: ['bot-alpha'],
    },
    {
      name: '转义的 \\@ 被忽略',
      message: '\\@值班助手 不是提及，@alpha 是',
      expected: ['bot-alpha'],
    },
    { name: '双反斜杠后的 @ 仍视为提及', message: '\\\\@alpha 是提及', expected: ['bot-alpha'] },
    {
      name: '名称后必须为 token 边界',
      message: '@alpha2 与 @alpha',
      expected: ['bot-alpha-2', 'bot-alpha'],
    },
    { name: '未知名提及忽略', message: '@unknown 和 @值班助手', expected: ['bot-ops'] },
    {
      name: '单词字符后的 @ 不视为提及',
      message: 'foo@alpha 不算，@alpha 算',
      expected: ['bot-alpha'],
    },
    { name: '标点 / 中文后紧跟名称可匹配', message: '（@值班助手）请回复', expected: ['bot-ops'] },
  ];

  it.each(cases)('$name', ({ message, expected }) => {
    expect(parseBotMentions(message, bots)).toEqual(expected);
  });

  it('候选为空时返回空数组', () => {
    expect(parseBotMentions('@值班助手', [])).toEqual([]);
  });
});
