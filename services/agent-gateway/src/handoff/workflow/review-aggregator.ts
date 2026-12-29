/**
 * 260516-team-phase-d · T-05 / T-06 / T-07
 *
 * Review 聚合器：收集 e/f/g 回写结果 → 触发双重 review → 生成 report → 失败分流。
 *
 * 触发时机：watcher 检测到某个 d 层 handoff 的所有子 handoff 都到达终态时调用。
 *
 * 双重 review：
 *   1. Spec Review：对照 spec 检查实现是否覆盖所有验收场景
 *   2. Quality Review：检查代码质量 / 宪法合规 / 风险点
 *
 * 失败分流（D29 B3）：
 *   - 实现型失败（代码 bug / 测试不过）→ 重派给 e/f/g
 *   - 规划型失败（需求理解错误 / 架构不合理）→ 退回 c
 *   - escalation_round ≥ 2 → 升级给用户
 */

import { randomUUID } from 'node:crypto';
import { sqliteAll, sqliteGet, sqliteRun } from '../../infra/db.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../../infra/sqlite-batch.js';
import { type HandoffRecord } from '../store/handoff-store.js';
import { publishTeamEvent } from '../bus/team-events-bus.js';
import { deriveQualityReviewDisposition } from '../../team/team-failure-policy.js';
import {
  extractFailedItemIds,
  inferReviewVerdictFromText,
  getResultProtocol,
  resolveSubmitProtocolMode,
  SUBMIT_EXECUTION_RESULT_PROTOCOL,
  SUBMIT_REVIEW_REPORT_PROTOCOL,
} from '../capability/completion-protocol-contract.js';
import { normalizeReviewOutput } from './review-output-normalization.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { executionVerificationCoverage } from '../capability/execution-verification.js';
import { writeTeamArtifactWorkspaceFile } from '../runner/artifact-workspace-files.js';

export interface ReviewInput {
  userId: string;
  pm2HandoffId: string;
  pm2SessionId: string;
  childHandoffs: HandoffRecord[];
  specContent: string;
  constitutionBody: string;
  callLlm: (system: string, user: string) => Promise<string>;
}

export const SPEC_REVIEW_SYSTEM_PROMPT = `你是 Spec Review 审查员。你的职责是逐项检查验收场景的覆盖情况。

**判定规则（严格遵守）**：
1. verified只证明引用工具实际执行成功，不代表验收正确；必须核对命令/读取内容是否覆盖对应场景，echo、无关命令、读取文件本身不能证明测试通过（纯文档任务除外：以本轮成功且未截断的 read 内容是否覆盖文档验收为准，不要求运行测试或提供测试输出）。
2. 先从 <spec> 中提取所有验收场景（Given/When/Then、验收条件、AC-xxx 编号等）
3. 对每个验收场景，在 <implementation-results> 中查找对应的实现证据；自报文字或无关执行记录不是覆盖证据
4. 找不到有效覆盖证据时输出 ISSUE，不得仅因提供摘要或verified=true而PASS
5. 禁止因为以下原因输出 ISSUE：
   - 代码风格、命名偏好、注释质量
   - spec 中未声明的额外要求
   - 推测性的潜在问题（没有实际证据证明未覆盖）
   - 实现方式与预期不同但功能等价的情况

**输出要求（优先结构化）**：
每行一条，只输出以下两种格式之一：
PASS
ISSUE: [具体验收场景编号或描述] — [简述在实现结果中未找到的证据]

如果所有验收场景都已覆盖，只输出一行 PASS。
如果有未覆盖的场景，输出对应的 ISSUE 行，不要输出 PASS。
如果不便使用上述格式，可以用一两句简短总结明确说明是否通过及具体问题。`;

export const QUALITY_REVIEW_SYSTEM_PROMPT = `你是 Quality Review 审查员。你的职责是按以下 checklist 逐项检查代码质量。

**检查维度（逐项评估）**：
1. 功能正确性：实现结果是否完成了任务描述中的功能
2. 错误处理：是否有明显的未处理异常或错误路径
3. 安全性：是否有硬编码密钥、SQL 注入、未验证的用户输入等安全问题
4. 宪法合规：实现是否违反 <constitution> 中的"禁止"条款

**判定规则（严格遵守）**：
1. 只有发现实际证据表明存在问题时，才输出 ISSUE
2. 禁止因为以下原因输出 ISSUE：
   - 代码风格、命名偏好、缩进格式
   - "可以做得更好"的改进建议（不是问题）
   - 推测性的潜在问题（没有实际证据）
   - spec 中未要求的质量标准
3. 如果 constitution 为空或没有明确的禁止条款，不要以"宪法合规"为由输出 ISSUE

**输出要求（优先结构化）**：
每行一条，只输出以下两种格式之一：
PASS
ISSUE: [检查维度] — [具体问题描述，包含文件位置]

如果所有检查维度都通过，只输出一行 PASS。
如果有实际问题，输出对应的 ISSUE 行，不要输出 PASS。
如果不便使用上述格式，可以用一两句简短总结明确说明是否通过及具体问题。`;

export interface ReviewReport {
  specReviewPassed: boolean;
  qualityReviewPassed: boolean;
  specIssues: string[];
  qualityIssues: string[];
  overallVerdict:
    'pass' | 'implementation-failure' | 'planning-failure' | 'execution-protocol-failure';
  reportMarkdown: string;
  verificationCoverage?: { verified: number; total: number };
  /**
   * 本次判定是否真正跑过 Spec/Quality 语义 LLM 审查。
   * - false：前置检查/结构化 checklist 已判定失败（没有经过语义审查）；
   * - true：至少执行了 Spec/Quality Review 语义审查。
   * 质量评审的自动修正轮次只统计 true 的失败，避免实现层重派/运行恢复重试
   * 消耗规划评审的升级额度。
   */
  reviewLlmRan: boolean;
}

interface ReviewReadinessResult {
  passed: boolean;
  issues: string[];
  taskOverview: string;
  childResults: string;
  verificationCoverage: { verified: number; total: number };
  /**
   * 当存在 failed/cancelled 子任务时，ready 不会 pass，但 verdict 应该是
   * `implementation-failure`（执行层任务本身失败）而非
   * `execution-protocol-failure`（交付协议未完成）。
   */
  hasFailedChildren: boolean;
  /** checklist/items 中机器判定的失败项（跨子任务） */
  structuredFailedItems: string[];
  /** soft 兼容：子任务完成但未走 submit protocol */
  protocolDegraded: boolean;
}

export type FailureDisposition =
  | { action: 'redispatch'; reason: string }
  | { action: 'return-to-c'; reason: string }
  | { action: 'escalate-to-user'; reason: string };

// ─── 双重 Review ────────────────────────────────────────────────────────────

async function runSpecReview(input: {
  specContent: string;
  taskOverview: string;
  childResults: string;
  callLlm: ReviewInput['callLlm'];
}): Promise<{ passed: boolean; issues: string[] }> {
  const user = `<spec>\n${input.specContent}\n</spec>\n\n<task-overview>\n${input.taskOverview}\n</task-overview>\n\n<implementation-results>\n${input.childResults}\n</implementation-results>`;
  const result = await input.callLlm(SPEC_REVIEW_SYSTEM_PROMPT, user);
  return normalizeReviewOutput(result, inferReviewVerdictFromText);
}

async function runQualityReview(input: {
  constitutionBody: string;
  taskOverview: string;
  childResults: string;
  callLlm: ReviewInput['callLlm'];
}): Promise<{ passed: boolean; issues: string[] }> {
  const user = `<constitution>\n${input.constitutionBody}\n</constitution>\n\n<task-overview>\n${input.taskOverview}\n</task-overview>\n\n<implementation-results>\n${input.childResults}\n</implementation-results>`;
  const result = await input.callLlm(QUALITY_REVIEW_SYSTEM_PROMPT, user);
  return normalizeReviewOutput(result, inferReviewVerdictFromText);
}

// ─── Report 生成 ────────────────────────────────────────────────────────────

function generateReportMarkdown(report: Omit<ReviewReport, 'reportMarkdown'>): string {
  const verdictLabel: Record<ReviewReport['overallVerdict'], string> = {
    pass: '✅ 通过',
    'planning-failure': '❌ 规划型失败',
    'execution-protocol-failure': '❌ 执行协议失败',
    'implementation-failure': '❌ 实现型失败',
  };
  const lines: string[] = [
    '# Review Report',
    '',
    `**总体判定**：${verdictLabel[report.overallVerdict]}`,
    ...(report.verificationCoverage
      ? [
          `**执行凭证覆盖率**：${report.verificationCoverage.verified}/${report.verificationCoverage.total}（仅证明引用检查执行成功，功能正确性仍需语义评审）`,
        ]
      : []),
    '',
    '## Spec Review',
    '',
    report.specReviewPassed ? '✅ 全部验收场景已覆盖' : '❌ 存在未覆盖的验收场景：',
    ...report.specIssues.map((i) => `- ${i}`),
    '',
    '## Quality Review',
    '',
    report.qualityReviewPassed ? '✅ 代码质量和宪法合规' : '❌ 存在质量/合规问题：',
    ...report.qualityIssues.map((i) => `- ${i}`),
  ];
  return lines.join('\n');
}

// ─── 失败分流（D29 B3） ─────────────────────────────────────────────────────

export function determineFailureDisposition(input: {
  report: ReviewReport;
  escalationRound: number;
  globalEscalationRound?: number;
  /**
   * 独立的质量评审语义失败轮次（此前已失败次数）。传入时覆盖
   * escalationRound / globalEscalationRound，避免 retry_count 的任务重派轮次
   * 混入质量评审升级额度。
   */
  qualityReviewRound?: number;
}): FailureDisposition {
  const disposition = deriveQualityReviewDisposition({
    escalationRound: input.escalationRound,
    ...(input.globalEscalationRound !== undefined
      ? { globalEscalationRound: input.globalEscalationRound }
      : {}),
    ...(input.qualityReviewRound !== undefined
      ? { qualityReviewRound: input.qualityReviewRound }
      : {}),
    overallVerdict: input.report.overallVerdict,
    qualityIssues: input.report.qualityIssues,
    qualityReviewPassed: input.report.qualityReviewPassed,
    specIssues: input.report.specIssues,
    specReviewPassed: input.report.specReviewPassed,
  });
  return {
    action: disposition.action,
    reason: disposition.reason,
  };
}

// ─── 主流程 ─────────────────────────────────────────────────────────────────

export async function runReviewAggregation(input: ReviewInput): Promise<ReviewReport> {
  const readiness = buildReviewReadiness(input.childHandoffs);
  if (!readiness.passed) {
    // 区分两种失败场景：
    //   1. 子任务 state 为 failed/cancelled → implementation-failure（执行层任务本身失败）
    //   2. 子任务 state 为 completed 但缺 result_json/payload → execution-protocol-failure（交付协议未完成）
    const overallVerdict: ReviewReport['overallVerdict'] = readiness.hasFailedChildren
      ? 'implementation-failure'
      : 'execution-protocol-failure';

    const reportData: Omit<ReviewReport, 'reportMarkdown'> = {
      verificationCoverage: readiness.verificationCoverage,
      specReviewPassed: true,
      qualityReviewPassed: false,
      specIssues: [],
      qualityIssues: [
        ...readiness.issues,
        readiness.hasFailedChildren
          ? '存在子任务执行失败/取消，Quality Review 基于部分结果无法有效评审'
          : '评审前置条件未满足，已阻止空跑 Quality Review',
      ],
      overallVerdict,
      reviewLlmRan: false,
    };
    const reportMarkdown = generateReportMarkdown(reportData);
    const report: ReviewReport = { ...reportData, reportMarkdown };
    persistReviewReport({
      pm2HandoffId: input.pm2HandoffId,
      pm2SessionId: input.pm2SessionId,
      report,
      userId: input.userId,
    });
    return report;
  }

  // 机器判定优先：结构化 checklist/items 已有 fail → 直接 implementation-failure，
  // 不再依赖 LLM 重新“发现”同一批失败项。
  if (readiness.structuredFailedItems.length > 0) {
    const reportData: Omit<ReviewReport, 'reportMarkdown'> = {
      verificationCoverage: readiness.verificationCoverage,
      specReviewPassed: true,
      qualityReviewPassed: false,
      specIssues: [],
      qualityIssues: [
        `结构化 checklist 未通过：${readiness.structuredFailedItems.join('；')}`,
        ...readiness.issues.filter(
          (issue) => issue.includes('checklist') || issue.includes('failedItems'),
        ),
      ],
      overallVerdict: 'implementation-failure',
      reviewLlmRan: false,
    };
    const reportMarkdown = generateReportMarkdown(reportData);
    const report: ReviewReport = { ...reportData, reportMarkdown };
    persistReviewReport({
      pm2HandoffId: input.pm2HandoffId,
      pm2SessionId: input.pm2SessionId,
      report,
      userId: input.userId,
    });
    return report;
  }

  const taskOverview = readiness.taskOverview;
  const childResults = readiness.childResults;

  // 并行跑 spec review + quality review（仅结构化全部 pass 后做语义抽检）
  const [specResult, qualityResult] = await Promise.all([
    runSpecReview({
      specContent: input.specContent,
      taskOverview,
      childResults,
      callLlm: input.callLlm,
    }),
    runQualityReview({
      constitutionBody: input.constitutionBody,
      taskOverview,
      childResults,
      callLlm: input.callLlm,
    }),
  ]);

  // 判定总体结果
  let overallVerdict: ReviewReport['overallVerdict'] = 'pass';
  if (!specResult.passed) overallVerdict = 'planning-failure';
  else if (!qualityResult.passed) overallVerdict = 'implementation-failure';

  const qualityIssues = [
    ...qualityResult.issues,
    ...(readiness.protocolDegraded
      ? ['部分子任务未使用 submit_* 硬契约（soft 兼容 degraded）']
      : []),
  ];

  const reportData: Omit<ReviewReport, 'reportMarkdown'> = {
    verificationCoverage: readiness.verificationCoverage,
    specReviewPassed: specResult.passed,
    // protocolDegraded 不否决 pass（soft）；仅写入 qualityIssues 提示
    qualityReviewPassed: qualityResult.passed,
    specIssues: specResult.issues,
    qualityIssues,
    overallVerdict,
    reviewLlmRan: true,
  };

  const reportMarkdown = generateReportMarkdown(reportData);
  const report: ReviewReport = { ...reportData, reportMarkdown };

  persistReviewReport({
    pm2HandoffId: input.pm2HandoffId,
    pm2SessionId: input.pm2SessionId,
    report,
    userId: input.userId,
  });

  return report;
}

function persistReviewReport(input: {
  pm2HandoffId: string;
  pm2SessionId: string;
  report: ReviewReport;
  userId: string;
}): void {
  const reportArtifactId = randomUUID();
  sqliteRun(
    `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
     VALUES (?, ?, ?, 'markdown', 'Review Report', ?, 1, 'review')`,
    [reportArtifactId, input.pm2SessionId, input.userId, input.report.reportMarkdown],
  );
  writeTeamArtifactWorkspaceFile({
    sessionId: input.pm2SessionId,
    phase: 'review',
    content: input.report.reportMarkdown,
  });

  // 保留既有 result_json 字段（特别是 dispatchedHandoffIds）：PM2 自动重派
  // 依赖上一轮派发清单复用已完成子任务，评审结果写入不能把它覆盖掉。
  let existingResult: Record<string, unknown> = {};
  try {
    const current = sqliteGet<{ result_json: string | null }>(
      `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
      [input.pm2HandoffId],
    )?.result_json;
    const parsedExisting = current ? JSON.parse(current) : null;
    if (parsedExisting && typeof parsedExisting === 'object' && !Array.isArray(parsedExisting)) {
      existingResult = parsedExisting as Record<string, unknown>;
    }
  } catch {
    existingResult = {};
  }
  sqliteRun(
    `UPDATE handoff_records SET result_json = ?, updated_at = datetime('now') WHERE id = ?`,
    [
      JSON.stringify({
        ...existingResult,
        reviewReportArtifactId: reportArtifactId,
        overallVerdict: input.report.overallVerdict,
        specReviewPassed: input.report.specReviewPassed,
        qualityReviewPassed: input.report.qualityReviewPassed,
      }),
      input.pm2HandoffId,
    ],
  );

  publishTeamEvent({
    type: input.report.overallVerdict === 'pass' ? 'handoff.completed' : 'handoff.failed',
    taskId: input.pm2HandoffId,
    sessionId: input.pm2SessionId,
    layer: 'pm2',
    timestamp: Date.now(),
    payload: {
      overallVerdict: input.report.overallVerdict,
      reportArtifactId,
    },
    userId: input.userId,
  });
}

function buildReviewReadiness(childHandoffs: HandoffRecord[]): ReviewReadinessResult {
  const issues: string[] = [];
  let hasFailedChildren = false;
  const structuredFailedItems: string[] = [];
  let protocolDegraded = false;
  const mode = resolveSubmitProtocolMode();
  const taskOverviewEntries: string[] = [];
  const verificationCoverage = { verified: 0, total: 0 };

  const childResults = childHandoffs
    .map((h) => {
      const payload = isRecord(h.payload) ? h.payload : null;
      const goal = typeof payload?.['goal'] === 'string' ? payload['goal'].trim() : '';
      const taskMarkers = isRecord(payload?.['taskMarkers']) ? payload['taskMarkers'] : null;
      const taskId = typeof taskMarkers?.['taskId'] === 'string' ? taskMarkers['taskId'] : '';
      taskOverviewEntries.push(
        `- [${h.toRoleLayer}:${h.id}] taskId=${taskId || '缺失'} goal=${goal || '未命名任务'}`,
      );

      if (h.state === 'failed' || h.state === 'cancelled') {
        hasFailedChildren = true;
        const failReason = h.failureReason
          ? `（失败原因：${h.failureReason}）`
          : h.state === 'cancelled'
            ? '（任务被取消）'
            : '';
        issues.push(
          `${h.id} 子任务执行${h.state === 'cancelled' ? '被取消' : '失败'}${failReason}，无法参与质量评审`,
        );

        return [
          `[${h.toRoleLayer}:${h.id}]`,
          `任务：${goal || '未命名任务'}`,
          `任务ID：${taskId || '缺失'}`,
          `状态：${h.state}`,
          `结果：(任务${h.state === 'cancelled' ? '被取消' : '失败'})`,
        ].join('\n');
      }

      const resultFromRecord = h.resultJson;
      let resultObj: Record<string, unknown> | null = null;
      let resultJson = '';
      if (resultFromRecord !== null && resultFromRecord !== undefined) {
        if (typeof resultFromRecord === 'string') {
          resultJson = resultFromRecord;
          try {
            const parsed = JSON.parse(resultFromRecord) as unknown;
            if (isRecord(parsed)) resultObj = parsed;
          } catch {
            resultObj = null;
          }
        } else if (isRecord(resultFromRecord)) {
          resultObj = resultFromRecord;
          resultJson = JSON.stringify(resultFromRecord);
        }
      } else {
        const resultRow = sqliteGet<{ result_json: string | null }>(
          `SELECT result_json FROM handoff_records WHERE id = ?`,
          [h.id],
        );
        resultJson = resultRow?.result_json?.trim() ?? '';
        if (resultJson) {
          try {
            const parsed = JSON.parse(resultJson) as unknown;
            if (isRecord(parsed)) resultObj = parsed;
          } catch {
            resultObj = null;
          }
        }
      }

      if (!goal) {
        issues.push(`${h.id} 缺少任务标题，无法建立评审映射`);
      }
      if (!taskId) {
        issues.push(`${h.id} 缺少 taskId，无法追踪任务来源`);
      }
      if (!resultJson) {
        issues.push(
          `${h.id} 缺少执行结果 artifact/summary，Quality Review 无法取证（执行层未完成交付协议）`,
        );
      }

      const protocol = getResultProtocol(resultObj);
      const childFailedItems = extractFailedItemIds(resultObj);
      structuredFailedItems.push(...childFailedItems);
      const expectedProtocol =
        h.toRoleLayer === 'reviewer'
          ? SUBMIT_REVIEW_REPORT_PROTOCOL
          : h.toRoleLayer === 'executor'
            ? SUBMIT_EXECUTION_RESULT_PROTOCOL
            : null;
      if (expectedProtocol) {
        if (protocol !== expectedProtocol && mode === 'hard') {
          issues.push(
            `${h.id} 缺少 ${expectedProtocol} 硬契约（OPENAWORK_TEAM_REQUIRE_SUBMIT_PROTOCOL=hard）`,
          );
        } else if (protocol !== expectedProtocol) {
          protocolDegraded = true;
        }
      }

      const coverage =
        h.toRoleLayer === 'executor'
          ? executionVerificationCoverage(
              {
                userId: h.userId,
                sessionId: h.toSessionId ?? '',
                handoffId: h.id,
              },
              resultObj,
            )
          : null;
      if (coverage) {
        verificationCoverage.total += coverage.total;
        verificationCoverage.verified += coverage.verified;
      }
      if (coverage && coverage.verified === 0 && childFailedItems.length === 0) {
        issues.push(
          `${h.id} 缺少可核验执行证据（${coverage.verified}/${coverage.total}），摘要或自报verified不能作为验收通过依据`,
        );
      }

      const resultSummary =
        resultObj &&
        typeof resultObj['summary'] === 'string' &&
        resultObj['summary'].trim().length > 0
          ? resultObj['summary'].trim()
          : resultObj &&
              typeof resultObj['overallReason'] === 'string' &&
              resultObj['overallReason'].trim().length > 0
            ? resultObj['overallReason'].trim()
            : '';
      const structuredStatus =
        resultObj && typeof resultObj['status'] === 'string'
          ? `提交状态：${String(resultObj['status'])}`
          : resultObj && typeof resultObj['verdict'] === 'string'
            ? `评审结论：${String(resultObj['verdict'])}`
            : '';
      const failedItemsLine =
        childFailedItems.length > 0
          ? `失败项：${childFailedItems.join(', ')}`
          : protocol
            ? `protocol：${protocol}`
            : 'protocol：缺失(degraded)';

      return [
        `[${h.toRoleLayer}:${h.id}]`,
        `任务：${goal || '未命名任务'}`,
        `任务ID：${taskId || '缺失'}`,
        ...(structuredStatus ? [structuredStatus] : []),
        ...(resultSummary ? [`摘要：${resultSummary}`] : []),
        ...(coverage
          ? [
              `执行凭证覆盖：${coverage.verified}/${coverage.total}（仅证明引用检查执行成功，不等于功能验收）`,
            ]
          : []),
        `结果：${resultJson || '(无结果)'}`,
        failedItemsLine,
      ].join('\n');
    })
    .join('\n\n');

  return {
    passed: issues.length === 0,
    issues,
    taskOverview:
      taskOverviewEntries.length > 0 ? taskOverviewEntries.join('\n') : '- (没有可用子任务概览)',
    childResults,
    verificationCoverage,
    hasFailedChildren,
    structuredFailedItems: Array.from(new Set(structuredFailedItems)),
    protocolDegraded,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse a child handoff's `payload_json` without letting one corrupt row
 * throw the whole `children.map(...)` below. `checkAllChildrenCompleted` is
 * called on every watcher tick by `pm2-quality-review-reconciler`; an
 * unguarded `JSON.parse` on a single corrupt child payload (crash mid-write,
 * disk error, hand-edited DB) used to throw the entire mapping, which — even
 * with the per-candidate guard in `reconcilePendingPm2QualityReviews`
 * (§0.101) — left that pm2's review unable to ever aggregate (every reconcile
 * re-threw on the same row). Degrade the bad payload to null + warn instead.
 */
function parseChildPayloadJson(json: string | null | undefined): unknown {
  if (!json) {
    return null;
  }
  try {
    return JSON.parse(json);
  } catch (err) {
    logGatewayWarn(
      `[review-aggregator] 子 handoff payload_json 解析失败，降级为 null：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

/**
 * 检查某个 d 层 handoff 的所有子 handoff 是否都到达终态。
 * 由 watcher 周期性调用。
 */
export function checkAllChildrenCompleted(pm2HandoffId: string): {
  allDone: boolean;
  children: HandoffRecord[];
} {
  // 读取 d 层 handoff 的 result_json 中的 dispatchedHandoffIds
  const row = sqliteGet<{ result_json: string | null }>(
    `SELECT result_json FROM handoff_records WHERE id = ?`,
    [pm2HandoffId],
  );
  if (!row?.result_json) return { allDone: false, children: [] };

  let resultData: Record<string, unknown>;
  try {
    resultData = JSON.parse(row.result_json) as Record<string, unknown>;
  } catch (_err) {
    void _err;
    return { allDone: false, children: [] };
  }

  const childIds = resultData['dispatchedHandoffIds'] as string[] | undefined;
  if (!childIds || childIds.length === 0) {
    // 没有子任务需要等待——视为全部完成，让 quality review 能正常触发。
    // 否则 PM2 会永远卡在 running 状态（无子任务 → allDone 永远 false → 死锁）。
    return { allDone: true, children: [] };
  }

  const rowsById = new Map<
    string,
    {
      id: string;
      user_id: string;
      from_session_id: string;
      from_role_layer: string;
      to_role_layer: string;
      to_session_id: string | null;
      payload_json: string;
      result_json: string | null;
      state: string;
      claim_token: string | null;
      claimed_at: string | null;
      started_at: string | null;
      completed_at: string | null;
      failure_reason: string | null;
      retry_count: number;
      idempotency_key: string | null;
      client_request_id: string | null;
      paused: number;
      paused_at: string | null;
      paused_by_user_id: string | null;
      pause_reason: string | null;
      created_at: string;
      updated_at: string;
    }
  >();
  for (const batchIds of chunkSqliteBindValues(childIds)) {
    const rows = sqliteAll<{
      id: string;
      user_id: string;
      from_session_id: string;
      from_role_layer: string;
      to_role_layer: string;
      to_session_id: string | null;
      payload_json: string;
      result_json: string | null;
      state: string;
      claim_token: string | null;
      claimed_at: string | null;
      started_at: string | null;
      completed_at: string | null;
      failure_reason: string | null;
      retry_count: number;
      idempotency_key: string | null;
      client_request_id: string | null;
      paused: number;
      paused_at: string | null;
      paused_by_user_id: string | null;
      pause_reason: string | null;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT * FROM handoff_records WHERE id IN (${buildSqlitePlaceholders(batchIds.length)})`,
      batchIds,
    );
    for (const row of rows) {
      if (!rowsById.has(row.id)) {
        rowsById.set(row.id, row);
      }
    }
  }
  const children = childIds
    .map((childId) => rowsById.get(childId) ?? null)
    .filter(
      (
        row,
      ): row is {
        id: string;
        user_id: string;
        from_session_id: string;
        from_role_layer: string;
        to_role_layer: string;
        to_session_id: string | null;
        payload_json: string;
        result_json: string | null;
        state: string;
        claim_token: string | null;
        claimed_at: string | null;
        started_at: string | null;
        completed_at: string | null;
        failure_reason: string | null;
        retry_count: number;
        idempotency_key: string | null;
        client_request_id: string | null;
        paused: number;
        paused_at: string | null;
        paused_by_user_id: string | null;
        pause_reason: string | null;
        created_at: string;
        updated_at: string;
      } => row !== null,
    );

  const terminalStates = new Set(['completed', 'failed', 'cancelled']);
  const allDone =
    children.length === childIds.length && children.every((c) => terminalStates.has(c.state));

  // Map to HandoffRecord shape
  const mapped: HandoffRecord[] = children.map((c) => ({
    id: c.id,
    userId: c.user_id,
    fromSessionId: c.from_session_id,
    fromRoleLayer: c.from_role_layer as HandoffRecord['fromRoleLayer'],
    toRoleLayer: c.to_role_layer as HandoffRecord['toRoleLayer'],
    toSessionId: c.to_session_id,
    payload: parseChildPayloadJson(c.payload_json),
    resultJson: parseChildPayloadJson(c.result_json),
    state: c.state as HandoffRecord['state'],
    claimToken: c.claim_token,
    claimedAt: c.claimed_at,
    startedAt: c.started_at,
    completedAt: c.completed_at,
    failureReason: c.failure_reason,
    retryCount: c.retry_count,
    idempotencyKey: c.idempotency_key,
    clientRequestId: c.client_request_id ?? null,
    paused: c.paused === 1,
    pausedAt: c.paused_at,
    pausedByUserId: c.paused_by_user_id,
    pauseReason: c.pause_reason,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  }));

  return { allDone, children: mapped };
}
