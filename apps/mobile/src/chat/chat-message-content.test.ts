import { describe, expect, it } from 'vitest';
import {
  collectMobileSubagentNotices,
  mergeMobileSubagentNotices,
  normalizeMobileChatMessages,
  parseMobileSubagentNotice,
} from './chat-message-content.js';
import type { MobileSubagentNotice } from './chat-message-content.js';

describe('normalizeMobileChatMessages', () => {
  it('按首次出现顺序去除重复消息 id，避免 FlatList key 冲突', () => {
    const messages = normalizeMobileChatMessages([
      { id: 'same-id', role: 'user', content: '第一次' },
      { id: 'same-id', role: 'user', content: '重复项' },
      { id: 'next-id', role: 'assistant', content: '下一条' },
    ]);

    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.id)).toEqual(['same-id', 'next-id']);
    expect(messages[0]?.content).toBe('第一次');
  });

  it('保留消息创建时间与消息级回合键（回退检测用）', () => {
    const messages = normalizeMobileChatMessages([
      {
        id: 'a-1',
        role: 'assistant',
        content: 'ok',
        createdAt: 1700000000000,
        clientRequestId: 'req-msg',
      },
    ]);

    expect(messages[0]?.createdAtMs).toBe(1700000000000);
    expect(messages[0]?.clientRequestIds).toEqual(['req-msg']);

    // 历史 / 兼容路径可能是 ISO 字符串：必须同样归一化为毫秒，否则会退化成
    // 「无时间信息 → 全部快照成为影响面」。
    const isoMessages = normalizeMobileChatMessages([
      { id: 'a-iso', role: 'assistant', content: 'ok', createdAt: '2026-07-15T10:05:00.000Z' },
    ]);
    expect(isoMessages[0]?.createdAtMs).toBe(Date.parse('2026-07-15T10:05:00.000Z'));
  });

  it('从 assistant trace 提取 toolCalls / 变更摘要里的回合键', () => {
    const trace = JSON.stringify({
      type: 'assistant_trace',
      payload: {
        text: 'done',
        toolCalls: [{ toolCallId: 't-1', toolName: 'write_file', clientRequestId: 'req-tool' }],
        modifiedFilesSummary: {
          type: 'modified_files_summary',
          title: '变更',
          summary: '摘要',
          files: [
            {
              file: 'a.ts',
              before: '',
              after: '',
              additions: 1,
              deletions: 0,
              clientRequestId: 'req-file',
            },
          ],
        },
      },
    });
    const messages = normalizeMobileChatMessages([
      { id: 'a-2', role: 'assistant', content: trace, createdAt: 1700000000001 },
    ]);

    expect(messages[0]?.clientRequestIds).toEqual(['req-tool', 'req-file']);
    expect(messages[0]?.createdAtMs).toBe(1700000000001);
    expect(messages[0]?.content).toContain('done');
  });

  it('synthetic（网关注入的子代理通知）不得进入移动端 transcript', () => {
    const messages = normalizeMobileChatMessages([
      {
        id: 's-1',
        role: 'synthetic',
        content: '子代理已完成 · 审计会话唤醒原语',
        description: '审计会话唤醒原语',
        metadata: { source: 'subagent', childID: 'child-1', agent: 'explore', state: 'completed' },
      },
      { id: 'u-1', role: 'user', content: '保留我' },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.id).toBe('u-1');
  });
});

function buildRawNotice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'n-1',
    role: 'synthetic',
    content: [{ type: 'text', text: '子代理已完成任务' }],
    description: '审计会话唤醒原语',
    metadata: { source: 'subagent', childID: 'child-1', agent: 'explore', state: 'done' },
    ...overrides,
  };
}

describe('parseMobileSubagentNotice', () => {
  it('done / failed / cancelled 三态均成形且保留状态', () => {
    for (const state of ['done', 'failed', 'cancelled'] as const) {
      const notice = parseMobileSubagentNotice(
        buildRawNotice({ metadata: { source: 'subagent', agent: 'explore', state } }),
      );

      expect(notice?.state).toBe(state);
      expect(notice?.agent).toBe('explore');
      expect(notice?.description).toBe('审计会话唤醒原语');
    }
  });

  it('非 synthetic 行返回 null', () => {
    expect(parseMobileSubagentNotice(buildRawNotice({ role: 'assistant' }))).toBeNull();
    expect(parseMobileSubagentNotice(buildRawNotice({ role: 'user' }))).toBeNull();
  });

  it('metadata.source 非 subagent（含缺失）返回 null', () => {
    expect(parseMobileSubagentNotice(buildRawNotice({ metadata: { source: 'other' } }))).toBeNull();
    expect(parseMobileSubagentNotice(buildRawNotice({ metadata: { childID: 'c' } }))).toBeNull();
    expect(parseMobileSubagentNotice(buildRawNotice({ metadata: undefined }))).toBeNull();
  });

  it('failed 即使 description 为空也强制可见', () => {
    const notice = parseMobileSubagentNotice(
      buildRawNotice({
        description: '',
        metadata: { source: 'subagent', state: 'failed', childID: 'child-9' },
      }),
    );

    expect(notice).not.toBeNull();
    expect(notice?.state).toBe('failed');
    expect(notice?.description).toBe('');
    expect(notice?.targetSessionId).toBe('child-9');
  });

  it('done / cancelled 空 description 不可见', () => {
    expect(
      parseMobileSubagentNotice(
        buildRawNotice({ description: '   ', metadata: { source: 'subagent', state: 'done' } }),
      ),
    ).toBeNull();
    expect(
      parseMobileSubagentNotice(
        buildRawNotice({ description: '', metadata: { source: 'subagent', state: 'cancelled' } }),
      ),
    ).toBeNull();
  });

  it('state 缺失或非法时回落 done', () => {
    const missing = parseMobileSubagentNotice(buildRawNotice({ metadata: { source: 'subagent' } }));
    const invalid = parseMobileSubagentNotice(
      buildRawNotice({ metadata: { source: 'subagent', state: 'completed' } }),
    );

    expect(missing?.state).toBe('done');
    expect(invalid?.state).toBe('done');
  });

  it('agent 缺失回落中性占位，childID 缺失则不可跳转', () => {
    const notice = parseMobileSubagentNotice(buildRawNotice({ metadata: { source: 'subagent' } }));

    expect(notice?.agent).toBe('子代理');
    expect(notice?.targetSessionId).toBeUndefined();
  });

  it('description 两端空白被裁剪', () => {
    const notice = parseMobileSubagentNotice(
      buildRawNotice({ description: '  审计会话唤醒原语  ' }),
    );

    expect(notice?.description).toBe('审计会话唤醒原语');
  });

  it('正文拼接所有 text part 并忽略其它 part', () => {
    const notice = parseMobileSubagentNotice(
      buildRawNotice({
        content: [
          { type: 'text', text: '第一段' },
          { type: 'reasoning', text: '不应出现' },
          { type: 'text', text: '第二段' },
          { type: 'tool_call', toolName: 'bash' },
        ],
      }),
    );

    expect(notice?.text).toBe('第一段\n第二段');
  });

  it('缺少可用 id 时返回 null（无法作为列表 key）', () => {
    expect(parseMobileSubagentNotice(buildRawNotice({ id: '' }))).toBeNull();
    expect(parseMobileSubagentNotice(buildRawNotice({ id: 42 }))).toBeNull();
  });

  it('非对象输入返回 null', () => {
    expect(parseMobileSubagentNotice(null)).toBeNull();
    expect(parseMobileSubagentNotice('not-a-row')).toBeNull();
    expect(parseMobileSubagentNotice([])).toBeNull();
  });
});

describe('collectMobileSubagentNotices', () => {
  it('按出现顺序收集通知并忽略非通知行', () => {
    const notices = collectMobileSubagentNotices([
      { id: 'u-1', role: 'user', content: '你好' },
      buildRawNotice({ id: 'n-1' }),
      buildRawNotice({
        id: 'n-2',
        description: '',
        metadata: { source: 'subagent', state: 'failed' },
      }),
      buildRawNotice({ id: 'n-3', metadata: { source: 'other' } }),
      buildRawNotice({
        id: 'n-4',
        description: '',
        metadata: { source: 'subagent', state: 'done' },
      }),
    ]);

    expect(notices.map((notice) => notice.id)).toEqual(['n-1', 'n-2']);
    expect(notices[1]?.state).toBe('failed');
  });

  it('非数组输入返回空数组', () => {
    expect(collectMobileSubagentNotices(undefined)).toEqual([]);
    expect(collectMobileSubagentNotices({ messages: [] })).toEqual([]);
  });
});

function buildNotice(
  id: string,
  overrides: Partial<MobileSubagentNotice> = {},
): MobileSubagentNotice {
  return {
    id,
    source: 'subagent',
    agent: 'explore',
    state: 'done',
    description: `任务 ${id}`,
    text: `正文 ${id}`,
    createdAt: 0,
    ...overrides,
  };
}

describe('mergeMobileSubagentNotices', () => {
  it('新通知按 incoming 顺序追加在已展示通知之后', () => {
    const existing = [buildNotice('n-1')];

    const merged = mergeMobileSubagentNotices(existing, [
      buildNotice('n-1'),
      buildNotice('n-2'),
      buildNotice('n-3'),
    ]);

    expect(merged.map((notice) => notice.id)).toEqual(['n-1', 'n-2', 'n-3']);
  });

  it('重复通知不重复，同 id 以最新一份为准', () => {
    const merged = mergeMobileSubagentNotices(
      [buildNotice('n-1', { state: 'done', text: '旧正文' })],
      [
        buildNotice('n-1', { state: 'failed', text: '新正文' }),
        buildNotice('n-1', { state: 'failed', text: '新正文' }),
      ],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.state).toBe('failed');
    expect(merged[0]?.text).toBe('新正文');
  });

  it('重复合并同一快照是幂等的（保持首次出现的顺序）', () => {
    const snapshot = [buildNotice('n-2'), buildNotice('n-1')];

    const once = mergeMobileSubagentNotices([], snapshot);
    const twice = mergeMobileSubagentNotices(once, snapshot);

    expect(twice.map((notice) => notice.id)).toEqual(['n-2', 'n-1']);
  });

  it('缺失字段与脏数据被容忍：nullish 输入返回空、无 id 项跳过', () => {
    expect(mergeMobileSubagentNotices(undefined, undefined)).toEqual([]);
    expect(mergeMobileSubagentNotices(null, [])).toEqual([]);
    expect(mergeMobileSubagentNotices([undefined, null], [undefined])).toEqual([]);

    const merged = mergeMobileSubagentNotices(
      [{ id: '' } as MobileSubagentNotice, buildNotice('n-9')],
      [{ id: 42 } as unknown as MobileSubagentNotice],
    );

    expect(merged.map((notice) => notice.id)).toEqual(['n-9']);
  });
});

describe('run_code 卡片数据', () => {
  const traceOf = (toolCalls: unknown[]): string =>
    JSON.stringify({
      type: 'assistant_trace',
      payload: { text: '跑完了', toolCalls },
    });

  it('从 trace 里提取 run_code 的输入、输出与失败归类', () => {
    const messages = normalizeMobileChatMessages([
      {
        id: 'm1',
        role: 'assistant',
        content: traceOf([
          {
            toolCallId: 'call-1',
            toolName: 'run_code',
            input: { code: 'return 1;' },
            output: {
              ok: false,
              result: { error: '重放路径分叉' },
              totalCalls: 3,
              failure: { kind: 'replay-divergence', message: '副作用可能重复' },
            },
            isError: true,
            durationMs: 42,
          },
        ]),
      },
    ]);

    expect(messages).toHaveLength(1);
    const call = messages[0]?.runCodeCalls?.[0];
    expect(call).toMatchObject({
      toolCallId: 'call-1',
      isError: true,
      durationMs: 42,
    });
    expect(call?.input['code']).toBe('return 1;');
    // 卡片要读的失败说明必须原样带过来，不能被归一化丢掉。
    expect((call?.output as { failure?: { message?: string } })?.failure?.message).toBe(
      '副作用可能重复',
    );
  });

  it('工具行不再拼进正文（折叠统计行负责展现），工具收进 toolCalls', () => {
    const messages = normalizeMobileChatMessages([
      {
        id: 'm1',
        role: 'assistant',
        content: traceOf([
          { toolCallId: 'c1', toolName: 'run_code', input: { code: 'x' }, isError: false },
          { toolCallId: 'c2', toolName: 'bash', input: { command: 'ls' }, isError: false },
        ]),
      },
    ]);

    const content = messages[0]?.content ?? '';
    // 工具名收进 toolCalls 由折叠行呈现，正文里不再重复一份（否则折叠形同虚设）。
    expect(content).not.toContain('工具：');
    expect(messages[0]?.toolCalls?.map((call) => call.toolName)).toEqual(['run_code', 'bash']);
  });

  it('正文为空、只剩普通工具的消息不能被丢弃', () => {
    const messages = normalizeMobileChatMessages([
      {
        id: 'm1',
        role: 'assistant',
        content: JSON.stringify({
          type: 'assistant_trace',
          payload: {
            text: '',
            toolCalls: [{ toolCallId: 'c1', toolName: 'bash', input: { command: 'ls' } }],
          },
        }),
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.toolCalls).toEqual([{ toolName: 'bash' }]);
  });

  it('parts 路径从 tool_call 提取工具摘要（顺序保留），tool_result 不重复计数', () => {
    const messages = normalizeMobileChatMessages([
      {
        id: 'm1',
        role: 'assistant',
        content: [
          { type: 'text', text: '先看看' },
          { type: 'tool_call', toolCallId: 'c1', toolName: 'bash', status: 'completed' },
          { type: 'tool_result', toolCallId: 'c1', toolName: 'bash', isError: false },
          {
            type: 'tool_call',
            toolCallId: 'c2',
            toolName: 'edit',
            status: 'failed',
            isError: true,
          },
        ],
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.toolCalls).toEqual([
      { toolName: 'bash', status: 'completed' },
      { toolName: 'edit', status: 'failed', isError: true },
    ]);
  });

  it('思考计数记录去重前的有效块数', () => {
    const messages = normalizeMobileChatMessages([
      {
        id: 'm1',
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '同一段' },
          { type: 'reasoning', text: '同一段' },
          { type: 'reasoning', text: '另一段' },
          { type: 'text', text: '完成' },
        ],
      },
    ]);

    expect(messages[0]?.reasoningBlocks).toEqual(['同一段', '另一段']);
    expect(messages[0]?.thoughtCount).toBe(3);
  });

  it('只有 run_code、正文为空时，消息不能被丢弃', () => {
    const messages = normalizeMobileChatMessages([
      {
        id: 'm1',
        role: 'assistant',
        content: traceOf([
          { toolCallId: 'c1', toolName: 'run_code', input: { code: 'x' }, isError: false },
        ]),
      },
    ]);

    // 正文为空但卡片有内容：整条丢掉就等于「执行了但看不到任何痕迹」。
    expect(messages).toHaveLength(1);
    expect(messages[0]?.runCodeCalls).toHaveLength(1);
  });

  it('非 run_code 的工具不会混进卡片数据', () => {
    const messages = normalizeMobileChatMessages([
      {
        id: 'm1',
        role: 'assistant',
        content: traceOf([
          { toolCallId: 'c1', toolName: 'bash', input: { command: 'ls' }, isError: false },
        ]),
      },
    ]);

    expect(messages[0]?.runCodeCalls).toBeUndefined();
  });
});
