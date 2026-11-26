import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sqliteGet: vi.fn(),
  sqliteRun: vi.fn(),
}));

vi.mock('../../infra/db.js', () => ({
  sqliteGet: mocks.sqliteGet,
  sqliteRun: mocks.sqliteRun,
  WORKSPACE_ROOT: '/workspace',
  WORKSPACE_ROOTS: ['/workspace'],
  WORKSPACE_ACCESS_MODE: 'unrestricted' as const,
  WORKSPACE_ACCESS_RESTRICTED: false,
}));

import {
  SESSION_TITLE_MAX_CJK_CHARS,
  SESSION_TITLE_MAX_LATIN_CHARS,
  buildSessionTitle,
  maybeAutoTitle,
  readSessionTitleSnapshot,
  renameSessionTitle,
  truncateSessionTitle,
} from '../../session/session-title.js';

describe('buildSessionTitle', () => {
  // 回归：旧实现统一 `cut(..., 12)`，把一个完整短语切成「修复会话标题自动生成时被」，
  // 读者无法据此判断会话主题。现在按预算 20 字、在词边界收口。
  it('中文标题按语义边界收口，不切碎短语', () => {
    expect(buildSessionTitle('请帮我修复会话标题自动生成时被硬截断导致语义丢失的问题')).toBe(
      '修复会话标题自动生成时被硬截断导致语义',
    );
  });

  it('剥掉礼貌前缀与引导动词后主题仍在', () => {
    expect(buildSessionTitle('帮我看一下待发队列在多端并发时为什么会重复发送')).toBe(
      '待发队列在多端并发时为什么会重复发送',
    );
  });

  it('保留拉丁词之间的空格，不把 E Nebula 粘成一个词', () => {
    expect(buildSessionTitle('我需要你把这个组件的样式调整成 E Nebula 配色体系')).toBe(
      '把这个组件的样式调整成 E Nebula',
    );
  });

  it('英文标题退到完整单词，绝不切断单词', () => {
    const title = buildSessionTitle(
      'can you refactor the session composer queue claim logic to avoid duplicate sends',
    );
    expect(title).toBe('Refactor session composer queue claim');
    // 旧实现产出 `Refactor ses`——切在单词中间。
    expect(title?.endsWith('ses')).toBe(false);
  });

  it('短消息原样保留，不为了长度凑内容', () => {
    expect(buildSessionTitle('你好')).toBe('你好');
  });

  it('长度预算按语言分别生效', () => {
    const cjkTitle = buildSessionTitle(
      '请帮我把这个特别特别长的会话标题收敛到合理的展示长度以内并且不要切碎任何词组',
    );
    expect(Array.from(cjkTitle ?? '').length).toBeLessThanOrEqual(SESSION_TITLE_MAX_CJK_CHARS);

    const latinTitle = buildSessionTitle(
      'please help me refactor the entire session composer queue claim logic to avoid duplicate sends across devices',
    );
    expect((latinTitle ?? '').length).toBeLessThanOrEqual(SESSION_TITLE_MAX_LATIN_CHARS);
  });

  it('空消息返回 null，不写占位标题', () => {
    expect(buildSessionTitle('   \n  ')).toBeNull();
  });

  // 回归：用户一次性贴一堆问题时，旧实现只取首行，得到「处理下面几个问题」
  // 这种零信息量标题——列表里完全看不出这条会话要做什么。
  describe('多问题输入', () => {
    it('跳过引导行与编号，取第一个实质条目并标注条目数', () => {
      expect(
        buildSessionTitle(
          '请帮我处理下面几个问题：\n1. 待发队列在多端并发时重复发送\n2. 通知铃铛不消失\n3. 会话标题被截断',
        ),
      ).toBe('待发队列在多端并发时重复发送 等3项');
    });

    it('剥掉行首编号，标题不带列表符号', () => {
      expect(buildSessionTitle('1. 修复待发队列重复发送\n2. 修复通知铃铛不消失')).toBe(
        '修复待发队列重复发送 等2项',
      );
    });

    it('没有冒号的长铺垫按「具体是」定位主题', () => {
      expect(
        buildSessionTitle(
          '我们最近上线了新版本之后发现线上出现了一些比较严重的问题需要你帮我一起排查一下，具体是待发队列在多端并发时会重复发送',
        ),
      ).toBe('待发队列在多端并发时会重复发送');
    });

    it('引导句后面的冒号内容直接作为主题', () => {
      expect(buildSessionTitle('帮我看下这几个：待发队列重复发送、通知铃铛不消失')).toBe(
        '待发队列重复发送、通知铃铛不消失',
      );
    });

    it('正文里的冒号不被当成引导句切断', () => {
      expect(buildSessionTitle('会话标题被截断：原因是硬切')).toBe('会话标题被截断：原因是硬切');
    });

    it('英文列表跳过引导行并按空格收敛', () => {
      const title = buildSessionTitle(
        'Please help with these issues:\n- duplicate sends in composer queue\n- notification bell not clearing',
      );
      expect(title).toBe('Duplicate sends in composer +1 more');
      expect(title?.startsWith('Help')).toBe(false);
    });
  });
});

describe('truncateSessionTitle', () => {
  // LLM 输出与启发式输出必须共用同一收口口径：旧实现用 `substring(0, 12)` 二次硬切，
  // 模型写对了长度也会被切碎。
  it('超长中文按词边界收敛，不产生跨界残词', () => {
    expect(
      truncateSessionTitle(
        '这是一个明显超过字数上限的会话标题用来验证按语义边界收口而不是切碎词组',
      ),
    ).toBe('这是一个明显超过字数上限的会话标题用来');
  });

  it('超长英文按空格收敛', () => {
    expect(
      truncateSessionTitle(
        'Refactor the session composer queue claim logic to avoid duplicate sends',
      ),
    ).toBe('Refactor the session composer queue');
  });

  it('预算内的标题原样返回', () => {
    expect(truncateSessionTitle('会话标题截断修复')).toBe('会话标题截断修复');
  });
});

describe('maybeAutoTitle', () => {
  beforeEach(() => {
    mocks.sqliteGet.mockReset();
    mocks.sqliteRun.mockReset();
  });

  it('写入启发式标题时标记 titleSource，供后续模型标题覆盖', () => {
    mocks.sqliteGet.mockReturnValue({ count: 1 });

    maybeAutoTitle({
      sessionId: 'session-1',
      userId: 'user-1',
      text: '帮我看一下待发队列在多端并发时为什么会重复发送',
    });

    const [sql, params] = mocks.sqliteRun.mock.calls[0] ?? [];
    expect(sql).toContain("'$.titleSource', 'heuristic'");
    expect(params).toEqual(['待发队列在多端并发时为什么会重复发送', 'session-1', 'user-1']);
  });

  it('只在首条用户消息后写入，不覆盖已有标题', () => {
    mocks.sqliteGet.mockReturnValue({ count: 2 });

    maybeAutoTitle({ sessionId: 'session-1', userId: 'user-1', text: '第二条消息' });

    expect(mocks.sqliteRun).not.toHaveBeenCalled();
  });
});

describe('renameSessionTitle', () => {
  beforeEach(() => {
    mocks.sqliteGet.mockReset();
    mocks.sqliteRun.mockReset();
  });

  it('人工重命名标记为 manual，模型与启发式都不再覆盖', () => {
    mocks.sqliteGet.mockReturnValue({
      metadata_json: JSON.stringify({ workingDirectory: '/workspace' }),
    });

    const result = renameSessionTitle({
      sessionId: 'session-1',
      userId: 'user-1',
      title: '我自己的名字',
    });

    expect(result).toEqual({ ok: true, title: '我自己的名字' });
    const [, params] = mocks.sqliteRun.mock.calls[0] ?? [];
    const metadata = JSON.parse(String(params?.[1])) as Record<string, unknown>;
    expect(metadata).toEqual({ workingDirectory: '/workspace', titleSource: 'manual' });
  });

  it('调用方自带 metadata 时注入来源标记而不丢弃其它字段', () => {
    renameSessionTitle({
      sessionId: 'session-1',
      userId: 'user-1',
      title: '接口层改名',
      metadataJson: JSON.stringify({ modelId: 'gpt-4o-mini' }),
    });

    const [, params] = mocks.sqliteRun.mock.calls[0] ?? [];
    expect(JSON.parse(String(params?.[1]))).toEqual({
      modelId: 'gpt-4o-mini',
      titleSource: 'manual',
    });
  });

  it('坏元数据不阻断改名', () => {
    const result = renameSessionTitle({
      sessionId: 'session-1',
      userId: 'user-1',
      title: '照常写入',
      metadataJson: '{not-json',
    });

    expect(result).toEqual({ ok: true, title: '照常写入' });
    expect(mocks.sqliteRun).toHaveBeenCalledWith(expect.any(String), [
      '照常写入',
      '{not-json',
      'session-1',
      'user-1',
    ]);
  });
});

describe('readSessionTitleSnapshot', () => {
  beforeEach(() => {
    mocks.sqliteGet.mockReset();
  });

  it('读出标题来源，供覆盖判定使用', () => {
    mocks.sqliteGet.mockReturnValue({
      title: '看一下待发队列在多端并发',
      metadata_json: JSON.stringify({ titleSource: 'heuristic', icon: '🔁' }),
    });

    expect(readSessionTitleSnapshot('session-1', 'user-1')).toEqual({
      title: '看一下待发队列在多端并发',
      titleSource: 'heuristic',
      iconEmpty: false,
    });
  });

  it('未知来源视为未标记，图标缺失视为空', () => {
    mocks.sqliteGet.mockReturnValue({
      title: '',
      metadata_json: JSON.stringify({ titleSource: 'whatever' }),
    });

    expect(readSessionTitleSnapshot('session-1', 'user-1')).toEqual({
      title: '',
      titleSource: null,
      iconEmpty: true,
    });
  });

  it('会话不存在时按空标题处理', () => {
    mocks.sqliteGet.mockReturnValue(undefined);

    expect(readSessionTitleSnapshot('missing', 'user-1')).toEqual({
      title: '',
      titleSource: null,
      iconEmpty: true,
    });
  });
});
