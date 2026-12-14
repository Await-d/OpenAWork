import type { ExtractedMemoryCandidate, MemoryType } from './types.js';

interface ExtractionPattern {
  pattern: RegExp;
  type: MemoryType;
  keyExtractor: (match: RegExpMatchArray) => string;
  valueExtractor: (match: RegExpMatchArray) => string;
  confidence: number;
}

const EXTRACTION_PATTERNS: ExtractionPattern[] = [
  {
    pattern:
      /(?:我(?:的)?(?:偏好|喜欢|习惯|倾向于|总是|一般|通常|首选)(?:是|用|使用)?)\s*[:：]?\s*(.+)/gi,
    type: 'preference',
    keyExtractor: (_match) => 'user_preference',
    valueExtractor: (match) => match[1]?.trim() ?? '',
    confidence: 0.6,
  },
  {
    pattern: /(?:(?:请)?(?:记住|记得|注意|以后|永远|始终|不要|禁止|避免|务必))\s*[:：]?\s*(.+)/gi,
    type: 'instruction',
    keyExtractor: (_match) => 'user_instruction',
    valueExtractor: (match) => match[1]?.trim() ?? '',
    confidence: 0.5,
  },
  {
    pattern: /(?:我(?:的)?名(?:字|称)(?:是|叫))\s*[:：]?\s*(\S+)/gi,
    type: 'fact',
    keyExtractor: (_match) => 'user_name',
    valueExtractor: (match) => match[1]?.trim() ?? '',
    confidence: 0.8,
  },
  {
    pattern: /(?:我(?:在|的公司是))\s*[:：]?\s*(\S+)\s*(?:工作|公司|上班)/gi,
    type: 'fact',
    keyExtractor: (_match) => 'company',
    valueExtractor: (match) => match[1]?.trim() ?? '',
    confidence: 0.7,
  },
  {
    pattern: /(?:这个项目(?:叫|名称是|叫做))\s*[:：]?\s*(.+)/gi,
    type: 'project_context',
    keyExtractor: (_match) => 'project_name',
    valueExtractor: (match) => match[1]?.trim() ?? '',
    confidence: 0.7,
  },
  {
    pattern: /(?:(?:I |my )(?:prefer|like|always use|usually|tend to))\s*[:：]?\s*(.+)/gi,
    type: 'preference',
    keyExtractor: (_match) => 'user_preference',
    valueExtractor: (match) => match[1]?.trim() ?? '',
    confidence: 0.6,
  },
  {
    pattern: /(?:(?:always|never|don't|do not|please remember|remember that))\s+(.+)/gi,
    type: 'instruction',
    keyExtractor: (_match) => 'user_instruction',
    valueExtractor: (match) => match[0]?.trim() ?? '',
    confidence: 0.5,
  },
  {
    pattern: /(?:my name is)\s+(\S+)/gi,
    type: 'fact',
    keyExtractor: (_match) => 'user_name',
    valueExtractor: (match) => match[1]?.trim() ?? '',
    confidence: 0.8,
  },
];

/**
 * 同 pattern 的多条候选需要各自不同的 key 才能共存于正式记忆表，因此保留历史后缀语义
 * （首条无后缀、后续 `_N`）。
 *
 * 注意：**去重不能依赖 key**——后缀由「本 pattern 内第几个匹配」决定，同一句话在不同
 * 轮次里只要前后多/少一条匹配就会在 `user_instruction` 与 `user_instruction_1` 之间漂移。
 * 内容级去重统一在 `createMemoryProposal` 里按 type + 规范化 value 判定。
 */
function makeKeyUnique(baseKey: string, index: number): string {
  return index === 0 ? baseKey : `${baseKey}_${index}`;
}

const MIN_VALUE_LENGTH = 2;
const MAX_VALUE_LENGTH = 500;

/**
 * 候选值收口。
 *
 * `(.+)` 抓到的是「触发词之后的整段文字」，很容易把一段粘贴内容、代码块或纯符号当成
 * 一条记忆。这里只做低风险的硬性过滤：单行、长度在区间内、含至少一个文字/数字字符。
 * 语义层面的「值不值得问」仍由 `shouldAskForMemoryConfirmation` 负责。
 */
function normalizeExtractedValue(raw: string): string | null {
  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? '';
  if (firstLine.length < MIN_VALUE_LENGTH || firstLine.length > MAX_VALUE_LENGTH) {
    return null;
  }
  if (!/[\p{L}\p{N}]/u.test(firstLine)) {
    return null;
  }
  return firstLine;
}

export function extractMemoriesFromText(text: string): ExtractedMemoryCandidate[] {
  if (!text || text.trim().length === 0) {
    return [];
  }

  const candidates: ExtractedMemoryCandidate[] = [];
  const seenValues = new Set<string>();

  for (const pattern of EXTRACTION_PATTERNS) {
    const regex = new RegExp(pattern.pattern.source, pattern.pattern.flags);
    let match: RegExpExecArray | null;
    let matchIndex = 0;

    while ((match = regex.exec(text)) !== null) {
      const value = normalizeExtractedValue(pattern.valueExtractor(match));
      if (value === null) {
        continue;
      }

      const normalizedValue = value.toLowerCase().trim();
      if (seenValues.has(normalizedValue)) {
        continue;
      }
      seenValues.add(normalizedValue);

      candidates.push({
        type: pattern.type,
        key: makeKeyUnique(pattern.keyExtractor(match), matchIndex),
        value,
        confidence: pattern.confidence,
      });
      matchIndex += 1;
    }
  }

  return candidates;
}
