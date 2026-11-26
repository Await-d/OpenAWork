import { useCallback } from 'react';
import { resolveFileMimeType } from '../../../../components/conversation-runtime/attachments/attachment-upload.js';
import { sanitizeComposerPlainText } from '../../../../components/conversation-runtime/messages/support.js';
import type { AttachmentItem } from '@openAwork/shared-ui';
import { createRandomUuid } from '@openAwork/web-client';
import {
  formatQueuedAttachmentCountLabel,
  type QueuedComposerMessage,
} from './queued-composer-state.js';
import type { ComposerMenuState } from '../../../../components/conversation-runtime/messages/support.js';
import {
  persistQueuedComposerFiles,
  deleteQueuedComposerFiles,
} from './queued-composer-file-store.js';

/**
 * 把附件条目按 id 关联到对应的 File。
 *
 * `attachmentItems` 与 `attachedFiles` 是两个并行数组，靠本文件中的
 * `appendFiles` / `removeAttachment`，以及 `restoreQueuedComposerMessage`
 * 保证同序同长——这是一条隐式契约。此处把它收敛成唯一一处显式转换，
 * 消费方（如输入框的图片预览）只按 id 取文件，不再各自复制索引假设。
 */
export function buildAttachmentFileMap(
  attachmentItems: readonly AttachmentItem[],
  attachedFiles: readonly File[],
): Map<string, File> {
  const filesById = new Map<string, File>();
  attachmentItems.forEach((item, index) => {
    const file = attachedFiles[index];
    if (file !== undefined) {
      filesById.set(item.id, file);
    }
  });
  return filesById;
}

/**
 * 清空 file input 的已选文件，让同一个文件能再次触发 `change`。
 *
 * 必须留在模块级：`fileInputRef` 是 hook 参数，在 hook 内直接写
 * `fileInputRef.current.value` 会被 React Compiler 判为「修改 hook 参数」并放弃
 * 优化本 hook（见 `utils/ref/ref-current.ts`）。行为逐字不变。
 */
function resetFileInputValue(fileInputRef: React.RefObject<HTMLInputElement | null>): void {
  if (fileInputRef.current) {
    fileInputRef.current.value = '';
  }
}

export interface ComposerQueueOptions {
  input: string;
  setInput: (value: string | ((prev: string) => string)) => void;
  attachedFiles: File[];
  setAttachedFiles: (value: File[] | ((prev: File[]) => File[])) => void;
  attachmentItems: AttachmentItem[];
  setAttachmentItems: (
    value: AttachmentItem[] | ((prev: AttachmentItem[]) => AttachmentItem[]),
  ) => void;
  queuedComposerMessages: QueuedComposerMessage[];
  setQueuedComposerMessages: (
    value: QueuedComposerMessage[] | ((prev: QueuedComposerMessage[]) => QueuedComposerMessage[]),
  ) => void;
  queuedComposerScope: string | null;
  queuedComposerScopeRef: React.RefObject<string | null>;
  queueHydratingRef: React.RefObject<boolean>;
  queueDeletedWhileHydratingRef: React.RefObject<Set<string>>;
  setComposerMenu: (
    value:
      ComposerMenuState | null | ((prev: ComposerMenuState | null) => ComposerMenuState | null),
  ) => void;
  setStreamError: (value: string | null) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
}

export interface ComposerQueueReturn {
  appendFiles: (files: File[]) => void;
  handleFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  removeFile: (index: number) => void;
  removeAttachment: (id: string) => void;
  clearComposerDraft: () => void;
  /**
   * 入队一条待发消息。传入 overrideText 时以该文本为准，供输入框把折叠的
   * 粘贴内容直接并入本次入队，无需先写回受控 input 再等待其变化。
   *
   * 返回落地的队列条目（调用方需要它的 id 才能写网关），空文本且无附件时返回 null。
   */
  enqueueComposerMessage: (overrideText?: string) => Promise<QueuedComposerMessage | null>;
  removeQueuedComposerMessage: (messageId: string) => void;
  restoreQueuedComposerMessage: (messageId: string) => void;
}

export function useComposerQueue(opts: ComposerQueueOptions): ComposerQueueReturn {
  const {
    input,
    setInput,
    attachedFiles,
    setAttachedFiles,
    attachmentItems,
    setAttachmentItems,
    queuedComposerMessages,
    setQueuedComposerMessages,
    queuedComposerScope,
    queuedComposerScopeRef,
    queueHydratingRef,
    queueDeletedWhileHydratingRef,
    setComposerMenu,
    setStreamError,
    textareaRef,
    fileInputRef,
  } = opts;

  const appendFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      setAttachedFiles((prev) => [...prev, ...files]);
      const newItems: AttachmentItem[] = files.map((file) => {
        const mimeType = resolveFileMimeType(file);
        return {
          id: `${file.name}-${Date.now()}-${Math.random()}`,
          name: file.name,
          type: mimeType?.startsWith('image/')
            ? 'image'
            : mimeType?.startsWith('audio/')
              ? 'audio'
              : 'file',
          sizeBytes: file.size,
        };
      });
      setAttachmentItems((prev) => [...prev, ...newItems]);
    },
    [setAttachedFiles, setAttachmentItems],
  );

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    appendFiles(files);
    resetFileInputValue(fileInputRef);
  }

  function removeFile(index: number) {
    setAttachedFiles((prev) => prev.filter((_, i) => i !== index));
  }

  function removeAttachment(id: string) {
    const idx = attachmentItems.findIndex((a) => a.id === id);
    if (idx !== -1) removeFile(idx);
    setAttachmentItems((prev) => prev.filter((a) => a.id !== id));
  }

  const clearComposerDraft = useCallback(() => {
    setInput('');
    setAttachedFiles([]);
    setAttachmentItems([]);
    setComposerMenu(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [setInput, setAttachedFiles, setAttachmentItems, setComposerMenu, textareaRef]);

  const enqueueComposerMessage = useCallback(
    async (overrideText?: string) => {
      const nextText = sanitizeComposerPlainText(overrideText ?? input).trim();
      if (nextText.length === 0 && attachedFiles.length === 0) return null;

      // 本地附件一旦存不进 IndexedDB，这条消息换端 / 清缓存后就绑不回原文件。
      // 该结论由附件层给出，这里先落一个初值，稍后按写入结果修正——调用方拿到的
      // 返回值必须是**最终**状态，否则同步到网关的标记会与实际能力不符。
      let requiresAttachmentRebind = attachedFiles.length > 0 && !queuedComposerScope;
      const queueItem: QueuedComposerMessage = {
        // 剥离 `artifactId`：入队条目一律以「无跨端副本」起步，副本由后台补传后回填。
        // 输入框里的附件可能来自「恢复到输入框」的旧条目，其 artifactId 指向的副本
        // 可能已被回收——直接沿用会让另一台设备水合时下载 404。
        attachmentItems: attachmentItems.map(({ id, name, sizeBytes, type }) => ({
          id,
          name,
          sizeBytes,
          type,
        })),
        // 入队一律以「排队」起步：「立刻发送」是用户在队列面板上显式点的动作
        // （见 `requestQueuedMessageSteering`），不随 Enter 入队自动带上。
        deliveryMode: 'queued',
        files: [...attachedFiles],
        id: createRandomUuid(),
        requiresAttachmentRebind,
        text: nextText,
      };
      setQueuedComposerMessages((previous) => [...previous, queueItem]);
      clearComposerDraft();

      if (attachedFiles.length > 0 && queuedComposerScope) {
        const persisted = await persistQueuedComposerFiles({
          attachmentItems: queueItem.attachmentItems,
          files: queueItem.files,
          queueId: queueItem.id,
          scope: queuedComposerScope,
        });
        if (!persisted) {
          requiresAttachmentRebind = true;
          if (queuedComposerScope === queuedComposerScopeRef.current) {
            setQueuedComposerMessages((previous) =>
              previous.map((item) =>
                item.id === queueItem.id ? { ...item, requiresAttachmentRebind: true } : item,
              ),
            );
          }
        }
      }
      return requiresAttachmentRebind
        ? { ...queueItem, requiresAttachmentRebind: true }
        : queueItem;
    },
    [
      attachedFiles,
      attachmentItems,
      clearComposerDraft,
      input,
      queuedComposerScope,
      queuedComposerScopeRef,
      setQueuedComposerMessages,
    ],
  );

  const removeQueuedComposerMessage = useCallback(
    (messageId: string) => {
      if (queuedComposerScope) {
        void deleteQueuedComposerFiles({ queueId: messageId, scope: queuedComposerScope });
      }
      if (queueHydratingRef.current) {
        queueDeletedWhileHydratingRef.current.add(messageId);
      }
      setQueuedComposerMessages((previous) => previous.filter((item) => item.id !== messageId));
    },
    [
      queuedComposerScope,
      queueDeletedWhileHydratingRef,
      queueHydratingRef,
      setQueuedComposerMessages,
    ],
  );

  const restoreQueuedComposerMessage = useCallback(
    (messageId: string) => {
      const queueItem = queuedComposerMessages.find((item) => item.id === messageId);
      if (!queueItem) return;

      if (queuedComposerScope) {
        void deleteQueuedComposerFiles({ queueId: messageId, scope: queuedComposerScope });
      }
      if (queueHydratingRef.current) {
        queueDeletedWhileHydratingRef.current.add(messageId);
      }
      setQueuedComposerMessages((previous) => previous.filter((item) => item.id !== messageId));
      setInput((previous) =>
        previous.trim().length > 0 ? `${queueItem.text}\n\n${previous}` : queueItem.text,
      );
      setAttachedFiles(queueItem.files);
      setAttachmentItems(queueItem.files.length > 0 ? queueItem.attachmentItems : []);
      setComposerMenu(null);
      setStreamError(
        queueItem.requiresAttachmentRebind && queueItem.attachmentItems.length > 0
          ? `已恢复待发文本，原有 ${formatQueuedAttachmentCountLabel(
              queueItem.attachmentItems.length,
            )}需要重新选择后再发送。`
          : null,
      );
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    },
    [
      queuedComposerMessages,
      queuedComposerScope,
      queueDeletedWhileHydratingRef,
      queueHydratingRef,
      setInput,
      setAttachedFiles,
      setAttachmentItems,
      setComposerMenu,
      setQueuedComposerMessages,
      setStreamError,
      textareaRef,
    ],
  );

  return {
    appendFiles,
    handleFileChange,
    removeFile,
    removeAttachment,
    clearComposerDraft,
    enqueueComposerMessage,
    removeQueuedComposerMessage,
    restoreQueuedComposerMessage,
  };
}
