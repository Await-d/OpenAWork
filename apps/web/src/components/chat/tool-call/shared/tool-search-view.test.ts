import { describe, expect, it } from 'vitest';

import { parseToolSearchOutput, renderParameterSignature } from './tool-search-view.js';

/** 网关命中时 `JSON.stringify({ tools: [...] }, null, 2)` 的真实形态（略去缩进）。 */
function matchesOutput(tools: unknown[]): unknown {
  return JSON.parse(JSON.stringify({ tools })) as unknown;
}

describe('parseToolSearchOutput — 命中', () => {
  it('把 tools 数组解析成工具清单，并按 schema 生成参数签名', () => {
    const view = parseToolSearchOutput(
      matchesOutput([
        {
          name: 'session_read',
          description: '读取指定会话的转录内容。',
          parameters: {
            type: 'object',
            properties: {
              sessionId: { type: 'string' },
              limit: { type: 'number' },
            },
            required: ['sessionId'],
          },
        },
      ]),
    );

    expect(view).not.toBeNull();
    if (view?.kind !== 'matches') throw new Error('expected matches');
    expect(view.tools).toHaveLength(1);
    expect(view.tools[0]).toEqual({
      name: 'session_read',
      description: '读取指定会话的转录内容。',
      parameters: [
        { name: 'sessionId', type: 'string', required: true },
        { name: 'limit', type: 'number', required: false },
      ],
    });
    expect(renderParameterSignature(view.tools[0]!.parameters)).toBe(
      '(sessionId: string, limit?: number)',
    );
  });

  it('枚举值与 anyOf 的类型标签与网关目录签名同口径', () => {
    const view = parseToolSearchOutput(
      matchesOutput([
        {
          name: 'demo',
          parameters: {
            type: 'object',
            properties: {
              mode: { enum: ['fast', 'slow'] },
              target: { anyOf: [{ type: 'string' }, { type: 'number' }] },
              many: { enum: ['a', 'b', 'c', 'd', 'e'] },
            },
          },
        },
      ]),
    );

    if (view?.kind !== 'matches') throw new Error('expected matches');
    expect(view.tools[0]!.parameters).toEqual([
      { name: 'mode', type: '"fast"|"slow"', required: false },
      { name: 'target', type: 'string|number', required: false },
      { name: 'many', type: '"a"|"b"|"c"|"d"|…', required: false },
    ]);
  });

  it('顶级 anyOf 的「必填其一」组被单独带出（codegraph_node 那种形状）', () => {
    const view = parseToolSearchOutput(
      matchesOutput([
        {
          name: 'codegraph_node',
          parameters: {
            type: 'object',
            properties: {
              symbol: { type: 'string' },
              file: { type: 'string' },
            },
            anyOf: [{ required: ['symbol'] }, { required: ['file'] }],
          },
        },
      ]),
    );

    if (view?.kind !== 'matches') throw new Error('expected matches');
    expect(view.tools[0]!.requiredAlternatives).toBe('symbol | file');
    expect(view.tools[0]!.parameters.every((parameter) => !parameter.required)).toBe(true);
  });

  it('缺 name 的条目被跳过；描述为空时不带 description', () => {
    const view = parseToolSearchOutput(
      matchesOutput([{ parameters: {} }, { name: '  keep_me  ', description: '   ' }]),
    );

    if (view?.kind !== 'matches') throw new Error('expected matches');
    expect(view.tools).toEqual([{ name: 'keep_me', parameters: [] }]);
  });

  it('tools 为空数组时按「没搜到」处理，而不是渲染空卡片', () => {
    expect(parseToolSearchOutput(matchesOutput([]))).toEqual({ kind: 'empty', suggestions: [] });
  });
});

describe('parseToolSearchOutput — 未命中', () => {
  it('解析出搜索词与建议关键词', () => {
    const view = parseToolSearchOutput(
      'No folded tool matched "+session_read". Try a broader keyword (e.g. "lsp", "session", "mcp", "media").',
    );

    expect(view).toEqual({
      kind: 'empty',
      query: '+session_read',
      suggestions: ['lsp', 'session', 'mcp', 'media'],
    });
  });

  it('没有建议关键词时 suggestions 为空数组', () => {
    const view = parseToolSearchOutput('No folded tool matched "zzz".');
    expect(view).toEqual({ kind: 'empty', query: 'zzz', suggestions: [] });
  });
});

describe('parseToolSearchOutput — 认不出形状时返回 null（回退通用渲染）', () => {
  it('参数校验失败等纯文本提示不当作空态', () => {
    expect(parseToolSearchOutput('tool_search 参数错误：query 不能为空')).toBeNull();
  });

  it('非对象 / 非字符串输入返回 null', () => {
    expect(parseToolSearchOutput(undefined)).toBeNull();
    expect(parseToolSearchOutput(null)).toBeNull();
    expect(parseToolSearchOutput(42)).toBeNull();
    expect(parseToolSearchOutput(['tools'])).toBeNull();
  });

  it('对象里没有 tools 数组时返回 null', () => {
    expect(parseToolSearchOutput({ error: 'boom' })).toBeNull();
    expect(parseToolSearchOutput({ tools: 'nope' })).toBeNull();
  });
});

describe('renderParameterSignature', () => {
  it('无参数时给空括号', () => {
    expect(renderParameterSignature([])).toBe('()');
  });
});
