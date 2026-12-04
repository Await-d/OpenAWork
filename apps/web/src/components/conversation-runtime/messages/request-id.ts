/**
 * 「本地助手消息能否对齐到快照中间轮」判定 —— 快照对账的唯一口径。
 *
 * 背景
 * ----
 * 网关按**轮**持久化助手消息：带 `tool_use` 的中间轮 `clientRequestId` 是
 * `${clientRequestId}:assistant:<round>`
 * （`services/agent-gateway/src/routes/stream-model-round.ts` 的
 * `createIntermediateAssistantRequestId`），只有**终轮**沿用客户端给的原始 id。
 * 客户端 `finalizeStreamMessage` 落出来的本地副本一律带原始 id —— 于是同一轮回复
 * 在两侧的身份不同：本地 `req`、快照 `req:assistant:4`。
 *
 * 旧实现把「两侧都有 clientRequestId 且不相等」直接当成不同请求**硬跳过**，本地
 * 副本永远对不上快照：提交回答触发快照重载后，它被追加到转录末尾（正文跑到工具卡
 * 之后 = 错位）或按 `status: 'streaming'` 直接丢弃（正文消失），等 4~5 秒后下一拍
 * 快照 / attach 用服务端身份重建才恢复。
 *
 * 为什么方向不可对称
 * ----
 * 派生 id 只出现在「带 tool_use 的中间轮」，终轮用 base id。于是：
 *
 * - **本地 base ↔ 快照派生**：本地是「当前这一轮」尚未落库的副本，快照是该轮的落库
 *   形态 → 同一条回复，**可对齐**；
 * - **本地派生 ↔ 快照 base**：本地是已落库的中间轮，快照是该请求的终轮 → **不同
 *   轮次**，绝不可折叠（回归 `不同轮次共享分片时不得由附近匹配吞掉本地轮次` 锁的
 *   就是这条，放宽会把终轮吞进中间轮）；
 * - 派生 ↔ 派生（`:assistant:4` / `:assistant:5`）：同请求的不同中间轮 → 不可对齐。
 *
 * 因此这里只接受「快照 id 是本地 id 的中间轮派生」这一种方向，且它只放宽「是否允许
 * 进入候选比较」，真正配对仍要靠 part id / toolCallId 重叠或内容等价来确认。
 */

const DERIVED_ASSISTANT_INFIX = ':assistant:';

/** `value` 是否是 `requestId` 的中间轮派生 id（`<requestId>:assistant:<n>`）。 */
export function isDerivedAssistantRequestId(value: string | undefined, requestId: string): boolean {
  if (!value || requestId.length === 0) {
    return false;
  }
  const prefix = `${requestId}${DERIVED_ASSISTANT_INFIX}`;
  if (!value.startsWith(prefix)) {
    return false;
  }
  const round = value.slice(prefix.length);
  if (round.length === 0) {
    return false;
  }
  for (const character of round) {
    if (character < '0' || character > '9') {
      return false;
    }
  }
  return true;
}

/**
 * 本地消息（`localRequestId`）能否与快照消息（`snapshotRequestId`）对齐。
 *
 * - 任一侧缺失：`true`（缺 id 不构成冲突证据，沿用既有语义）；
 * - 相等：`true`；
 * - 快照是「本地 id 的中间轮派生」：`true`（同一轮的两份副本）；
 * - 其余（含反方向的派生/base）：`false`。
 */
export function canAdoptSnapshotRound(
  localRequestId: string | undefined,
  snapshotRequestId: string | undefined,
): boolean {
  if (localRequestId === undefined || snapshotRequestId === undefined) {
    return true;
  }
  if (localRequestId === snapshotRequestId) {
    return true;
  }
  return isDerivedAssistantRequestId(snapshotRequestId, localRequestId);
}

/**
 * 去掉轮次号，取出请求的 base id（`req:assistant:3` → `req`）。
 *
 * 用途：**续跑复用同一个 base 请求 id**（网关 `resumeAnsweredQuestionRequest` /
 * `resumeApprovedPermissionRequest` 用的都是挂起时捕获的那一个），因此只要能从
 * 本地历史里拿到任意一条该请求的消息 id，就能还原出 base 去反推轮次号。
 * `attachStreamClientRequestId` 拿不到时（暂停会清掉网关 runtime thread，attach
 * 往往先于活跃流登记到达）这是唯一的兜底依据。
 *
 * 非派生形态原样返回；`undefined` / 空串返回 `undefined`。用 `lastIndexOf`：
 * base 本身理论上不含 `:assistant:`，取最后一段更不容易被异常 id 骗过。
 */
export function resolveBaseRequestId(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  const markerIndex = value.lastIndexOf(DERIVED_ASSISTANT_INFIX);
  if (markerIndex <= 0) {
    return value;
  }
  const round = value.slice(markerIndex + DERIVED_ASSISTANT_INFIX.length);
  if (round.length === 0) {
    return value;
  }
  for (const character of round) {
    if (character < '0' || character > '9') {
      return value;
    }
  }
  return value.slice(0, markerIndex);
}

/**
 * 从派生 id 里取出轮次号（`req:assistant:3` → `3`）；非派生形态返回 `null`。
 *
 * 用途：attach 重放期间判断「这段内容属于第几轮」。`text_delta` 事件**不带轮次
 * 字段**（见 `packages/shared/src/index.ts` 的 `RunStreamTextDeltaChunk`），而
 * `usage` 只在轮**结束**时下发，因此重放已提交轮时客户端拿不到任何轮次标签 ——
 * 只能靠本地历史里已落库消息的派生 id 反推「已经提交到第几轮」。
 */
export function resolveAssistantRoundIndex(value: string | undefined): number | null {
  if (value === undefined || value.length === 0) {
    return null;
  }
  const markerIndex = value.lastIndexOf(DERIVED_ASSISTANT_INFIX);
  if (markerIndex <= 0) {
    return null;
  }
  const round = value.slice(markerIndex + DERIVED_ASSISTANT_INFIX.length);
  if (round.length === 0) {
    return null;
  }
  for (const character of round) {
    if (character < '0' || character > '9') {
      return null;
    }
  }
  return Number(round);
}

/**
 * 从本地历史尾部还原「已提交到第几轮」。
 *
 * 与 `resolveTrailingRequestBaseId` 同结构（遇 user 即停、跳过无 id 的事件卡），
 * 但返回**轮次号**而不是 base：attach 初始化 `lastCompletedRoundIndex` 时用它兜底。
 *
 * ## 为什么需要这个兜底
 *
 * 暂停（等审批 / 等回答）会清掉网关 runtime thread，`/recovery` 的 `usage.round`
 * 随之缺失。此时若把 `lastCompletedRoundIndex` 初始化成 `null`，重放补发的已提交
 * 轮 `text_delta` 就完全无法按轮切分：它们会被重新攒进 `accumulated`，在收尾时
 * 提交成**又一条**消息 —— 现场就是「同一段回复出现两次，第二份跟着新的思考块
 * 一起在生成中」。
 *
 * 本地历史里的 `:assistant:<n>` 由网关派生、可信，用它兜底就能让重放内容被正确
 * 归到已提交轮。
 */
export function resolveTrailingRequestRoundIndex(
  messages: readonly { role: string; clientRequestId?: string | undefined }[] | null | undefined,
): number | null {
  // `messagesRef.current` 在组件初始化 / 快照未就绪时是 null（`RefObject<ChatMessage[]>`
  // 允许），调用点又发生在 attach effect 的最早期，必须在这里兜住而不是要求每个
  // 调用方各写一遍 `?? []`。
  if (!messages) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === 'user') return null;
    if (message.role !== 'assistant') continue;
    const round = resolveAssistantRoundIndex(message.clientRequestId);
    if (round !== null) return round;
  }
  return null;
}

/**
 * 从本地历史**尾部**还原当前续跑所属的 base 请求 id。
 *
 * ## 用途
 *
 * attach 链路提交轮次消息时需要 base 去做轮次反推，而权威来源
 * `getActiveStreamClientRequestId()` 只在请求已登记进网关活跃流表时才有值。
 * 暂停（等审批 / 等回答）会清掉 runtime thread，用户隔一会儿提交后 attach
 * 往往先于活跃流登记到达 —— 此时只能从历史里推。
 *
 * ## 为什么必须「遇到 user 就放弃」
 *
 * 暂停并不禁止用户在同一会话里继续发消息（见
 * `services/agent-gateway/src/routes/stream-runtime.ts` 的 `RESUME_IN_FLIGHT_WAIT_*`
 * 注释）。那种情况下历史尾部是：
 *
 *     ... :assistant:1   ← 旧请求的暂停轮
 *     user               ← 新请求的提问
 *
 * 而本端正在 attach 的流属于**新请求**。若仍然穿越这条 user 去取旧助手消息的
 * base，就会把旧请求的历史轮次号套到新请求的累积上 —— 比「推不出、退回
 * fallback」错得更远，且错位号可能是个很大的数字。
 *
 * 因此规则是：从尾部往前扫，**遇到 user 立即返回 `undefined`**（调用方退回
 * fallback）；跳过无 `clientRequestId` 的助手侧条目（本地事件卡）；取第一条
 * 有 id 的助手消息的 base。
 *
 * ## 已知残留（不在本函数职责内）
 *
 * `attachStreamClientRequestId` **有值但不属于当前流**（sessionStorage 里的陈旧
 * active stream 快照）时，本函数不会纠正 —— 那条路径由
 * `shouldReleaseStaleActiveStreamHint` 负责清理。
 */
export function resolveTrailingRequestBaseId(
  messages: readonly { role: string; clientRequestId?: string | undefined }[] | null | undefined,
): string | undefined {
  if (!messages) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === 'user') {
      /**
       * **会话首条提问**允许从 user 取 base —— 这是「attach 未成功」时唯一的来源。
       *
       * `attachStreamClientRequestId` 只在 `case 'attached'` 里赋值（见
       * `run-session-attach-effect.ts`）；`no_active_stream` 重试中或连接失败时它
       * 仍是 null，而首轮**没有任何 assistant 可回溯**。不从这里取，本轮提交就会
       * 不带 `clientRequestId`，随后所有「同轮强身份」判据（写入层替换、快照等价）
       * 对它整体失效 —— 同一段回复以两条并存且无法收敛。
       *
       * **但不能无条件取**：暂停等审批期间用户可能已经发了下一条消息，此时尾部是
       * `assistant(旧轮) / user(新请求)`，取它就会把旧请求的轮次号套到新请求上
       * （上一轮复查修掉的正是这个缺陷）。判据是「这条 user 之前没有任何
       * assistant」——满足即它必然是会话首条提问，没有旧请求可串。
       */
      const hasAssistantBefore = messages
        .slice(0, index)
        .some((entry) => entry.role === 'assistant');
      return hasAssistantBefore ? undefined : resolveBaseRequestId(message.clientRequestId);
    }
    if (message.role !== 'assistant') continue;
    const base = resolveBaseRequestId(message.clientRequestId);
    if (base) return base;
  }
  return undefined;
}

/**
 * 某条助手消息是否属于**仍在进行**的那一次请求（回合）。
 *
 * 「折叠执行过程 → 回答完成后折叠」用它决定过程段是展开还是收起。
 *
 * ## 为什么不能用 `message.status`
 *
 * 网关按**轮**持久化助手消息：模型每输出一批 `tool_use` 就结束一轮、落成一条
 * 独立消息（`<req>:assistant:<n>`）。于是 agent 连续跑 6 轮时，前 5 轮在下一轮
 * 开始的那一刻就已是 `completed` —— 按消息状态折叠会让用户在执行途中看到过程块
 * 逐个收缩。回合的边界是**请求 id**，不是单条消息的落库状态。
 *
 * `activeRequestId` 由宿主提供（`useChatRenderData` 的 `activeStreamClientRequestId`，
 * 即本端正在流的 base 请求 id）。历史消息在刷新后没有活跃请求，一律视为已结算 ——
 * 这也是正确行为。
 */
export function isMessageInActiveTurn(
  messageRequestId: string | undefined,
  activeRequestId: string | null | undefined,
): boolean {
  if (!messageRequestId || !activeRequestId) {
    return false;
  }
  return (
    messageRequestId === activeRequestId ||
    isDerivedAssistantRequestId(messageRequestId, activeRequestId)
  );
}
