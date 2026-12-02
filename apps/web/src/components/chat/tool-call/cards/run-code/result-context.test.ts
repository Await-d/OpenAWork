import { describe, expect, it } from 'vitest';

import { buildResultContext, describeResultKey } from './result-context.js';

describe('结论区的「这次执行」说明', () => {
  it('没有子调用时不说明：纯计算脚本没有「执行了什么」可说', () => {
    // 反向守卫：不能写成「执行了 0 次子调用」——那是把「没有」说成「有」。
    expect(buildResultContext({ calls: [], resultKeys: [] })).toBe('');
    // 只有结论字段也不足以说明：`{ count: 19 }` 里的 19 是什么，仍然无从得知。
    expect(buildResultContext({ calls: [], resultKeys: ['count'] })).toBe('');
  });

  it('单次调用给出工具名与参数摘要', () => {
    expect(
      buildResultContext({ calls: [{ tool: 'glob', preview: '**/*.ts' }], resultKeys: [] }),
    ).toBe('glob **/*.ts');
  });

  it('不报调用次数：次数归卡片头部的 headerMeta', () => {
    const calls = [
      { tool: 'glob', preview: '**/*.ts' },
      { tool: 'read', preview: 'a.ts' },
      { tool: 'grep', preview: 'hit' },
    ];
    const built = buildResultContext({ calls, resultKeys: [] });

    // 头部已经写「3 个子调用」，这里再写一遍就是同一张卡里两处相同数字 ——
    // 两处各司其职：头部回答「跑了多少次」，这里回答「跑的是什么」。
    expect(built).toBe('glob **/*.ts');
    expect(built).not.toContain('次子调用');
  });

  it('列出结论顶层字段，超过上限时用「等」收尾', () => {
    const calls = [{ tool: 'grep', preview: 'TODO' }];
    expect(buildResultContext({ calls, resultKeys: ['count', 'sample'] })).toBe(
      'grep TODO · 结论字段 count / sample',
    );
    expect(
      buildResultContext({ calls, resultKeys: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] }),
    ).toBe('grep TODO · 结论字段 a / b / c / d / e / f 等');
  });

  it('多行参数摘要只取首行，不把上下文行折成两行', () => {
    // 网关的 preview 会原样保留换行（多行路径列表 / 多行命令）。不压成一行，
    // 这行注解会折行把卡片撑高——它只是一句话。summarizeCallPreview 对纯文本
    // 取第一个非空行，这里再压一次空白兜住「首行内部有多个空格」的情况。
    expect(
      buildResultContext({
        calls: [{ tool: 'glob', preview: 'src/a.test.ts\nsrc/b.test.ts' }],
        resultKeys: [],
      }),
    ).toBe('glob src/a.test.ts');
  });

  it('JSON preview 优先取路径，而不是铺 before 原文', () => {
    // 现场形状：`tools.edit` 的 return 被原样交给上下文行，`before`（整份原文件）
    // 排在 JSON 首位。直接截 preview 会得到「改动前那段文件的开头」——完全不是
    // 「这次执行的目标」。summarizeCallPreview 会优先取 path / filePath。
    const raw =
      '{"before":"/**\\n * run_code 结论的形状识别\\n */","path":"apps/web/src/result-shape.ts","ok1":true}';
    const built = buildResultContext({
      calls: [{ tool: 'edit', preview: raw }],
      resultKeys: [],
    });
    // 路径在前（那才是「目标」），其余非内容字段跟在其后。
    expect(built).toContain('edit apps/web/src/result-shape.ts');
    expect(built).not.toContain('before');
  });

  it('参数摘要过长时截断，空摘要时只留工具名', () => {
    const long = 'x'.repeat(120);
    const built = buildResultContext({ calls: [{ tool: 'bash', preview: long }], resultKeys: [] });
    expect(built.startsWith('bash xxx')).toBe(true);
    expect(built.endsWith('…')).toBe(true);
    expect(built.length).toBeLessThan(long.length);

    expect(buildResultContext({ calls: [{ tool: 'bash', preview: '   ' }], resultKeys: [] })).toBe(
      'bash',
    );
  });
});

describe('结论键的中文副标', () => {
  it('命中常见键，且大小写不敏感', () => {
    expect(describeResultKey('count')).toBe('数量');
    expect(describeResultKey('Count')).toBe('数量');
    expect(describeResultKey('byKind')).toBe('按类型');
    expect(describeResultKey('scannedRoot')).toBe('扫描根');
  });

  it('未收录的键不编造副标', () => {
    // 泛称（data / value / result）刻意不收：它们在不同脚本里含义完全不同，
    // 标成「数据」等于没标，还会让用户以为系统读懂了那份数据。
    expect(describeResultKey('data')).toBeUndefined();
    expect(describeResultKey('value')).toBeUndefined();
    expect(describeResultKey('whatever')).toBeUndefined();
  });

  it('原型链成员不得被当成已收录的键', () => {
    // 直接下标访问会拿到 `Object.prototype` 上的成员：`RESULT_KEY_LABELS['toString']`
    // 返回的是**函数**（不是 undefined），于是「未收录」被误判成「有副标」，
    // React 会把函数当子节点渲染并报 `Functions are not valid as a React child`。
    // 而 `toString` / `constructor` / `valueOf` 都是模型可能 return 的键名。
    expect(describeResultKey('toString')).toBeUndefined();
    expect(describeResultKey('constructor')).toBeUndefined();
    expect(describeResultKey('valueOf')).toBeUndefined();
    expect(describeResultKey('hasOwnProperty')).toBeUndefined();
    // 大小写变体同样要走 hasOwn 判定，不能漏。
    expect(describeResultKey('TOSTRING')).toBeUndefined();
    expect(describeResultKey('__proto__')).toBeUndefined();
  });
});
