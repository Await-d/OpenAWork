/**
 * 提示词优化面板（`ChatComposerOptimize`）的真实夹具。
 *
 * 数据按网关 `PromptOptimizerImpl` 的实际产物构造：
 *   - 3 个候选，各自的 `text` 是**完整提示词**；
 *   - 候选 2/3 按 optimizer 的元提示词要求输出 **LangGPT 结构**（`## Role` / `## Skills` …），
 *     这是「一坨纯文本」问题最明显的形态；
 *   - `improvements` 是短标签（「专业术语替换」这类），不是句子。
 *
 * 三个容器同时覆盖 375 / 768 / 1280，并把面板放进一个高度受限的父容器里，
 * 复刻它真实出现的位置（composer 上方、消息区下沿）—— 这样「撑爆可视区」才测得出来。
 */
import { createRoot } from 'react-dom/client';
import type { PromptEvaluationResponse, PromptOptimizerResult } from '@openAwork/web-client';
import { ChatComposerOptimize } from '../src/components/chat/composer/ChatComposerOptimize.js';
import { ChatComposerEvaluate } from '../src/components/chat/composer/ChatComposerEvaluate.js';
import '../src/index.css';

// 与默认设置一致：carbon 主题 + 暗色模式。
document.documentElement.dataset.theme = 'carbon';
document.documentElement.dataset.mode = 'dark';

const ORIGINAL_PROMPT = '帮我写一个函数，从数据库里拿用户，要快一点，别出错';

const candidates = [
  {
    id: 'clarity',
    text: [
      '请实现一个函数，用于从数据库中按主键查询单个用户记录。要求：',
      '1. 使用参数化查询，避免 SQL 注入',
      '2. 查询失败时抛出明确错误，不返回 null',
      '3. 为查询条件字段建立索引以保证性能',
    ].join('\n'),
    improvements: ['明确查询语义', '补充安全约束', '消除歧义'],
  },
  {
    id: 'structured',
    text: [
      '## Role',
      '你是一名经验丰富的后端工程师，擅长数据库访问层设计。',
      '',
      '## Skills',
      '- 熟悉数据库索引与查询计划分析',
      '- 掌握 SQL 注入防护与参数化查询',
      '',
      '## Constraints',
      '- 必须使用参数化查询，禁止字符串拼接 SQL',
      '- 查询失败必须抛出错误，禁止返回 null 或 undefined',
      '- 不得在日志中输出用户敏感字段',
      '',
      '## Output Format',
      '返回单个 TypeScript 函数，包含 JSDoc 注释与使用示例。',
      '',
      '## Workflow',
      '1. 校验入参非空',
      '2. 执行参数化查询',
      '3. 命中不到记录时抛出 NotFoundError',
      '4. 返回强类型用户对象',
    ].join('\n'),
    improvements: ['结构化格式', '添加步骤分解', '增加输出格式约束'],
  },
  {
    id: 'comprehensive',
    text: [
      '## Role',
      '你是一名资深后端工程师，负责数据访问层的正确性与性能。',
      '',
      '## Skills',
      '- 数据库索引设计、EXPLAIN 分析',
      '- 参数化查询与 SQL 注入防护',
      '- 错误分层：可重试错误 vs 业务错误',
      '',
      '## Constraints',
      '- 必须使用参数化查询；禁止任何形式的 SQL 字符串拼接',
      '- 查询失败必须抛出明确错误，禁止静默返回空值',
      '- 禁止在日志、异常消息中输出密码、手机号等敏感字段',
      '- 单次查询不得返回全表数据，必须有明确过滤条件',
      '',
      '## Output Format',
      '返回单个 TypeScript 函数 + JSDoc + 一个调用示例；错误类型需显式声明。',
      '',
      '## Workflow',
      '1. 校验入参：主键非空、类型正确',
      '2. 构造参数化查询并执行',
      '3. 命中不到记录：抛出 NotFoundError（不要返回 null）',
      '4. 数据库异常：包装为 DataAccessError 并保留 cause',
      '5. 返回强类型用户对象',
      '',
      '## Reasoning',
      '在给出实现前，先说明你选择的索引方案以及它为什么能满足性能要求。',
    ].join('\n'),
    improvements: ['专业术语替换', '结构化格式', '约束与护栏', '思维链触发'],
  },
];

/** 真实返回形状（`PromptOptimizerResult`）；`score` 是可选的，这里模拟部分候选带分。 */
const OPTIMIZE_RESULT: PromptOptimizerResult = {
  requestId: 'req-harness-optimize',
  originalPrompt: ORIGINAL_PROMPT,
  candidates: [
    { ...candidates[0]!, score: 78 },
    { ...candidates[1]!, score: 91 },
    { ...candidates[2]!, score: 88 },
  ],
  recommended: 'structured',
  rationale: '结构化候选把角色、约束与输出格式都写明了，同时保留了原始意图，最稳定可控。',
  completedAt: Date.now(),
};

const noop = () => undefined;

/**
 * 评估夹具（`PromptEvaluationResponse`，type=`prompt-only`）。
 *
 * 维度按 agent-core `DIMENSIONS_BY_TYPE['prompt-only']` 的真实四项构造
 * （清晰度 / 具体性 / 结构化程度 / 约束完备性）——维度数量直接决定评估面板高度，
 * 用少了就测不出「面板塞不下」这件事。
 *
 * `patchPlan` 的 `oldText` 必须是**候选正文里真实存在的串**：`ChatComposerEvaluate`
 * 会用 `applyPatchPlan` 本地试算，锚点找不到就 `appliedCount === 0`，
 * 底部「应用修复到输入框」按钮根本不会渲染 —— 那样测的就不是真实形态了。
 */
const EVALUATE_SOURCE = candidates[1]!.text;

const EVALUATE_RESULT: PromptEvaluationResponse = {
  type: 'prompt-only',
  score: {
    overall: 74,
    dimensions: [
      { key: 'clarity', label: '清晰度', score: 82 },
      { key: 'specificity', label: '具体性', score: 68 },
      { key: 'structure', label: '结构化程度', score: 88 },
      { key: 'constraints', label: '约束完备性', score: 58 },
    ],
  },
  improvements: [
    '把「索引与查询计划分析」细化到可验证的技能项',
    '补充命中不到记录时的处理方式',
    '补一条禁止全表扫描的护栏',
  ],
  summary:
    '结构与角色设定清晰，约束覆盖了主要风险点；具体性与约束完备性仍是短板，建议补充可验证指标后再使用。',
  patchPlan: [
    {
      op: 'replace',
      oldText: '熟悉数据库索引与查询计划分析',
      newText: '熟悉 MySQL 索引设计与 EXPLAIN 执行计划分析',
      instruction: '把能力描述具体到可验证的技能项',
      occurrence: 1,
    },
    {
      op: 'replace',
      oldText: '禁止返回 null 或 undefined',
      newText: '禁止返回 null 或 undefined；命中不到记录时抛出 NotFoundError',
      instruction: '补充未命中记录的处理方式',
      occurrence: 1,
    },
    {
      op: 'insert',
      oldText: '',
      newText: '- 单次查询不得返回全表数据，必须有明确过滤条件\n',
      instruction: '补充全表扫描护栏',
      occurrence: 1,
    },
  ],
  stopSignals: {
    targetVsBaseline: 'improved',
    improvementHeadroom: 'low',
    overfitRisk: 'medium',
    stopRecommendation: 'stop',
    stopReasons: ['主要缺陷已被补丁覆盖'],
  },
  metadata: { model: 'gpt-4o-mini', timestamp: Date.now(), duration: 4200 },
};

type Scenario = 'candidates' | 'evaluate';

function Case({ width, scenario }: { width: number; scenario: Scenario }) {
  return (
    <section data-viewport={width} data-scenario={scenario} style={{ marginBottom: 24 }}>
      <div style={{ fontSize: 11, color: '#8e94b8', marginBottom: 6 }}>{width}px</div>
      {/*
       * 复刻真实位置：面板夹在消息区与输入框之间，可用高度有限。
       * 宿主给 `560 + 16`：面板自身上限是 `min(62vh, 560px)`，而 8px 上下 padding
       * 占掉 16px —— 只写 560 会让内容区只剩 544，面板必然被裁 16px（与实现无关）。
       * 输入框占位放在宿主**之外**：它和面板在真实 composer 里是同级兄弟，
       * 放进宿主会把「面板可用高度」再扣 56px。
       */}
      <div
        data-optimize-host="true"
        style={{
          width,
          maxWidth: '100%',
          maxHeight: 576,
          overflow: 'hidden',
          border: '1px dashed #2a3150',
          borderRadius: 10,
          padding: 8,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'flex-end',
        }}
      >
        <ChatComposerOptimize
          optimizeError={null}
          optimizeResult={OPTIMIZE_RESULT}
          optimizePopoverRef={{ current: null }}
          onClearError={noop}
          onClose={noop}
          onSelectCandidate={noop}
          {...(scenario === 'evaluate'
            ? {
                onEvaluateCandidate: noop,
                // 与 ChatComposer 同口径：结果非空即让评估面板接管正文区。
                // `evaluatingCandidateId` 必须留空 —— 有结果说明评估已结束，
                // ChatComposer 那边是 `evaluateLoading ? target : null`；
                // 传了 id 会让 footer 按钮一直停在「评估中…」，测不到「重新评估」语义。
                evaluateHasResult: true,
                onExitEvaluate: noop,
                evaluatePanel: (
                  <ChatComposerEvaluate
                    sourceText={EVALUATE_SOURCE}
                    evaluateResult={EVALUATE_RESULT}
                    evaluateLoading={false}
                    evaluateError={null}
                    onApplyPatch={noop}
                  />
                ),
              }
            : {})}
        />
      </div>
      <div
        style={{
          marginTop: 8,
          width,
          maxWidth: '100%',
          height: 56,
          borderRadius: 8,
          border: '1px solid #2a3150',
          color: '#5a6088',
          fontSize: 11,
          display: 'flex',
          alignItems: 'center',
          paddingLeft: 12,
        }}
      >
        输入框（占位）
      </div>
    </section>
  );
}

/** 场景由 URL 查询串切换：默认候选对比，`?scenario=evaluate` 为评估结果。 */
function readScenario(): Scenario {
  const scenario = new URLSearchParams(window.location.search).get('scenario');
  return scenario === 'evaluate' ? 'evaluate' : 'candidates';
}

function HarnessApp() {
  const scenario = readScenario();
  return (
    <div style={{ padding: 16, background: '#0b0e19', minHeight: '100vh' }}>
      <h1 style={{ color: '#f3f4ff', fontSize: 13, margin: '0 0 12px' }}>
        提示词优化面板 · 三视口验收{scenario === 'evaluate' ? ' · 评估结果' : ''}
      </h1>
      {[375, 768, 1280].map((width) => (
        <Case key={width} width={width} scenario={scenario} />
      ))}
    </div>
  );
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('harness 缺少 #root 挂载点');
}
createRoot(rootElement).render(<HarnessApp />);
