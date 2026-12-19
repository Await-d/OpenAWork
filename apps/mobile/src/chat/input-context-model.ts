import { formatAttachmentBytes, inferAttachmentAssetType } from '../attachments/asset-filter';

export type InputContextItemType = 'file' | 'message' | 'reference' | 'todo';

export interface InputContextItem {
  id: string;
  label: string;
  description: string;
  quote: string;
  type: InputContextItemType;
}

export interface ContextTodoInput {
  content: string;
  priority?: string;
  status?: string;
}

export interface ContextMessageInput {
  id?: string;
  role: string;
  content?: unknown;
}

export interface ContextArtifactInput {
  id: string;
  name: string;
  type?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface BuildInputContextInput {
  todos: ReadonlyArray<ContextTodoInput>;
  messages: ReadonlyArray<ContextMessageInput>;
  artifacts: ReadonlyArray<ContextArtifactInput>;
  workspaceFiles: ReadonlyArray<string>;
  workspaceRoot?: string | null;
}

const MAX_TODOS = 10;
const MAX_RECENT_MESSAGES = 3;
const MAX_ARTIFACTS = 8;
const MAX_WORKSPACE_FILES = 10;

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        if (part.trim().length > 0) parts.push(part.trim());
        continue;
      }
      if (!part || typeof part !== 'object') continue;
      const record = part as Record<string, unknown>;
      if (record['type'] === 'text' && typeof record['text'] === 'string') {
        const text = record['text'].trim();
        if (text.length > 0) parts.push(text);
      }
    }
    return parts.join(' ').trim();
  }
  if (content && typeof content === 'object') {
    const record = content as Record<string, unknown>;
    if (typeof record['text'] === 'string') return record['text'].trim();
  }
  return '';
}

function describeArtifactKind(type: string, name: string, mimeType?: string): string {
  const kind = inferAttachmentAssetType(type, name, mimeType);
  if (kind === 'image') return '图片';
  if (kind === 'audio') return '语音';
  return '文件';
}

/**
 * 聚合会话待办、最近消息、会话文件与工作区文件引用为可插入输入框的上下文项。
 * 所有条目均由真实数据派生，`quote` 是插入到输入框的文本。
 */
export function buildInputContextItems(input: BuildInputContextInput): InputContextItem[] {
  const items: InputContextItem[] = [];

  input.todos.slice(0, MAX_TODOS).forEach((todo, index) => {
    const content = todo.content?.trim() ?? '';
    if (!content) return;
    const status = todo.status?.trim() || 'pending';
    const priority = todo.priority?.trim() || 'medium';
    items.push({
      id: `todo-${index}-${content.slice(0, 20)}`,
      label: content.slice(0, 60),
      description: `优先级：${priority} · 状态：${status}`,
      quote: `上下文（待办 · ${status}）：${content}`,
      type: 'todo',
    });
  });

  input.messages.slice(-MAX_RECENT_MESSAGES).forEach((message, index) => {
    const text = extractMessageText(message.content);
    if (!text) return;
    const roleLabel = message.role === 'user' ? '用户' : '助手';
    items.push({
      id: `msg-${message.id ?? `${message.role}-${index}`}`,
      label: `${roleLabel}消息`,
      description: text.slice(0, 80),
      quote: `上下文（${roleLabel}消息）：${text}`,
      type: 'message',
    });
  });

  const seenArtifacts = new Set<string>();
  for (const artifact of input.artifacts) {
    if (items.filter((item) => item.type === 'file').length >= MAX_ARTIFACTS) break;
    if (seenArtifacts.has(artifact.id)) continue;
    seenArtifacts.add(artifact.id);
    const name = artifact.name.trim() || '未命名文件';
    const kindLabel = describeArtifactKind(artifact.type ?? 'file', name, artifact.mimeType);
    const metaParts = [kindLabel, formatAttachmentBytes(artifact.sizeBytes ?? 0)];
    if (artifact.mimeType) metaParts.push(artifact.mimeType);
    const description = metaParts.join(' · ');
    items.push({
      id: `file-${artifact.id}`,
      label: name,
      description,
      quote: `上下文（会话${kindLabel}「${name}」）：${description}`,
      type: 'file',
    });
  }

  const seenPaths = new Set<string>();
  let referenceCount = 0;
  for (const rawPath of input.workspaceFiles) {
    if (referenceCount >= MAX_WORKSPACE_FILES) break;
    const path = rawPath.trim();
    if (!path || seenPaths.has(path)) continue;
    seenPaths.add(path);
    referenceCount += 1;
    const root = input.workspaceRoot?.trim();
    items.push({
      id: `ref-${path}`,
      label: path,
      description: root ? `工作区文件 · ${root}` : '工作区文件',
      quote: `上下文（工作区文件）：${path}`,
      type: 'reference',
    });
  }

  return items;
}

export interface InputContextCounts {
  file: number;
  message: number;
  reference: number;
  todo: number;
  total: number;
}

export function countInputContextItems(items: ReadonlyArray<InputContextItem>): InputContextCounts {
  const counts: InputContextCounts = {
    file: 0,
    message: 0,
    reference: 0,
    todo: 0,
    total: items.length,
  };
  for (const item of items) {
    counts[item.type] += 1;
  }
  return counts;
}
