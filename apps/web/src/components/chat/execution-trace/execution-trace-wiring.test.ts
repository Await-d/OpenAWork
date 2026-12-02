/**
 * 「折叠执行过程」四档的**接线守卫**。
 *
 * 这套功能有三处接线，每一处断掉的表现都不是「报错」，而是「某个特定场景下行为
 * 悄悄退化」——渲染测试很难覆盖全（要么要 mock 一大片 hook，要么只能测到其中一条
 * 路径）。这里用源码扫描把接线钉住，与 `sidebar-recency-parity.test.ts` 同源。
 *
 * 三条各自的现场形态：
 * 1. `ChatPageSections.tsx` 两条渲染路径都聚段 —— 只接一条就是「运行中正确、
 *    刷新后错乱」（parts 路径给流式/新消息，扁平 trace 路径给历史消息）。
 * 2. 估高缓存带 `collapseProcess` —— 不带就是「切档瞬间列表跳一下再自己纠正」。
 * 3. 吸顶提问条接 `showPinnedQuestion` —— 不接就是「设置里的开关点了没反应」。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

const CHAT_PAGE_SECTIONS = '../session/ChatPageSections.tsx';
const GROUP_LIST = '../message/chat-message-group-list.tsx';
const CONVERSATION_VIEW = '../../../pages/chat-page/conversation/ChatConversationView.tsx';

describe('折叠执行过程：渲染路径接线', () => {
  it('ChatPageSections 的两条渲染路径都聚段并渲染 ExecutionTraceSection', () => {
    const source = readSource(CHAT_PAGE_SECTIONS);

    // ① parts 路径（有序分片）—— 流式与最新消息走这里。
    expect(source).toContain('groupExecutionSegments(groupedParts)');
    // ② 扁平 trace 路径（历史消息）—— 手工构造 processItems，两条路径不可只留一条。
    expect(source).toContain('const processItems: ExecutionProcessItem[] = []');
    expect(source).toContain('processItems.length > 0');
    // ③ 两处都必须落到同一个折叠容器上，否则「刷新后」会绕开所有档位。
    expect(source.match(/<ExecutionTraceSection/g)?.length).toBeGreaterThanOrEqual(2);
    // ④ 回合态由宿主传入，缺省必须是「进行中」（流式渲染本身即回合进行中）。
    expect(source).toContain('turnActive: options?.turnActive ?? true');
  });

  it('扁平 trace 路径把正文排在工具之后（「收尾轮总结与工具卡颠倒」的根因）', () => {
    const source = readSource(CHAT_PAGE_SECTIONS);

    // trace 路径只有拼接后的正文与 toolCalls 数组，没有逐分片位置信息；
    // 唯一的顺序线索是「text 非空时它属于收尾轮，必然在工具之后」。
    // 这里不断言具体实现（缩进 / 变量名会漂），只断言「先渲染段、后渲染正文」。
    const traceBodyIndex = source.indexOf('const processItems: ExecutionProcessItem[] = []');
    expect(traceBodyIndex).toBeGreaterThan(-1);

    const afterTraceBody = source.slice(traceBodyIndex);
    const sectionIndex = afterTraceBody.indexOf('<ExecutionTraceSection');
    const textIndex = afterTraceBody.indexOf('<AssistantRichContentBody');
    expect(sectionIndex).toBeGreaterThan(-1);
    expect(textIndex).toBeGreaterThan(-1);
    // 段（含工具卡）必须先于正文块出现。
    expect(sectionIndex).toBeLessThan(textIndex);
  });
});

describe('折叠执行过程：虚拟列表估高必须带模式', () => {
  it('估高缓存按 collapseProcess 分别记账，签名带模式前缀', () => {
    const source = readSource(GROUP_LIST);

    // ① 折叠态由设置派生，且「完全不折叠」是唯一不折叠的档。
    expect(source).toContain("executionTraceMode !== 'never-collapse'");
    // ② 缓存值必须带这一维，否则切档后继续用旧估高。
    expect(source).toContain('collapseProcess: boolean; height: number');
    expect(source).toContain('cached.collapseProcess === collapseProcess');
    // ③ 签名必须区分两态，否则 `startsWith` 早退会把旧签名当作命中。
    expect(source).toContain('const modeTag = collapseProcess');
  });
});

describe('折叠执行过程：吸顶提问条开关已接线', () => {
  it('ChatPinnedQuestionLayer 的 enabled 取 showPinnedQuestion 且避让搜索浮层', () => {
    const source = readSource(CONVERSATION_VIEW);

    expect(source).toContain('s.showPinnedQuestion');
    expect(source).toContain('enabled={showPinnedQuestion && !chatSearch.isOpen}');
  });
});
