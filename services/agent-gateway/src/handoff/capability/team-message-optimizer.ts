/**
 * Team 层间消息优化：只优化可读的任务上下文，不改协议字段。
 *
 * 原始 context 始终保留在 dispatch_package.context；优化稿单独写入
 * optimizedContext。模型不可用、超时、拒答或语义守恒检查失败时回退原文。
 */

import { randomUUID } from 'node:crypto';
import type { AuxiliaryModelOverride } from '../../provider/auxiliary-llm-config.js';
import { resolveAuxiliaryLlmConfig } from '../../provider/auxiliary-llm-config.js';
import { requestWorkflowLlmCompletion } from '../../routes/workflow-llm.js';

export type TeamMessageOptimizationStatus = 'optimized' | 'fallback' | 'disabled';

export interface TeamMessageOptimizationMetadata {
  status: TeamMessageOptimizationStatus;
  sourceLayer: 'pm2';
  targetLayer: 'executor' | 'reviewer';
  originalChars: number;
  optimizedChars?: number;
  requestId?: string;
  reason?: string;
}

export interface TeamMessageOptimizationResult {
  optimizedContext: string | null;
  metadata: TeamMessageOptimizationMetadata;
}

const MAX_CONTEXT_CHARS = 8000;
const OPTIMIZATION_TIMEOUT_MS = 45_000;
const REFUSAL_PATTERN =
  /^(?:抱歉|对不起|很抱歉|无法|我不能|我无法|sorry\b|i\s*(?:'m|am)\s+(?:sorry|unable)|unable\s+to)/iu;
const PATH_PATTERN = /(?:^|[\s(`[\]])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)(?=$|[\s)`\].,:;])/g;
const PROTECTED_ATOM_PATTERN =
  /`[^`\n]+`|\bT-?\d+\b|\b\d+(?:\.\d+)?%?\b|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g;
const CONSTRAINT_LINE_PATTERN = /(?:约束|禁止|不得|必须|只能|不要|must\b|must not|do not|only\b)/iu;

function extractProtectedPaths(text: string): string[] {
  return Array.from(text.matchAll(PATH_PATTERN), (match) => match[1] ?? '')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function extractProtectedAtoms(text: string): string[] {
  return Array.from(text.matchAll(PROTECTED_ATOM_PATTERN), (match) => match[0] ?? '')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function countValues(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function hasProtectedFacts(source: string, candidate: string): boolean {
  const sourceAtoms = countValues(extractProtectedAtoms(source));
  const candidateAtoms = countValues(extractProtectedAtoms(candidate));
  for (const [atom, count] of sourceAtoms) {
    if ((candidateAtoms.get(atom) ?? 0) < count) return false;
  }
  // 候选不得引入原文没有的任务编号、路径、命令字面量或数字。
  for (const [atom, count] of candidateAtoms) {
    if ((sourceAtoms.get(atom) ?? 0) < count) return false;
  }

  const protectedLines = source
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && CONSTRAINT_LINE_PATTERN.test(line));
  const candidateConstraintLines = candidate
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && CONSTRAINT_LINE_PATTERN.test(line));
  return (
    protectedLines.every((line) => candidate.includes(line)) &&
    candidateConstraintLines.every((line) => protectedLines.includes(line))
  );
}

function parseOptimizedText(raw: string): string | null {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/iu.exec(trimmed);
  const body = (fenced?.[1] ?? trimmed).trim();
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>)['text'] === 'string'
    ) {
      return ((parsed as Record<string, unknown>)['text'] as string).trim();
    }
  } catch {
    // Some compatible providers return the text directly despite the JSON contract.
  }
  return body.length > 0 ? body : null;
}

function disabledResult(
  sourceLayer: 'pm2',
  targetLayer: 'executor' | 'reviewer',
  originalChars: number,
  reason: string,
): TeamMessageOptimizationResult {
  return {
    optimizedContext: null,
    metadata: {
      status: reason === 'empty-context' ? 'disabled' : 'fallback',
      sourceLayer,
      targetLayer,
      originalChars,
      reason,
    },
  };
}

/** 优化 PM2 派发给执行/评审层的公共上下文。协议字段不经过此函数。 */
export async function optimizeTeamDispatchContext(input: {
  userId: string;
  sessionId: string;
  targetLayer: 'executor' | 'reviewer';
  context: string;
  modelOverride?: AuxiliaryModelOverride;
  signal?: AbortSignal;
}): Promise<TeamMessageOptimizationResult> {
  const sourceLayer = 'pm2' as const;
  const original = input.context.trim();
  if (original.length === 0) {
    return disabledResult(sourceLayer, input.targetLayer, 0, 'empty-context');
  }
  if (input.signal?.aborted) {
    return disabledResult(sourceLayer, input.targetLayer, original.length, 'aborted');
  }

  let llmConfig: Awaited<ReturnType<typeof resolveAuxiliaryLlmConfig>>;
  try {
    llmConfig = await resolveAuxiliaryLlmConfig(input.userId, input.modelOverride);
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return disabledResult(
      sourceLayer,
      input.targetLayer,
      original.length,
      error instanceof Error ? error.name : 'llm-config-error',
    );
  }
  if (!llmConfig) {
    return disabledResult(sourceLayer, input.targetLayer, original.length, 'no-llm-config');
  }

  const prompt = [
    '你是 Team 消息结构化器，不是提示词增强器。',
    '只允许重排、压缩已有文字和改善可读性；严禁新增、删除或改变任何事实、任务、命令、路径、编号、数字、依赖、权限、验收标准或约束。',
    '必须原样保留包含“约束、禁止、不得、必须、只能、不要、must、do not、only”的整行内容。',
    '不要添加“逐步思考”、新步骤、新 guardrail 或任何模型行为指令。',
    '只返回一个 JSON 对象：{"text":"结构化后的原文"}，不要 markdown，不要解释。',
    '',
    '<original-context>',
    original,
    '</original-context>',
  ].join('\n');

  try {
    const raw = await requestWorkflowLlmCompletion({
      apiBaseUrl: llmConfig.apiBaseUrl,
      apiKey: llmConfig.apiKey,
      model: llmConfig.model,
      ...(llmConfig.providerType ? { providerType: llmConfig.providerType } : {}),
      ...(llmConfig.upstreamProtocol ? { upstreamProtocol: llmConfig.upstreamProtocol } : {}),
      ...(llmConfig.openaiFastMode === true ? { openaiFastMode: true } : {}),
      prompt,
      temperature: 0.1,
      maxOutputTokens: 2048,
      timeoutMs: OPTIMIZATION_TIMEOUT_MS,
      signal: input.signal,
      sessionId: input.sessionId,
    });
    if (input.signal?.aborted) {
      throw new DOMException('Team message optimization aborted', 'AbortError');
    }
    const optimized = parseOptimizedText(raw);
    if (
      !optimized ||
      optimized.length > MAX_CONTEXT_CHARS ||
      REFUSAL_PATTERN.test(optimized) ||
      !hasProtectedFacts(original, optimized) ||
      extractProtectedPaths(original).some((path) => !optimized.includes(path))
    ) {
      return disabledResult(sourceLayer, input.targetLayer, original.length, 'unsafe-result');
    }
    return {
      optimizedContext: optimized,
      metadata: {
        status: 'optimized',
        sourceLayer,
        targetLayer: input.targetLayer,
        originalChars: original.length,
        optimizedChars: optimized.length,
        requestId: randomUUID(),
      },
    };
  } catch (error) {
    if (input.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      throw error;
    }
    return disabledResult(
      sourceLayer,
      input.targetLayer,
      original.length,
      error instanceof Error ? error.name : 'optimizer-error',
    );
  }
}
