import { useCallback, useEffect, useRef } from 'react';
import type { CommandResultCard, RunEvent } from '@openAwork/shared';
import {
  createCommandCardContent,
  matchServerSlashCommand,
} from '../../../components/conversation-runtime/messages/support.js';
import { executeServerCommand } from '../conversation/composer/server-command-item.js';
import { requestSessionListRefresh } from '../../../utils/session/session-list-events.js';
import { writeRefCurrent } from '../../../utils/ref/ref-current.js';
import { applyChatRightPanelEvent, type ChatRightPanelState } from '../state/chat-stream-state.js';

import type { RightPanelTabId } from '../panels/right-panel-tabs.js';
type CapabilityKind = 'agent' | 'mcp' | 'skill' | 'tool';

export interface ChatUiActionsDeps {
  token: string | null;
  gatewayUrl: string;
  currentSessionId: string | null;
  /**
   * 当前会话的同步真相（`activeSessionRef`）。
   *
   * `/compact` 的响应在 `await` 之后才回来，期间用户可以切到另一个会话；
   * `onEvents` / `onCard` 写的是当前转录，没有这层校验就会把压缩卡片写进切换后的
   * 会话（现场：切过去的会话从没压缩过，却挂着「已压缩上下文」）。
   */
  activeSessionRef: React.MutableRefObject<string | null>;
  composerCommandDescriptors: import('@openAwork/shared').CommandDescriptor[];
  appendAssistantDerivedMessages: (messages: Array<{ content: string }>) => void;
  appendAssistantEventMessages: (
    events: RunEvent[],
    options?: { excludeCompaction?: boolean },
  ) => void;
  resolveAssistantCapabilityKind: (text: string | undefined) => CapabilityKind | undefined;
  setRightPanelState: (
    value: ChatRightPanelState | ((prev: ChatRightPanelState) => ChatRightPanelState),
  ) => void;
  setRightOpen: (value: boolean | ((prev: boolean) => boolean)) => void;
  setRightTab: (value: RightPanelTabId | ((prev: RightPanelTabId) => RightPanelTabId)) => void;
  saveFile: (path: string) => Promise<void>;
  setSaving: (value: boolean | ((prev: boolean) => boolean)) => void;
  splitDragging: React.MutableRefObject<boolean>;
  splitContainerRef: React.RefObject<HTMLElement | null>;
  setSplitPos: (value: number) => void;
}

export interface ChatUiActionsReturn {
  appendCommandCard: (card: CommandResultCard) => void;
  handleCompactCurrentSession: () => Promise<void>;
  handleSaveFile: (path: string) => Promise<void>;
  handleSplitMouseDown: (e: React.MouseEvent) => void;
}

export function useChatUiActions(deps: ChatUiActionsDeps): ChatUiActionsReturn {
  const {
    token,
    gatewayUrl,
    currentSessionId,
    activeSessionRef,
    composerCommandDescriptors,
    appendAssistantDerivedMessages,
    appendAssistantEventMessages,
    resolveAssistantCapabilityKind,
    setRightPanelState,
    setRightOpen,
    setRightTab,
    saveFile,
    setSaving,
    // 改名成以 Ref 结尾的局部绑定：`splitDragging.current = …` 是对参数派生值的
    // 成员访问，编译器判不出它是 ref（类型来自 ChatUiActionsDeps 接口）→
    // "This value cannot be modified"，整个 hook 退出优化。名字带 Ref 后缀即按
    // ref 处理（见 apps/web/AGENTS.md「ref 按名字推断」）。
    splitDragging: splitDraggingRef,
    splitContainerRef,
    setSplitPos,
  } = deps;

  const appendCommandCard = useCallback(
    (card: CommandResultCard) => {
      appendAssistantDerivedMessages([
        {
          content: createCommandCardContent(card, {
            kindOverride:
              card.type === 'compaction'
                ? 'compaction'
                : resolveAssistantCapabilityKind(`${card.title}\n${card.message}`),
          }),
        },
      ]);
    },
    [appendAssistantDerivedMessages, resolveAssistantCapabilityKind],
  );

  const handleCompactCurrentSession = useCallback(async () => {
    const matchedCompactCommand = matchServerSlashCommand('/compact', composerCommandDescriptors);
    if (!matchedCompactCommand) {
      appendCommandCard({
        type: 'status',
        title: '压缩暂不可用',
        message: '当前命令注册表里没有可执行的压缩命令。',
        tone: 'warning',
      });
      setRightOpen(true);
      setRightTab('overview');
      return;
    }

    void executeServerCommand({
      command: matchedCompactCommand,
      currentSessionId,
      gatewayUrl,
      rawInput: matchedCompactCommand.label,
      token,
      // 事件 / 卡片只在「压缩发起时的会话仍是当前会话」时落库：
      // 压缩在网关侧是异步的，切走后落库就是串会话。
      isSessionActive: (sessionId) => activeSessionRef.current === sessionId,
      unavailableTitle: '压缩暂不可用',
      unavailableMessage: `需要先进入一个已有会话后再执行 ${matchedCompactCommand.label}。`,
      onCard: (card) => appendCommandCard(card),
      onEvents: (events) => {
        setRightPanelState((prev) =>
          events.reduce((next, event) => applyChatRightPanelEvent(next, event), prev),
        );
        appendAssistantEventMessages(events);
      },
      onOpenRightPanel: () => {
        setRightOpen(true);
        setRightTab('history');
      },
    });
    requestSessionListRefresh();
  }, [
    activeSessionRef,
    appendAssistantEventMessages,
    appendCommandCard,
    composerCommandDescriptors,
    currentSessionId,
    gatewayUrl,
    token,
    setRightPanelState,
    setRightOpen,
    setRightTab,
  ]);

  const handleSaveFile = useCallback(
    async (path: string) => {
      setSaving(true);
      await saveFile(path);
      setSaving(false);
    },
    [saveFile, setSaving],
  );

  // 拖动遮罩挂在 document.body 上（z-index 2147483646，本质是屏蔽 iframe 指针事件），
  // 只靠 window 的 mouseup 回收。拖动途中切会话 / 窗口失焦会让那次 mouseup 丢失，
  // 遮罩永久残留 → 整块预览「点不动、像冻住」。ref + 卸载兜底 + blur 兜底保证必被清掉。
  const splitOverlayRef = useRef<HTMLDivElement | null>(null);
  const clearSplitOverlay = useCallback(() => {
    const overlay = splitOverlayRef.current;
    splitOverlayRef.current = null;
    overlay?.remove();
  }, []);
  useEffect(() => clearSplitOverlay, [clearSplitOverlay]);

  const handleSplitMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      // splitDraggingRef 是 hook 参数：直接写 .current 属「修改 hook
      // 参数」，会让本 hook 退出 React Compiler 优化（见 utils/ref/ref-current.ts）。
      writeRefCurrent(splitDraggingRef, true);
      const container = splitContainerRef.current;
      if (!container) return;

      // 拖动期间在 document.body 上挂一层全屏透明 overlay,目的是:
      //   1) 屏蔽 iframe 的 pointer events — 否则鼠标一进入浏览器预览
      //      iframe 区域,mousemove 会被 iframe 文档吃掉,外层 window
      //      监听不到,拖动方向受限只能往代码区域那一侧。
      //   2) 锁定光标为 col-resize,保持拖动时的视觉反馈。
      // mouseup 时移除 overlay,正常事件流恢复。
      clearSplitOverlay();
      const overlay = document.createElement('div');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.style.cssText =
        'position:fixed;inset:0;z-index:2147483646;cursor:col-resize;background:transparent;user-select:none;';
      document.body.appendChild(overlay);
      splitOverlayRef.current = overlay;

      // 拖动期间走 CSS variable 直接改样式,不进 React state — 60Hz 下避免:
      //  1) zustand persist 每帧 JSON.stringify ui-state 并写 localStorage
      //  2) ChatPage 顶层订阅 splitPos 触发整树 rerender
      let latestPct = 50;
      let rafScheduled = false;
      const applyPct = (pct: number) => {
        latestPct = pct;
        if (rafScheduled) return;
        rafScheduled = true;
        requestAnimationFrame(() => {
          rafScheduled = false;
          container.style.setProperty('--split-pos', `${latestPct}%`);
        });
      };

      const onMove = (ev: MouseEvent) => {
        if (!splitDraggingRef.current) return;
        const rect = container.getBoundingClientRect();
        const pct = Math.min(80, Math.max(20, ((ev.clientX - rect.left) / rect.width) * 100));
        applyPct(pct);
      };
      // mouseup 与 blur 共用收尾：失焦时那一帧 mouseup 永远不会到达 window，
      // 若只监听 mouseup，遮罩会永久残留（预览整块点不动）。
      const onEndDrag = (commit: boolean) => {
        writeRefCurrent(splitDraggingRef, false);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onMouseUp);
        window.removeEventListener('blur', onBlur);
        clearSplitOverlay();
        if (!commit) return;
        // setSplitPos here points at writeSplitPos (see ChatPage),
        // a tiny `localStorage.setItem` call. No zustand subscriber
        // chain, no persist middleware re-stringifying the entire UI
        // state — sub-millisecond, safe to run synchronously in the
        // mouseup handler.
        setSplitPos(latestPct);
      };
      const onMouseUp = () => onEndDrag(true);
      const onBlur = () => onEndDrag(false);

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onMouseUp);
      window.addEventListener('blur', onBlur);
    },
    [clearSplitOverlay, setSplitPos, splitContainerRef, splitDraggingRef],
  );

  return {
    appendCommandCard,
    handleCompactCurrentSession,
    handleSaveFile,
    handleSplitMouseDown,
  };
}
