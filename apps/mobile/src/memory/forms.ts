import type {
  DecideProposalInput,
  MemoryProposal,
  MemoryProposalPayload,
  MemoryScopeType,
  ProposeMemoryRuleInput,
  UpdateMemoryInput,
} from '@openAwork/web-client';
import { isValidChannelChatScopeId, MEMORY_TYPE_VALUES, type MemoryTypeValue } from './labels';

export interface MemoryFormValues {
  type: MemoryTypeValue;
  key: string;
  value: string;
  priority: string;
  confidence: string;
  enabled: boolean;
}

export type MemoryFormField = 'type' | 'key' | 'value' | 'priority' | 'confidence';
export type MemoryFormErrors = Partial<Record<MemoryFormField, string>>;

export interface ParsedMemoryForm {
  type: MemoryTypeValue;
  key: string;
  value: string;
  priority?: number;
  confidence?: number;
  enabled: boolean;
}

/** 与网关 `createMemorySchema` 对齐的创建载荷（只发送 schema 内字段）。 */
export interface MemoryCreatePayload {
  type: MemoryTypeValue;
  key: string;
  value: string;
  source: 'manual';
  priority?: number;
  confidence?: number;
}

/** 与网关 `updateMemorySchema` + 乐观并发 `expectedRevision` 对齐的更新载荷。 */
export interface MemoryUpdatePayload extends Omit<
  UpdateMemoryInput,
  'type' | 'key' | 'value' | 'enabled' | 'priority' | 'confidence'
> {
  type: MemoryTypeValue;
  key: string;
  value: string;
  enabled: boolean;
  priority?: number;
  confidence?: number;
}

export type ParsedMemoryFormResult =
  { ok: true; parsed: ParsedMemoryForm } | { ok: false; errors: MemoryFormErrors };

export type MemoryPayloadResult<TPayload> =
  { ok: true; payload: TPayload } | { ok: false; errors: MemoryFormErrors };

function isMemoryTypeValue(value: string): value is MemoryTypeValue {
  return (MEMORY_TYPE_VALUES as readonly string[]).includes(value);
}

/** 解析并校验记忆表单；字段上限与网关 schema 保持一致。 */
export function parseMemoryForm(values: MemoryFormValues): ParsedMemoryFormResult {
  const errors: MemoryFormErrors = {};

  if (!isMemoryTypeValue(values.type)) {
    errors.type = '请选择记忆类型';
  }

  const key = values.key.trim();
  if (key.length === 0) {
    errors.key = '请输入记忆键';
  } else if (key.length > 200) {
    errors.key = '记忆键不能超过 200 个字符';
  }

  const value = values.value.trim();
  if (value.length === 0) {
    errors.value = '请输入记忆内容';
  } else if (value.length > 4000) {
    errors.value = '记忆内容不能超过 4000 个字符';
  }

  let priority: number | undefined;
  const rawPriority = values.priority.trim();
  if (rawPriority.length > 0) {
    if (!/^\d+$/.test(rawPriority)) {
      errors.priority = '优先级需为 0–100 的整数';
    } else {
      const parsedPriority = Number.parseInt(rawPriority, 10);
      if (!Number.isInteger(parsedPriority) || parsedPriority < 0 || parsedPriority > 100) {
        errors.priority = '优先级需为 0–100 的整数';
      } else {
        priority = parsedPriority;
      }
    }
  }

  let confidence: number | undefined;
  const rawConfidence = values.confidence.trim();
  if (rawConfidence.length > 0) {
    const parsedConfidence = Number(rawConfidence);
    if (!Number.isFinite(parsedConfidence) || parsedConfidence < 0 || parsedConfidence > 1) {
      errors.confidence = '置信度需为 0–1 之间的数字';
    } else {
      confidence = parsedConfidence;
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    parsed: {
      type: values.type,
      key,
      value,
      ...(priority !== undefined ? { priority } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      enabled: values.enabled,
    },
  };
}

export function buildCreateMemoryPayload(
  values: MemoryFormValues,
): MemoryPayloadResult<MemoryCreatePayload> {
  const parsed = parseMemoryForm(values);
  if (!parsed.ok) return parsed;
  const { type, key, value, priority, confidence } = parsed.parsed;
  return {
    ok: true,
    payload: {
      type,
      key,
      value,
      source: 'manual',
      ...(priority !== undefined ? { priority } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
    },
  };
}

export function buildUpdateMemoryPayload(
  values: MemoryFormValues,
  expectedRevision?: number,
): MemoryPayloadResult<MemoryUpdatePayload> {
  const parsed = parseMemoryForm(values);
  if (!parsed.ok) return parsed;
  const { type, key, value, priority, confidence, enabled } = parsed.parsed;
  return {
    ok: true,
    payload: {
      type,
      key,
      value,
      enabled,
      ...(priority !== undefined ? { priority } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(expectedRevision !== undefined &&
      Number.isInteger(expectedRevision) &&
      expectedRevision > 0
        ? { expectedRevision }
        : {}),
    },
  };
}

export interface RuleFormValues {
  scopeType: MemoryScopeType;
  scopeId: string;
  name: string;
  body: string;
}

export type RuleFormField = 'scopeId' | 'name' | 'body';
export type RuleFormErrors = Partial<Record<RuleFormField, string>>;

export type RulePayloadResult =
  { ok: true; payload: ProposeMemoryRuleInput } | { ok: false; errors: RuleFormErrors };

/** 构造规则提议载荷（与 `memoryRuleDraftSchema` / `ProposeMemoryRuleInput` 对齐）。 */
export function buildRuleProposalPayload(
  values: RuleFormValues,
  ownerId: string | null,
  expectedRevision = 0,
): RulePayloadResult {
  const errors: RuleFormErrors = {};

  const scopeId = values.scopeType === 'user' ? (ownerId ?? '').trim() : values.scopeId.trim();
  if (scopeId.length === 0) {
    errors.scopeId =
      values.scopeType === 'user'
        ? '无法从登录令牌解析当前账号标识，请重新登录后再提交个人规则'
        : '请输入作用域标识';
  } else if (scopeId.length > 500) {
    errors.scopeId = '作用域标识不能超过 500 个字符';
  } else if (values.scopeType === 'channel_chat' && !isValidChannelChatScopeId(scopeId)) {
    errors.scopeId =
      '渠道对话作用域标识需形如 channel:<渠道ID>:chat:<会话ID>，例如 channel:telegram:chat:123';
  }

  const name = values.name.trim();
  if (name.length === 0) {
    errors.name = '请输入规则名称';
  } else if (name.length > 200) {
    errors.name = '规则名称不能超过 200 个字符';
  }

  const body = values.body.trim();
  if (body.length === 0) {
    errors.body = '请输入规则正文';
  } else if (body.length > 8000) {
    errors.body = '规则正文不能超过 8000 个字符';
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    payload: {
      scope: { type: values.scopeType, id: scopeId },
      name,
      body,
      ...(Number.isInteger(expectedRevision) && expectedRevision >= 0 ? { expectedRevision } : {}),
    },
  };
}

export interface ProposalDecisionOptions {
  keepOriginal?: boolean;
  note?: string;
  payload?: MemoryProposalPayload;
}

/**
 * 构造提议决策入参。
 *
 * - `expectedRevision` 取提议自带的「目标条目基线」，不是提议自身的 `revision`；
 *   为空表示新建目标，不发送该字段。
 * - `keepOriginal` 只在拒绝时生效。
 */
export function buildProposalDecisionInput(
  decision: 'approve' | 'reject',
  proposal: Pick<MemoryProposal, 'expectedRevision'>,
  options: ProposalDecisionOptions = {},
): DecideProposalInput {
  const input: DecideProposalInput = { decision };
  const expectedRevision = proposal.expectedRevision;
  if (expectedRevision !== null && Number.isInteger(expectedRevision) && expectedRevision > 0) {
    input.expectedRevision = expectedRevision;
  }
  if (decision === 'reject' && options.keepOriginal === true) {
    input.keepOriginal = true;
  }
  if (options.note !== undefined) {
    const note = options.note.trim();
    if (note.length > 0) input.note = note;
  }
  if (options.payload !== undefined) {
    input.payload = options.payload;
  }
  return input;
}

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function decodeUtf8Bytes(bytes: readonly number[]): string | null {
  let out = '';
  let index = 0;
  while (index < bytes.length) {
    const b0 = bytes[index];
    if (b0 === undefined) return null;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      index += 1;
      continue;
    }
    if ((b0 & 0xe0) === 0xc0) {
      const b1 = bytes[index + 1];
      if (b1 === undefined || (b1 & 0xc0) !== 0x80) return null;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      index += 2;
      continue;
    }
    if ((b0 & 0xf0) === 0xe0) {
      const b1 = bytes[index + 1];
      const b2 = bytes[index + 2];
      if (b1 === undefined || b2 === undefined || (b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        return null;
      }
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
      index += 3;
      continue;
    }
    if ((b0 & 0xf8) === 0xf0) {
      const b1 = bytes[index + 1];
      const b2 = bytes[index + 2];
      const b3 = bytes[index + 3];
      if (
        b1 === undefined ||
        b2 === undefined ||
        b3 === undefined ||
        (b1 & 0xc0) !== 0x80 ||
        (b2 & 0xc0) !== 0x80 ||
        (b3 & 0xc0) !== 0x80
      ) {
        return null;
      }
      const codePoint =
        ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (codePoint < 0x10000 || codePoint > 0x10ffff) return null;
      out += String.fromCodePoint(codePoint);
      index += 4;
      continue;
    }
    return null;
  }
  return out;
}

/** 纯 TS 实现的 base64url 解码（不依赖 atob / Buffer，适配 React Native）。 */
export function decodeBase64Url(segment: string): string | null {
  const cleaned = segment.replace(/=+$/, '');
  if (cleaned.length === 0) return '';
  if (cleaned.length % 4 === 1) return null;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let index = 0; index < cleaned.length; index += 1) {
    const char = cleaned.charAt(index);
    const value = B64URL_ALPHABET.indexOf(char);
    if (value < 0) return null;
    buffer = ((buffer << 6) | value) & 0x3fff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
      buffer &= bits === 0 ? 0 : (1 << bits) - 1;
    }
  }
  return decodeUtf8Bytes(bytes);
}

/** 从 JWT access token 读取 `sub`（当前用户 ID），失败返回 null。 */
export function tokenOwner(token: string | null | undefined): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  const payloadSegment = parts[1];
  if (!payloadSegment) return null;
  const decoded = decodeBase64Url(payloadSegment);
  if (decoded === null) return null;
  try {
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const sub = (parsed as Record<string, unknown>)['sub'];
    if (typeof sub !== 'string') return null;
    const trimmed = sub.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}
