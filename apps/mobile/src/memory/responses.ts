import type { MemoryEntry } from '@openAwork/web-client';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 从 `create` / `update` 的未收敛响应（`{ memory }`）中提取记忆条目。
 * 服务端返回结构异常时返回 null，由调用方回退到刷新列表。
 */
export function extractMemoryFromMutation(payload: unknown): MemoryEntry | null {
  const record = asRecord(payload);
  const memory = asRecord(record?.['memory']);
  if (!memory) return null;
  const id = memory['id'];
  const key = memory['key'];
  const value = memory['value'];
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof key !== 'string' || typeof value !== 'string') return null;
  return memory as unknown as MemoryEntry;
}

export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0) return message;
  }
  return fallback;
}
