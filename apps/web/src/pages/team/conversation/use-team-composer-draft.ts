/**
 * useTeamComposerDraft · composer 输入文本的「按会话」容器
 *
 * 把草稿从「本 hook 实例的 React state」升级成「按会话缓存 + 本实例 state」：
 * 对话视图是按 `key={sessionId}` 挂载的（切会话即整树重挂），纯 `useState('')`
 * 会让用户打了一半的需求在导航往返时静默消失。
 *
 * 出参形状与 `useState<string>('')` 一致，接线方（`useTeamConversationState`）
 * 无需改动任何消费方。
 */
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  readTeamComposerDraft,
  subscribeTeamComposerDraft,
  writeTeamComposerDraft,
} from './team-composer-drafts.js';

export interface TeamComposerDraftState {
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
}

/**
 * @param sessionId 当前会话 id（可以是空值：无会话时不缓存草稿）
 */
export function useTeamComposerDraft(sessionId: string | null | undefined): TeamComposerDraftState {
  const [input, setInput] = useState(() => readTeamComposerDraft(sessionId));
  const draftSessionIdRef = useRef(sessionId);

  // 落盘与「切会话换桶」必须写在**同一个** effect 里：
  // 拆成两个 effect 时，切换会话那一帧会先拿新 sessionId 把旧会话的最后一次输入覆盖掉。
  useEffect(() => {
    const previousSessionId = draftSessionIdRef.current;
    if (previousSessionId !== sessionId) {
      // 先把旧会话的最后一帧输入落盘（此时 input 仍是旧会话的文本），
      // 再换成新会话自己的草稿——两件事顺序颠倒就会互相覆盖。
      writeTeamComposerDraft(previousSessionId, input);
      draftSessionIdRef.current = sessionId;
      setInput(readTeamComposerDraft(sessionId));
      return;
    }
    writeTeamComposerDraft(sessionId, input);
  }, [input, sessionId]);

  // 同一会话若同时存在两个编辑实例（如抽屉与主对话区），另一端落盘后实时同步输入。
  useEffect(() => {
    return subscribeTeamComposerDraft(sessionId, () => {
      setInput(readTeamComposerDraft(sessionId));
    });
  }, [sessionId]);

  return { input, setInput };
}
