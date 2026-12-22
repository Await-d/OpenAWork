/**
 * team-runtime-notice · 团队运行时「失败 / 异常提示消息」的结构化解析
 *
 * 网关在 handoff 失败、规划失败、编排 LLM 调用失败等场景会往会话里写一条
 * 固定格式的 assistant 消息，例如：
 *
 *   ⚠️ PM1 规划未能完成，已停止自动重试。
 *
 *   **原因**：T005 任务标题不符合「[文件/模块路径] 动作 - 预期结果」格式
 *   **下一步**：请重新发送该需求；若仍失败，请检查团队工作目录内容与所选模型。
 *
 *   _技术详情：planning-generation-failed: …；需要用户介入_
 *
 * 直接按 markdown 渲染就是一大段文字墙（demo 里这类信息是结构化卡片）。
 * 这里把它解析成 `TeamRuntimeNotice`，交给 `TeamRuntimeNoticeCard` 渲染成
 * 「标题 + 原因 + 下一步 + 可折叠技术详情」的卡片。
 *
 * 解析必须**保守**：只有明确像运行提示的消息才会命中，普通助手回复原样走
 * markdown，避免把用户正常对话卡片化。
 */

import { getRoleLayerIdentity } from '../../runtime/data/role-layer-identity.js';
import { humanizeTeamFailureReason } from './team-current-state.js';

export type TeamRuntimeNoticeTone = 'warning' | 'danger' | 'info';

export interface TeamRuntimeNotice {
  tone: TeamRuntimeNoticeTone;
  /** 首行标题（去掉 emoji 前缀），如「PM1 规划未能完成，已停止自动重试。」 */
  title: string;
  /** 原因（已还原成面向用户的文案）。 */
  reason: string | null;
  /** 下一步建议。 */
  nextStep: string | null;
  /** 补充提示（💡 行 / 涉及模型 / 上游返回等）。 */
  hint: string | null;
  /** 技术详情（默认折叠展示）。 */
  technicalDetail: string | null;
}

type NoticeSection = 'reason' | 'next' | 'hint' | 'technical';

const NOTICE_LEADING_EMOJI = /^(?:⚠️|⚠|❌|⛔|🚨)\s*/u;
const DANGER_LEADING_EMOJI = /^(?:❌|⛔|🚨)/u;
const LAYER_FAILURE_PATTERN = /^❌\s*(\S+?)\s*层任务执行失败\s*[:：]\s*(.*)$/su;
const FAILURE_CONTEXT_PATTERN = /失败|未能|无法|异常|错误|已停止|中断/u;
const REASON_MARKER_PATTERN = /^\*\*原因\*\*\s*[:：]/u;
const ACTION_MARKER_PATTERN = /^\*\*(?:下一步|建议)\*\*\s*[:：]/u;

const SECTION_MARKERS: ReadonlyArray<{ pattern: RegExp; section: NoticeSection }> = [
  { pattern: /^\*\*原因\*\*\s*[:：]\s*(.*)$/u, section: 'reason' },
  { pattern: /^\*\*下一步\*\*\s*[:：]\s*(.*)$/u, section: 'next' },
  { pattern: /^\*\*建议\*\*\s*[:：]\s*(.*)$/u, section: 'next' },
  { pattern: /^\*\*上游返回\*\*\s*[:：]\s*(.*)$/u, section: 'hint' },
  { pattern: /^💡\s*(.*)$/u, section: 'hint' },
  { pattern: /^_\s*技术详情\s*[:：]\s*(.*?)\s*_?$/u, section: 'technical' },
  { pattern: /^技术详情\s*[:：]\s*(.*)$/u, section: 'technical' },
  { pattern: /^_\s*涉及模型\s*[:：]\s*(.*?)\s*_?$/u, section: 'hint' },
];

function looksLikeTeamRuntimeNotice(lines: string[]): boolean {
  const firstLine = lines[0] ?? '';
  const startsWithMarker = NOTICE_LEADING_EMOJI.test(firstLine);
  const hasReasonMarker = lines.some((line) => REASON_MARKER_PATTERN.test(line.trim()));
  const hasActionMarker = lines.some((line) => ACTION_MARKER_PATTERN.test(line.trim()));

  if (!hasReasonMarker && !hasActionMarker) {
    // 只有 emoji 开头、且首行是失败 / 异常语境时才认 —— 普通带 emoji 的回复不卡片化。
    return startsWithMarker && FAILURE_CONTEXT_PATTERN.test(firstLine);
  }
  if (startsWithMarker) {
    return true;
  }
  // 无 emoji 的结构化提示（如编排 LLM 失败的 ack）：首行也要是失败 / 异常语境。
  return FAILURE_CONTEXT_PATTERN.test(firstLine);
}

/** 网关实际写的是 roleLayer key（executor / pm1 …），也兼容中文层名（执行 / 规划 …）。 */
const CHINESE_LAYER_KEY: Record<string, string> = {
  接待: 'reception',
  规划: 'pm1',
  管控: 'pm2',
  执行: 'executor',
  测试: 'tester',
  评审: 'reviewer',
};

function resolveLayerFailureTitle(rawLayer: string): string {
  const normalized = rawLayer.replace(/层$/u, '');
  const identity = getRoleLayerIdentity(CHINESE_LAYER_KEY[normalized] ?? normalized);
  return identity.label === '团队'
    ? `${normalized} 层任务执行失败`
    : `${identity.label}任务执行失败`;
}

/**
 * 解析一条团队运行时提示消息；不是提示消息时返回 null（调用方原样走 markdown）。
 */
export function parseTeamRuntimeNotice(
  content: string | null | undefined,
): TeamRuntimeNotice | null {
  const trimmed = content?.trim();
  if (!trimmed) {
    return null;
  }
  const lines = trimmed.split(/\r?\n/);
  if (!looksLikeTeamRuntimeNotice(lines)) {
    return null;
  }

  const firstLine = (lines[0] ?? '').trim();
  const tone: TeamRuntimeNoticeTone = DANGER_LEADING_EMOJI.test(firstLine) ? 'danger' : 'warning';

  const layerMatch = LAYER_FAILURE_PATTERN.exec(firstLine);
  let title: string;
  let initialReason: string | null = null;
  let bodyLines: string[];

  if (layerMatch) {
    const rawLayer = layerMatch[1] ?? '';
    title = resolveLayerFailureTitle(rawLayer);
    initialReason = layerMatch[2]?.trim() || null;
    bodyLines = lines.slice(1);
  } else {
    title = firstLine.replace(NOTICE_LEADING_EMOJI, '').trim() || '团队运行提示';
    bodyLines = lines.slice(1);
  }

  const buckets: Record<NoticeSection, string[]> = {
    reason: [],
    next: [],
    hint: [],
    technical: [],
  };
  if (initialReason) {
    buckets.reason.push(initialReason);
  }

  let current: NoticeSection | null = null;
  for (const rawLine of bodyLines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const marker = SECTION_MARKERS.find((candidate) => candidate.pattern.test(line));
    if (marker) {
      current = marker.section;
      const value = marker.pattern.exec(line)?.[1]?.trim() ?? '';
      if (value.length > 0) {
        buckets[current].push(value);
      }
      continue;
    }
    if (current) {
      buckets[current].push(line);
    } else {
      buckets.hint.push(line);
    }
  }

  const join = (items: string[]): string | null => {
    const joined = items.join('\n').trim();
    return joined.length > 0 ? joined : null;
  };

  return {
    tone,
    title,
    reason: humanizeTeamFailureReason(join(buckets.reason)),
    nextStep: join(buckets.next),
    hint: join(buckets.hint),
    technicalDetail: join(buckets.technical),
  };
}
