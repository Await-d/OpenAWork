import { z } from 'zod';

export interface PromptOptimizerOptions {
  originalPrompt: string;
  context?: string;
  targetAudience?: string;
  candidateCount?: number;
}

export interface PromptCandidate {
  id: string;
  text: string;
  improvements: string[];
  score?: number;
}

export interface PromptOptimizerResult {
  requestId: string;
  originalPrompt: string;
  candidates: PromptCandidate[];
  recommended: string;
  rationale: string;
  completedAt: number;
}

export interface PromptOptimizer {
  optimize(options: PromptOptimizerOptions): Promise<PromptOptimizerResult>;
}

export type PromptOptimizerErrorKind = 'invalid_response' | 'upstream_unavailable';

export class PromptOptimizerError extends Error {
  readonly kind: PromptOptimizerErrorKind;
  readonly retryable: boolean;
  override readonly cause?: unknown;

  constructor(input: {
    cause?: unknown;
    kind: PromptOptimizerErrorKind;
    message: string;
    retryable: boolean;
  }) {
    super(input.message);
    this.name = 'PromptOptimizerError';
    this.kind = input.kind;
    this.retryable = input.retryable;
    this.cause = input.cause;
  }
}

/**
 * 失败时回传的原始输出摘要上限。仅用于服务端日志排查，不进入响应体——
 * 模型输出可能含用户提示词原文，不该随错误文案一起下发到客户端。
 */
const RAW_PREVIEW_MAX_CHARS = 400;

function previewRawOutput(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/gu, ' ');
  return collapsed.length > RAW_PREVIEW_MAX_CHARS
    ? `${collapsed.slice(0, RAW_PREVIEW_MAX_CHARS)}…`
    : collapsed;
}

export class PromptOptimizerResultParseError extends PromptOptimizerError {
  readonly rawPreview?: string;

  constructor(cause?: unknown, rawOutput?: string) {
    super({
      cause,
      kind: 'invalid_response',
      // 解析失败几乎都是「这一次采样没按格式来」，重试是有意义的；
      // 与文案里的「请重试」保持一致，前端据此才显示重试入口。
      message: '模型返回结果格式无效，请重试。',
      retryable: true,
    });
    this.name = 'PromptOptimizerResultParseError';
    this.rawPreview = rawOutput === undefined ? undefined : previewRawOutput(rawOutput);
  }
}

/**
 * 输出在 JSON 结束前被截断（`maxOutputTokens` 用尽）。
 *
 * 必须与「格式无效」分开：前者的处理方式是减少候选数量 / 换更长输出的模型，
 * 后者是重试；把截断报成「格式无效」会让用户反复重试同一个必然失败的请求。
 */
export class PromptOptimizerResultTruncatedError extends PromptOptimizerError {
  readonly rawPreview?: string;

  constructor(cause?: unknown, rawOutput?: string) {
    super({
      cause,
      kind: 'invalid_response',
      message: '模型输出在 JSON 结束前被截断，请减少候选数量或更换输出上限更高的模型后重试。',
      retryable: true,
    });
    this.name = 'PromptOptimizerResultTruncatedError';
    this.rawPreview = rawOutput === undefined ? undefined : previewRawOutput(rawOutput);
  }
}

export class PromptOptimizerUpstreamError extends PromptOptimizerError {
  constructor(cause?: unknown) {
    super({
      cause,
      kind: 'upstream_unavailable',
      message: '上游模型暂时不可用，请稍后重试。',
      retryable: true,
    });
    this.name = 'PromptOptimizerUpstreamError';
  }
}

const optionalNonEmptyStringSchema = z.preprocess((value) => {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}, z.string().trim().min(1).optional());

const promptCandidatePayloadSchema = z.object({
  id: optionalNonEmptyStringSchema,
  text: z.string().trim().min(1),
  improvements: z.array(z.string().trim().min(1)).optional().default([]),
  score: z.number().finite().optional(),
});

const promptOptimizerPayloadSchema = z.object({
  candidates: z.array(promptCandidatePayloadSchema).min(1),
  recommended: optionalNonEmptyStringSchema,
  rationale: z.string().trim().optional().default(''),
});

export function extractJsonCodeBlocks(raw: string): string[] {
  const matches = raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu);
  return Array.from(matches, (match) => match[1]?.trim() ?? '').filter((value) => value.length > 0);
}

/** 去掉最外层的 markdown 代码围栏（```json … ```），没有围栏时原样返回。 */
function stripOuterCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```[\w-]*\s*\n?([\s\S]*?)\n?```$/u.exec(trimmed);
  return (fenced?.[1] ?? trimmed).trim();
}

/** 纯文本降级的最小长度：挡掉 `ok` / `not-json-response` 这类无意义的短回包。 */
const PLAIN_TEXT_FALLBACK_MIN_CHARS = 24;

/**
 * 模型明确表示「做不到」时的开头语。这类回包必须报错，
 * 绝不能降级成候选——把「抱歉，我无法完成」当成优化结果填进输入框是数据事故。
 */
const REFUSAL_PREFIX_PATTERN =
  /^(?:抱歉|对不起|很抱歉|实在抱歉|无法|我不能|我无法|我这边无法|sorry\b|i\s*(?:'m|am)\s*(?:sorry|unable)|i\s*(?:can\s*not|can't|cannot)|unable\s+to)/iu;

/** 以 `{` / `[` 开头说明这是一个（可能残缺的）JSON 载荷，不能当提示词正文用。 */
function looksLikeJsonPayload(text: string): boolean {
  return text.startsWith('{') || text.startsWith('[');
}

/** 是否是一个在闭合前就被截断的 JSON 载荷（有开头、没有配平的结束）。 */
function looksLikeTruncatedJson(raw: string): boolean {
  const trimmed = raw.trim();
  if (!looksLikeJsonPayload(trimmed)) {
    return false;
  }
  return extractBalancedJsonObjects(trimmed).length === 0;
}

/**
 * 纯文本降级：模型直接吐出优化后的提示词（而不是 JSON）时，把它当作单候选。
 *
 * 这是「优化提示词」最该保住的场景——用户要的就是那段文本，
 * 因为没套 JSON 外壳就整段丢掉是最差的结果。三条排除不可放宽：
 * 太短、拒绝语、JSON 载荷（结构问题不能靠降级掩盖）。
 */
function toPlainTextFallbackPayload(raw: string): string | null {
  const text = stripOuterCodeFence(raw);
  if (text.length < PLAIN_TEXT_FALLBACK_MIN_CHARS) {
    return null;
  }
  if (REFUSAL_PREFIX_PATTERN.test(text)) {
    return null;
  }
  if (looksLikeJsonPayload(text)) {
    return null;
  }
  return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 各模型对「候选正文」的字段命名不统一，这些别名按优先级尝试。 */
const CANDIDATE_TEXT_ALIASES = [
  'text',
  'content',
  'prompt',
  'optimized',
  'optimizedPrompt',
  'optimized_prompt',
  'improvedPrompt',
  'improved_prompt',
] as const;

/** 候选数组可能被命名为这些键。 */
const CANDIDATE_LIST_ALIASES = ['candidates', 'versions', 'results', 'prompts', 'options'] as const;

function pickCandidateText(value: Record<string, unknown>): string | null {
  for (const alias of CANDIDATE_TEXT_ALIASES) {
    const candidate = value[alias];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return null;
}

/**
 * 把候选项归一化成 `{ text, … }`：字符串项直接包裹，缺 `text` 的用别名补齐。
 * 认不出的项原样返回，交给 zod 报错（而不是静默丢弃，丢光会变成空候选列表）。
 */
function normalizeCandidateItem(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.trim().length > 0 ? { text: value } : value;
  }
  if (!isRecord(value)) {
    return value;
  }
  if (pickCandidateText(value) === null) {
    return value;
  }
  const text = value['text'];
  if (typeof text === 'string' && text.trim().length > 0) {
    return value;
  }
  return { ...value, text: pickCandidateText(value) };
}

/**
 * 把模型的多种输出形状归一化成 schema 期望的 `{ candidates, recommended?, rationale? }`。
 *
 * 覆盖四类真实形态：顶层数组、`versions` / `results` 之类的别名数组、
 * 单候选对象（`{ optimized_prompt: … }`）、以及已经合规的对象。
 */
function normalizePayloadShape(input: unknown): unknown {
  if (Array.isArray(input)) {
    return { candidates: input.map(normalizeCandidateItem) };
  }
  if (!isRecord(input)) {
    return input;
  }
  for (const alias of CANDIDATE_LIST_ALIASES) {
    const list = input[alias];
    if (Array.isArray(list)) {
      return { ...input, candidates: list.map(normalizeCandidateItem) };
    }
  }
  // 单候选对象：把整个对象当成唯一候选，保留可能存在的 rationale。
  if (pickCandidateText(input) !== null) {
    const rationale = typeof input['rationale'] === 'string' ? input['rationale'] : undefined;
    return {
      candidates: [normalizeCandidateItem(input)],
      ...(rationale === undefined ? {} : { rationale }),
    };
  }
  return input;
}

export function extractBalancedJsonObjects(raw: string): string[] {
  const payloads: string[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaping = false;

  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === undefined) {
      continue;
    }

    if (start === -1) {
      if (char === '{') {
        start = index;
        depth = 1;
      }
      continue;
    }

    if (inString) {
      if (escaping) {
        escaping = false;
        continue;
      }
      if (char === '\\') {
        escaping = true;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '{') {
      depth += 1;
      continue;
    }

    if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        payloads.push(raw.slice(start, index + 1));
        start = -1;
      }
    }
  }

  return payloads;
}

function normalizeCandidateId(
  rawId: string | undefined,
  index: number,
  seenIds: Set<string>,
): string {
  const baseId = rawId?.trim() || `candidate-${index + 1}`;
  let nextId = baseId;
  let suffix = 2;
  while (seenIds.has(nextId)) {
    nextId = `${baseId}-${suffix}`;
    suffix += 1;
  }
  seenIds.add(nextId);
  return nextId;
}

/**
 * 整段就是一个 JSON 值时的快速通道。
 *
 * `extractBalancedJsonObjects` 只认 `{` 开头的对象，遇到**顶层数组**
 * （`[{…}, {…}]`）会从第一个内层 `{` 开始切，于是只能拿到第一个候选、
 * 后面的项被静默丢掉。所以先整段试解析一次，失败再退回逐片段扫描。
 */
function tryParseWholePayload(raw: string): { parsed: true; value: unknown } | { parsed: false } {
  const trimmed = raw.trim();
  if (!looksLikeJsonPayload(trimmed)) {
    return { parsed: false };
  }
  try {
    return { parsed: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { parsed: false };
  }
}

function parsePromptOptimizerPayload(raw: string): z.infer<typeof promptOptimizerPayloadSchema> {
  let lastError: unknown = undefined;

  const whole = tryParseWholePayload(raw);
  if (whole.parsed) {
    const parsedWhole = promptOptimizerPayloadSchema.safeParse(normalizePayloadShape(whole.value));
    if (parsedWhole.success) {
      return parsedWhole.data;
    }
    lastError = parsedWhole.error;
  }

  const payloadCandidates = [...extractJsonCodeBlocks(raw), ...extractBalancedJsonObjects(raw)];
  for (const payload of payloadCandidates) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(payload) as unknown;
    } catch (error) {
      lastError = error;
      continue;
    }
    const parsedPayload = promptOptimizerPayloadSchema.safeParse(normalizePayloadShape(parsedJson));
    if (parsedPayload.success) {
      return parsedPayload.data;
    }
    lastError = parsedPayload.error;
  }

  // 截断优先于降级判定：截断的 JSON 残片既不能解析、也不能当提示词正文。
  if (looksLikeTruncatedJson(raw)) {
    throw new PromptOptimizerResultTruncatedError(lastError, raw);
  }

  const fallbackText = toPlainTextFallbackPayload(raw);
  if (fallbackText !== null) {
    return { candidates: [{ text: fallbackText, improvements: [] }], rationale: '' };
  }

  throw new PromptOptimizerResultParseError(lastError, raw);
}

export class PromptOptimizerImpl implements PromptOptimizer {
  private callLLM: (prompt: string) => Promise<string>;

  constructor(callLLM: (prompt: string) => Promise<string>) {
    this.callLLM = callLLM;
  }

  async optimize(options: PromptOptimizerOptions): Promise<PromptOptimizerResult> {
    const count = Math.min(Math.max(options.candidateCount ?? 3, 1), 5);
    const systemCtx = options.context ? `\nOptimization context: ${options.context}` : '';
    const audience = options.targetAudience ? `\nTarget audience: ${options.targetAudience}` : '';
    const metaPrompt = [
      `You are an expert prompt engineer specializing in optimizing prompts for large language models. Your task is to generate ${count} improved versions of the given prompt by applying the following optimization dimensions:`,
      ``,
      `## Optimization Dimensions`,
      `1. **Specificity & Clarity**: Eliminate ambiguity. Replace vague words with precise, measurable instructions. Clearly articulate the desired outcome.`,
      `2. **Professional Terminology**: Convert colloquial or informal expressions into domain-specific professional terms. Use industry-standard vocabulary that LLMs understand precisely.`,
      `3. **Structured Format**: Apply structured prompt patterns (similar to LangGPT). When appropriate, organize the prompt with clear sections: Role/角色, Skills/技能, Constraints/约束, Output Format/输出格式, Workflow/工作流程.`,
      `4. **Task Decomposition**: Break complex requests into sequential steps or subtasks. Use numbered steps or bullet points for clarity.`,
      `5. **Constraints & Guardrails**: Add explicit constraints (what NOT to do), output format requirements, and quality criteria.`,
      `6. **Chain-of-Thought Triggering**: When the task involves reasoning, analysis, or multi-step logic, add "think step-by-step" or "reason through this systematically" cues.`,
      ``,
      `## Optimization Strategy`,
      `- Candidate 1: Focus on **clarity + professional terminology** — make the prompt precise and domain-appropriate while keeping its original intent.`,
      `- Candidate 2: Focus on **structured format + task decomposition** — restructure the prompt with clear sections and step-by-step instructions.`,
      `- Candidate 3 (if count ≥ 3): Apply **all dimensions** comprehensively — the most thorough optimization combining clarity, structure, constraints, and reasoning cues.`,
      `- Additional candidates: Vary the balance of dimensions to offer alternative optimization styles.`,
      ``,
      `## Rules`,
      `- Preserve the user's original intent completely. Do NOT change what the user is asking for.`,
      `- The optimized prompt should be in the SAME language as the original (Chinese→Chinese, English→English, etc.).`,
      `- Each candidate must include a list of specific improvements made (the "improvements" array).`,
      `- improvements should be short descriptive labels like "专业术语替换", "添加步骤分解", "增加输出格式约束", "消除歧义", etc.`,
      `- Return ONLY one JSON object. No prose, no explanations, no markdown code fences, nothing before or after the JSON.`,
      `- The JSON must be complete and valid: close every string, array and object.`,
      systemCtx,
      audience,
      ``,
      `## Output Format`,
      `Return a JSON object with keys:`,
      `- candidates: array of { id: string, text: string, improvements: string[] }`,
      `- recommended: id of the best candidate (the one that most effectively improves the prompt while preserving intent)`,
      `- rationale: one sentence explaining why the recommended candidate is best`,
      ``,
      `## Original Prompt to Optimize`,
      `${options.originalPrompt}`,
    ].join('\n');

    let raw: string;
    try {
      raw = await this.callLLM(metaPrompt);
    } catch (error) {
      throw new PromptOptimizerUpstreamError(error);
    }

    const parsed = parsePromptOptimizerPayload(raw);
    const seenIds = new Set<string>();
    const candidates = parsed.candidates.map((candidate, index) => ({
      ...candidate,
      id: normalizeCandidateId(candidate.id, index, seenIds),
      improvements: candidate.improvements,
    }));
    const firstCandidate = candidates[0];
    if (!firstCandidate) {
      throw new PromptOptimizerResultParseError();
    }
    const recommended =
      candidates.find((candidate) => candidate.id === parsed.recommended)?.id ?? firstCandidate.id;

    return {
      requestId: crypto.randomUUID(),
      originalPrompt: options.originalPrompt,
      candidates,
      recommended,
      rationale: parsed.rationale,
      completedAt: Date.now(),
    };
  }
}
