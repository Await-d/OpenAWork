interface PendingInputInsertState {
  sessionId: string;
  text: string;
}

let pending: PendingInputInsertState | null = null;

export function setPendingInputInsert(sessionId: string, text: string): void {
  const trimmed = text.trim();
  pending = trimmed.length > 0 ? { sessionId, text: trimmed } : null;
}

export function takePendingInputInsert(sessionId: string): string | null {
  if (!pending || pending.sessionId !== sessionId) {
    return null;
  }
  const text = pending.text;
  pending = null;
  return text;
}

export function clearPendingInputInsert(): void {
  pending = null;
}
