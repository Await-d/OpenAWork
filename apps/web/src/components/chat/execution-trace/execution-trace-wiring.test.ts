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
    // 「简洁」档同样要进签名（`:b1`/`:b0` 前缀）：它与「回答完成后折叠」的
    // collapseProcess 同为 true，但空白消息整条换成零高度锚点，实测高度差一截。
    expect(source).toContain('const modeTag = `${collapseProcess');
    expect(source).toContain("hideBlankEntries ? ':b1' : ':b0'");
  });
});

describe('折叠执行过程：吸顶提问条开关已接线', () => {
  it('ChatPinnedQuestionLayer 的 enabled 取 showPinnedQuestion 且避让搜索浮层', () => {
    const source = readSource(CONVERSATION_VIEW);

    expect(source).toContain('s.showPinnedQuestion');
    expect(source).toContain('enabled={showPinnedQuestion && !chatSearch.isOpen}');
  });
});

describe('折叠执行过程：紧凑统计行已接线', () => {
  const SECTION = './execution-trace-section.tsx';

  it('折叠头消费 executionTraceCompactStats 且计数为空时回退文字摘要', () => {
    const source = readSource(SECTION);

    // ① 显示偏好必须被消费——不接就是「设置里的开关点了没反应」。
    expect(source).toContain('s.executionTraceCompactStats');
    // ② 计数桶必须走 summarizeActivityCounts（与 summarizeExecutionSegment 同一套 groupKey）。
    expect(source).toContain('summarizeActivityCounts(items)');
    // ③ 计数为空必须回退文字摘要，折叠头不允许渲染成空行。
    //    （紧凑计数先落 `compactSummary` 变量，再 `|| （minimal 档的活动标签 / 文字摘要）`；
    //    此前是 `|| summary.text` 一行写完，两者语义相同，只是多了 minimal 档的分支。）
    expect(source).toContain('formatActivityStatsText(summarizeActivityCounts(items))');
    expect(source).toContain('summarizeActivityLabel(items) : summary.text');
    expect(source).toContain('compactSummary ||');
    // ④ 形态标记供样式与测试区分。
    expect(source).toContain('data-stats=');
  });

  it('计数函数与文字摘要共用 groupKey 口径（防两套「什么算命令」漂移）', () => {
    const source = readSource('./summarize-activity-counts.ts');

    // 桶映射必须从 resolveGroupKey 派生，不得另立词表。
    expect(source).toContain("from '../tool-call/shared/group-consecutive-tools.js'");
    expect(source).toContain('resolveGroupKey(item.part.toolName');
  });

  it('消息级收敛：parts 路径在 compact 开关且非 minimal / never-collapse 档把多过程段合并', () => {
    const source = readSource(CHAT_PAGE_SECTIONS);

    // ① 合并必须由开关与档位共同门控——`never-collapse` 平铺时搬移会打乱过程与正文顺序。
    expect(source).toContain('mergeProcessSegmentsForCompactStats(rawSegments)');
    expect(source).toContain("executionTraceMode !== 'minimal'");
    expect(source).toContain("executionTraceMode !== 'never-collapse'");
    // ② 开关来自显示偏好。
    expect(source).toContain('s.executionTraceCompactStats');
  });

  it('网关 schema 覆盖 executionTraceCompactStats（漏了会静默剥除，跨设备丢设置）', () => {
    // web 不反向依赖 gateway 服务包，用路径对齐仓库根做源码级断言。
    const gatewaySource = readSource(
      '../../../../../../services/agent-gateway/src/user/user-display-preferences.ts',
    );
    expect(gatewaySource).toContain('executionTraceCompactStats: z.boolean()');
  });
});

describe('简洁档：展开体按「连续同类」再聚已接线', () => {
  const SECTION = './execution-trace-section.tsx';

  it('折叠容器只在该档切 run，并把 run 交给宿主渲染', () => {
    const source = readSource(SECTION);

    // ① 切 run 必须由 minimal 档门控——其余档仍逐项平铺，两档的观感差异来自这里。
    expect(source).toContain("mode === 'minimal' && renderRun");
    expect(source).toContain('groupProcessItemsIntoRuns(items)');
    // ② run 的渲染由宿主注入（工具卡需要整套渲染上下文）。
    expect(source).toContain('renderRun?: (run: ExecutionProcessRun) => ReactNode');
  });

  it('两条渲染路径都传 renderRun（只接一条就是「运行中正确、刷新后逐项平铺」）', () => {
    const source = readSource(CHAT_PAGE_SECTIONS);

    expect(source.match(/renderRun=/g)?.length).toBeGreaterThanOrEqual(2);
    expect(source).toContain('ThoughtRunRow');
    // 思考正文直接铺开：套 AssistantReasoningBlock 就是第三层折叠头。
    expect(source).toContain('renderText={(part) => renderReasoningRichBody(part.text, false)}');
  });

  it('思考 run 聚成一行折叠头（连续同类，不逐段各占一行）', () => {
    const source = readSource('./thought-run-row.tsx');

    expect(source).toContain('summarizeExecutionSegment(items)');
    expect(source).toContain('execution-thought-run-header');
  });

  it('简洁档不再判空白：判据收窄成「一个段都没有」', () => {
    const source = readSource('../message/blank-assistant-content.ts');

    expect(source).toContain('return segments.length === 0;');
    expect(source).toContain('return processItems.length === 0;');
  });
});
