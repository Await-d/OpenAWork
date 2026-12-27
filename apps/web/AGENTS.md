# apps/web — 知识库

## 概述

React SPA（Vite），主要 UI 应用。基于路由的页面结构，Zustand 认证状态，共享组件来自 `@openAwork/shared-ui`。所有非登录页面均受 ProtectedRoute 保护。

## 目录结构

```
src/
├── main.tsx            # Vite 入口 — ReactDOM.render + BrowserRouter
├── App.tsx             # 路由树 + ProtectedRoute + useHasHydrated 水合守卫
├── index.css           # 全局 CSS 变量（--bg 等）；主题 token 由 styles/theme-tokens.css 提供
├── pages/              # 每个路由一个文件
│   ├── LoginPage.tsx
│   ├── chat-page/
│   │   ├── ChatPage.tsx    # /chat、/chat/:sessionId
│   │   ├── hooks/          # ChatPage 域 hook（session / pending / retry / stop 等）
│   │   ├── conversation/   # 流式渲染、composer、snapshot、render helper
│   │   └── panels/         # 右栏、编辑器、子 Agent 等面板
│   ├── SessionsPage.tsx
│   ├── ArtifactsPage.tsx
│   ├── SettingsPage.tsx
│   ├── SkillsPage.tsx
│   ├── ChannelsPage.tsx
│   ├── WorkflowsPage.tsx
│   ├── TeamPage.tsx
│   ├── UsagePage.tsx
│   └── SchedulesPage.tsx
├── components/
│   ├── Layout.tsx          # 侧边导航 + Outlet 容器
│   ├── OnboardingModal.tsx  # 首次运行引导（localStorage 'onboarded' 键）
│   ├── ToastNotification.tsx
│   └── UpdateBanner.tsx     # 自动更新通知横幅
├── stores/
│   └── auth/auth.ts        # Zustand 持久化存储：accessToken、login、logout
├── hooks/
│   └── useGatewayClient.ts # 实例化 WS/SSE 网关客户端
└── utils/
    ├── logger.ts
    └── session-transfer.ts
```

## 查找指引

| 任务                         | 位置                                                                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 新增页面/路由                | `src/pages/` + 在 `src/App.tsx` 注册                                                                                   |
| ChatPage 主组装层            | `src/pages/chat-page/ChatPage.tsx`                                                                                     |
| ChatPage 流式状态域          | `src/pages/chat-page/conversation/render/use-chat-streaming.ts`                                                        |
| ChatPage 会话分支/重试       | `src/pages/chat-page/hooks/use-chat-branch-session.ts`、`use-chat-retry-and-edit.ts`                                   |
| ChatPage 停止流 / 待处理交互 | `src/pages/chat-page/hooks/use-chat-stop-active-message.ts`、`conversation/render/handle-pending-interaction-event.ts` |
| ChatPage composer helper     | `src/pages/chat-page/conversation/composer/`                                                                           |
| ChatPage render helper       | `src/pages/chat-page/conversation/render/`                                                                             |
| 认证 Token / 登录状态        | `src/stores/auth/auth.ts`（Zustand persist）                                                                           |
| 全局布局/导航                | `src/components/Layout.tsx`                                                                                            |
| 网关 WS/SSE 客户端           | `src/hooks/gateway/useGatewayClient.ts`                                                                                |
| 主题（风格/明暗）            | `App.tsx` + `src/styles/theme-tokens.css`（经 `src/index.css` @import） + `stores/settings/theme-storage.ts`           |
| 共享 UI 组件                 | `@openAwork/shared-ui`（非本地）                                                                                       |

## 架构说明

- **内网 HTTP（非安全上下文）下「读剪贴板」必须降级成「按 Ctrl+V」，不能只报错也不能静默失效**：`http://<内网 IP 或域名>` 里浏览器**不暴露** `navigator.clipboard`，而 `document.execCommand('paste')` 早已被移除 —— 网页侧没有任何办法主动读取剪贴板，这是浏览器安全策略，前端绕不过。唯一还能工作的通道是用户自己按 Ctrl+V（浏览器随后派发 `paste` 事件，事件里带 `clipboardData`）。因此三处口径固定：① **能力探测只有一个实现**（`src/utils/clipboard/clipboard-read.ts` 的 `canReadClipboardText`），终端域经 `terminal-key-handlers.ts` re-export；两处各自实现必然漂移，后果是「终端能粘、编辑器点了没反应」。② **终端点「粘贴」= 进入等待原生粘贴的捕获态**（`useTerminalSession` 的 `beginNativePaste` + `TerminalNativePastePrompt` 浮层），不是弹一句「环境不支持」：浮层期间在 container 的**捕获阶段**接住 `paste` 并 `preventDefault + stopPropagation` —— 只 `preventDefault` 拦不住 xterm 的隐藏 textarea（它不看 `defaultPrevented`），同一段文本会被注入两次；不在等待态时一律放行，正常 Ctrl+V 仍走 xterm 原生路径。Esc 取消、20s 超时自动收起（`NATIVE_PASTE_CAPTURE_MS`），浮层内**不得**放参与 Tab 序的控件（焦点必须留在终端的 textarea 上，否则 Ctrl+V 派发不到那里）。`Ctrl/⌘+Shift+V` 在读不到剪贴板时也必须放行（`resolveTerminalShortcut` 的 `canReadClipboard` 为 false → 返回 `null`）。③ **编辑器右键「粘贴」同样要引导**（`FileEditorPanel` 的 `runEditorAction`）：Monaco 的 `clipboardPasteAction` 在非安全上下文下内部退到已移除的 `execCommand('paste')`，触发后**什么都不发生**，必须改成 toast 引导用户按 Ctrl+V（Monaco 的隐藏 textarea 会收到原生 paste）。**想恢复「点一下就粘贴」只有一条路：改用 HTTPS 访问**（自签证书被接受后仍是安全上下文）。回归：`terminal-key-handlers.test.ts`、`InteractiveTerminalView.test.tsx` 的「内网 HTTP（非安全上下文）下的粘贴」。
- **Zustand 水合守卫**：`App.tsx` 中的 `useHasHydrated()` 等待 `useAuthStore.persist.hasHydrated()` 完成后再渲染，防止认证闪烁。桌面端有相同模式（有意保留的重复）。
- **主题**：两个正交维度——风格 `data-theme`（nebula / aurora / linear / forest / sakura / carbon / sunset / ocean / **spring / summer / autumn / winter** / **new-year / spring-festival / valentine / mid-autumn / halloween / christmas**，共 18 套）与明暗 `data-mode`（dark / light），由 `App.tsx` 写到 `<html>` 上；`src/styles/theme-tokens.css` 里每个 `:root[data-theme='X'][data-mode='Y']` 块给全量 token（主窗口经 `index.css` 的 `@import` 引入，灵动岛 `island/mount-island.tsx` 直接 import 同一份；该文件只放自定义属性 / `color-scheme`，**不要**加 `filter` / `backdrop-filter`，WebKitGTK 透明窗口会整帧丢失）。新增一套主题的**固定改点**：`src/styles/theme-tokens.css`（dark + light 两块，`--border-*` 五档必须与既有主题同值——描边政策明令不掺主题色）、`stores/settings/theme-storage.ts`（`ThemeStyle` + `VALID_STYLES`）、`stores/settings/display-preferences.ts`（同类型 + JSDoc）、设置页 `display-tab-content.tsx` 的 `THEME_STYLE_OPTIONS`、`index.html` 首屏 `validStyles`，以及 `scripts/markdown-theme-demo.mjs` 的主题清单。`--fg-muted` 对 `--bg-base` / `--bg-raised` 需 ≥ 5:1（正文级 ≥ 4.5:1）。**灵动岛跟随主题**：启动时 `island-theme.ts` 从 localStorage 读 `theme-style` / `theme-mode` 并在首帧前写 `<html>`；运行中由 `IslandReporter` 调 `island_report_theme`（Rust 缓存并 emit `island:theme-changed`）同步，`island.css` 只消费主题 token + 字面量兜底，不要在浮窗里写死主题色。
- **引导**：通过 `localStorage.getItem('onboarded') !== '1'` 控制是否显示。
- **遥测授权**：通过 `localStorage.getItem('telemetry_consent_shown') !== '1'` 控制。
- **ESLint**：`apps/web` 当前按阶段性策略仍被根目录 ESLint 排除；`bun run --filter @openAwork/web lint` 会显式提示跳过，待后续单独收口历史 lint 债务。
- **会话权限档位（composer）**：档位控件 `src/components/chat/composer/ComposerPermissionModeSelect.tsx`（在 `UnifiedComposer.tsx:616` 渲染，`ComposerPermissionMode = SessionPermissionMode`，选项定义见 :21-37）；顶栏 `src/components/chat/session/ChatTopBar.tsx` 的 `auto-edit`（:167）与 `yolo`（:114）chip 是只读展示。
- **metadata 快照必须含 `permissionMode`**：`createSessionMetadataSnapshot`（`src/pages/chat-page/conversation/render/chat-page-utils.ts:86`）的 `permissionMode` 字段（:103）参与 dirty 检查；若遗漏，`ask → auto-edit` 会得到完全相同的快照，导致 PATCH 被静默跳过。同一快照里 `yoloMode` 仍按 `permissionMode === 'yolo'` 派生回写（:104）。
- **流式传输 SSE 回退契约（`src/hooks/gateway/useGatewayClient.ts`）**：WS 断开后的 SSE 回退是**有界重试**（`SSE_FALLBACK_RETRY_DELAYS_MS` = 1s/2s/4s），重试前用 `resolveFreshStreamToken` 取认证 store 里的最新 token（距过期 ≤60s 先单飞刷新）——禁止再用 `stream()` 闭包里的发送时刻 token，长回合里它会过期并让 EventSource 401 硬失败。每次重试都携带最新 `afterSeq`，网关按 `clientRequestId` 单飞重放不会重复执行；只有重试预算耗尽才向用户抛 `SSE_ERROR`。用户显式停止（`stopStream`）或新流/attach 接管时必须取消待触发重试。
- **attach 的 `no_active_stream` 不是终态（会话仍 running 时）**：`runSessionAttachEffect` 收到网关「无活跃流」但会话状态仍为 `running` 时必须 `scheduleAttachRetry` 有界重试，不能直接 `cancelAttachRetry()` 放弃——典型场景是权限批准后的续跑（网关先执行被批准的工具、运行线程稍后才可见）。会话真正 idle（`isAttachStreamTerminal`）时 disposition 会转入 `terminal` 并取消重试，因此不会空转。
- **`settleAsEnded` 不得把该会话标记成「已 attach 过」**（`pages/chat-page/hooks/attach-reconnect-handler.ts`）：`attachAttemptedSessionRef` 是 `runSessionAttachEffect` 的去重标记（`proceed` 分支见到它等于 `currentSessionId` 就直接 return）。在那里写死成 `sid`，意味着只要判错一次，**本次组件生命周期内该会话再也不会自动 attach**——而判定依据只有「网关此刻说没有活跃流」，它可能来自运行线程心跳被判 stale（45s 无心跳）、也可能来自一次瞬时查询失败；误判代价是界面停在 idle 且**无法自愈**，只能整页刷新。必须置回 `null`：这不会引起立即重挂（`settleAsEnded` 同时把 `sessionStateStatus` 收成 idle 并清掉本会话的活跃流快照，`shouldAttemptAttachToSession` 因此返回 false），等网关重新报 `running` 时才重新评估——「结束」的判定仍然生效，只是不再不可逆。
- **权限 / 提问暂停不得呈现为「停止」**：`resolveSessionStopCapability`（`src/components/conversation-runtime/session/session-runtime.ts`）在 `remoteSessionBusyState === 'paused'` 时必须返回 `'none'`——composer 主按钮随之显示专属等待态（「待处理」+ 时钟图标，禁用），**禁止**退化成停止按钮（⏹ +「尝试停止」），否则用户会误以为会话已停止。暂停期间取消运行走审批卡 / 问题面板的拒绝入口。配套：`formatStopReasonLabel('tool_permission')` 固定映射「等待权限」（`src/components/conversation-runtime/messages/message-format.ts`），不得原样透传或显示「已停止」。
- **精确停止失败必须回退到会话级停止，不得把「句柄失效」摊给用户**（`src/pages/chat-page/hooks/use-chat-stop-active-message.ts`）：`stopCapability === 'precise'` 走 `client.stopStream()`，它依赖「本端仍持有这条请求的句柄」（`activeRequestRef` 快照 + `localSend`）。这份句柄只是**本端记账**，会因「首轮请求尚未在网关登记 / 活跃流快照被收尾清掉 / 本地 `clientRequestId` 与网关在飞请求不再对应」而不可用，**而网关侧的运行仍在继续**。旧实现在这里直接报「当前运行控制句柄已失效，正在刷新会话状态。」，用户唯一的出路是刷新页面（刷新后能力降级成会话级停止，于是又能停）——现场反馈就是「刚创建的会话立刻点停止 → 提示句柄失效 → 必须刷新才能停」。现在精确停止返回 false 时**必须**再调一次 `stopActiveStream(token, sessionId)`（按 sessionId 收敛该会话全部在飞请求，不依赖本端 id），只有两条通道都停不下才提示「当前会话没有可停止的活动运行」。三条不可动：① 回退成功同样按「停住了」收尾（复位 `stoppingStream`、`loadCurrentSessionSnapshot` 对账、`requestSessionListRefresh`），**不得**因为「不是精确停的」而跳过刷新；② 回退失败/成功都要 `logger.warn` 留痕（`sessionScopedStopped`），否则下次同类反馈无从定位；③ 会话切换守卫（`currentSessionViewRef.current.epoch`）仍在**两条通道都走完之后**判一次，别把它挪到回退之前——那会让「已切走」的迟到结果写进新会话视图。配套：`shouldReleaseStaleActiveStreamHint`（`src/components/conversation-runtime/attach/attach-stream-eligibility.ts`）在 `streaming` 为真时**不得**清活跃流快照——那是精确停止的唯一句柄，`sessionStateStatus` 短暂读成 `idle` 时清掉会让停止永久失效。回归：`use-chat-stop-active-message.test.tsx`（回退成功 / 两条都失败 / 精确成功不多发请求）、`attach-stream-eligibility.test.ts` 的 `shouldReleaseStaleActiveStreamHint`。
- **`terminal_output` 状态更新必须合并**（`src/components/conversation-runtime/terminals/use-session-terminals.ts`）：高输出命令/终端每 ~100ms 一条事件，逐条更新 ChatPage 顶层 state 会让整页持续重渲染。`applyRunEvent` 对 `terminal_output` 只入队（同一终端保留最新一条），按 `TERMINAL_OUTPUT_STATE_FLUSH_MS`（250ms）统一 flush；`terminal_started` / `terminal_exited` 立即生效且**先 flush 待处理输出**（否则旧 tail 会丢）。终端的实时数据面走各自 WS/SSE 流，不受该合并影响。
- **全局快捷键必须先判两条边界再 `preventDefault`**：`isWithinTerminalScope(e.target)`（终端作用域内按键归 xterm 的矩阵管）与「目标是否是可编辑控件」。漏判终端作用域 = 终端里的组合键被宿主吃掉（现场缺陷：`useTitlebarKeyboardShortcuts` 曾是裸 `window` 监听，`Ctrl+W` / `Ctrl+T` / `Ctrl+1` 在终端里全被当成开关标签页，用户观感就是「终端组合键全部失效」）；漏判输入框 = 打字时按 `Ctrl+W`（删词）把当前会话标签关掉，属数据丢失级缺陷。两个判定都必须放在**任何** `preventDefault` 之前——先拦下再判断，按键已经送不进终端，而 xterm 不理会 `defaultPrevented` 会把键照样送去 pty，表现为「按键生效了、但用户在终端里要做的操作没了」。回归：`components/layout/fusion/useTitlebarKeyboardShortcuts.test.tsx`。另注：`DELETE /sessions/:id/terminals/:id` 对 **running** 行返回 409 是**设计**（`deleteTerminalRecord` 的 `refusedRunning`），活终端只能走 `/close` 或 `/kill`；前端的 `closeOrDiscardTerminal` 已按状态分流，不要把它当成「删除失败」。

- **已结束的终端不得自动消失，重启是「原地」而非「新建」**（`src/components/chat/terminal/`）：旧实现在 `terminal_exited` 后 1.5s 调 `onDismissTerminal` 把 tab 摘掉——这正是「程序挂了，终端也没了」的来源，已删除（`QuickTerminalPanel` 的 `onDismissTerminal` 仅保留字段兼容宿主，面板不再消费）。现在的三条不变量：① 可见集合 `visibleTerminals` = 活终端 + 已结束的**持久前台**终端中**非用户主动终止**的那部分（`RETAINED_CLOSED_STATUSES` = `exited` / `timeout` / `spawn_error` / `stale`；`killed` / `tmux-killed` / `aborted` 表示用户显式终止，保留会让「关闭」永远不生效；agent 一次性命令仍只进历史面板），tab 条、`implicitActiveId`、`hostedTerminalIds`、`mergeOthersIntoPane`、`closeAllTerminals`、隐式 pane 的拖拽索引用它、`totalTerminalCount` 一律用它；**对已结束终端，「关闭」= 删记录**（`closeOrDiscardTerminal` 走 `DELETE /terminals/:id`，因为 `/close` 对已结束行不改状态，下一轮归一化会把它重新渲染出来）；② **布局归一化的 liveIds 必须传可见集合**，传「仅活终端」会让 `normalizeLayout` 把已结束的终端当死引用从分屏树里摘掉（条目照样消失）；③ 重启走 `paneActions.restartTerminal` → `restartSessionTerminal`（同一 `terminalId`），成功后 `restartTokens[terminalId]++` 并作为 `restartToken` 经 `TerminalLayoutContext.view` / `InteractiveTerminalView` 传进 `useTerminalSession` 的 effect 依赖——`terminal` 对象身份不变、状态变回 `running` 时没有别的信号能触发重挂，漏接这个令牌就会出现「接口成功、界面还是已结束」。重挂后 xterm 重建并重放网关保留的输出；④ `useTerminalSession` 里 `restartToken` 变化时必须清空 `pendingInputRef`（WS 断线窗口的按键缓冲是**跨 effect 实例保留**的，`handleExit` 的清理只覆盖「收到退出事件」那条路径，重启走的是重挂路径 —— 不清就会把旧命令补发到新 shell）；⑤ tab 条必须把「已结束」可视化：`TerminalTabStrip` 的 `CLOSED_TAB_STATUSES`（与面板保留集合同源）命中时给 tab 打 `data-status='closed'` + 6px `--warning` 状态点，并把状态写进 label 的 `aria-label` / `title`——只靠内容区的「[终端已结束]」太晚，用户会以为终端卡住、在已结束的 tab 上白敲键盘。
- **终端面板的两条「记忆」契约**（`src/components/chat/terminal/`）：
  ① **上次激活的 tab 按会话记忆，且回落值不得写回**。`quickTerminalActiveIdBySession` 的键是 `terminalPanelSessionKeyFor(lastChatPath)`（与布局树 / 面板展开态同源），**不是 workspace**——终端 id 本身是会话级的，同目录下两个会话共用一把钥匙时，切到 B 会因为「B 里没有 A 的那个 id」回落成 B 的最新终端，而回落值一旦写回就把 A 的选择永久抹掉（切回来也找不回）。因此写入点只有**用户显式操作**：点选 tab / 新建终端 / 原地重启 / 关闭被选中的那个；`implicitActiveId` 的自动回落纯读不写（旧实现有一条「只要 open 且解析结果不同就写入」的 effect，正是这条覆盖链的来源，已删除）。
  ② **关闭已终态终端的权威判定在服务端**。前端按**本地快照**状态分流（活终端 `/close`、已结束 `DELETE`），而快照可能落后一拍：进程恰好在点关闭之前自己退出时前端仍会发 `/close`，网关侧 `killTerminal` 对已终态行返回 `alreadyClosed: true` 而**什么都不做**，行停在 `exited` —— 而可见集合刻意保留已结束终端（供原地重启），下一轮 reload 又把它渲染回来，现场就是「点了关闭，终端又回来了」。现在 `routes/session-terminals.ts` 的 close 分支先查 `record.status`：非 `running` / `tmux-spawned` 直接 `deleteTerminalRecord` 并回 `{ ok: true, discarded: true }`，只有活跃行才走 close/kill。配套：批量关闭**不得静默吞掉失败**（旧实现 `.catch(() => undefined)` + 无条件 `onReload()`，失败项会原样复活且没有任何提示），现在收集失败项、在错误条报出数量与首个原因，且**只把成功关闭的终端从树里摘掉**。回归：`terminal-active-tab-memory.test.tsx`（web）与 `session-terminals-routes.test.ts` 的 close 分支（gateway）。
- **连续纯工具轮必须折叠成一颗 pill（「7 个一模一样的『运行了 2 次命令』」的根因）**：网关按**轮**持久化助手消息（带 `tool_use` 的中间轮 `clientRequestId = <req>:assistant:<n>`），而工具分组（`groupConsecutiveTools`）的作用域是**单条消息的 parts**——于是一个连跑 6 轮命令的 agent 循环会渲染出 6 个相同 pill，即使它们之间没有任何可见内容。收口在 `conversation-runtime/messages/group-cross-message-tools.ts`（判据）+ `chat/message/chat-message-group-list.tsx` 的 `readCrossMessageToolPlan`（渲染接线 + `WeakMap<group>` 缓存，与 `estimateGroupHeight` 共用）。**判据四不可动**：① **每轮工具数 `>= 1` 而不是 `== 1`**——最常见的形态恰恰是「每轮并行 2 个 bash」，限制成恰好 1 个会让真实会话永远命中不了（旧实现就是因此形同虚设）；② **可见性按 `trim()` 算，不按分片长度**——实测一个长会话里 30 个 reasoning 分片是纯空白字符，UI 什么都不渲染，但 `reasoningBlocks.length > 0` 为真，按长度判定会把本该合并的连续轮静默拆开且没有任何视觉线索；③ **段内 groupKey 必须同桶**（`read` 与 `bash` 不合并），且所有工具都 stable（`running` / `paused` / 待审批一律阻断）；④ **只读派生**，合并结果不得写回 `message` / `parts` / `content`（那些会被导出、分支、快照对账读取）。**被折叠的消息不能「不渲染」**：`data-message-id` 被搜索浮层、右栏「跳到该消息」、滚动锚点恢复三处依赖，必须渲染成零高度锚点（`data-merged-into` 标出所属段首）；`captureScrollAnchor` / `restoreScrollAnchor` 对 `height === 0` 的锚点本来就走「距底部距离不变」回退，因此安全。**`estimateGroupHeight` 必须同步**：被折叠的 tail 跳过（不加 28 header、不加内容高度），段首按单行 pill 估（`MERGED_TOOL_PILL_HEIGHT`），否则首帧按「每条 N 工具 × 120px」估成一座山，滚动会跳。已知边界：虚拟分块（`buildChatVirtualBlocks`）按 `VIRTUAL_BLOCK_ENTRY_LIMIT` 切片，**跨切片的连续段不合并**；`resolveGroupKey` 对缺失 `toolName` 的 tool part 返回 `undefined`（实测 `part_v2` 里有 396 处旧 schema `{type, callID, tool, state}`），脏数据只降级为「不合并」而不是让列表白屏。回归：`group-cross-message-tools.test.ts`、`chat-message-group-list.test.tsx` 的「把连续纯工具消息折叠成一个 pill」。
- **消息组间距有两个来源，改一个必须改另一个（虚拟化绝对定位不吃 flex gap）**：组与组之间的留白 = 内容列 `contentColumnStyle.gap` **+** 相邻两个 `.chat-message-row` 各自的 `padding: 6px 0`（所以 0.5rem 的 gap 对应视觉约 20px，不是 8px）。而 ≥32 组时走虚拟列表，每个块是 `position: absolute`（`chat-message-group-list.tsx`），**父容器 flex `gap` 对其完全失效**，组间距改由 `GROUP_GAP_PX` 补。四条口径：① 两个值必须相等，否则同一个会话会因消息条数多寡呈现两种节奏（长会话松、短会话紧）；② 组**内**间距同理——`.chat-message-group` 的 `gap`（`chat-message.css`）与同组被切成多个 virtual block 时的 `GROUP_INNER_GAP_PX` 必须相等，且视觉值 = `gap + 6 - 2`（行内 padding 与 `is-grouped` 的 `margin-top: -2px`）；③ chat 与 team 两套布局的 `contentColumnStyle` 必须同口径（`ChatConversationView` / `TeamConversationLayout`），同一用户在两端之间切换不该看到两种节奏；④ 只改 CSS 会出现「短会话变紧、长会话没变」，只改常量会出现反向割裂——排查「间距没生效」时先确认当前会话走的是哪条分支（`VIRTUALIZATION_GROUP_THRESHOLD = 32`）。回归：`chat-message-group-list.test.tsx` 的 `GROUP_GAP_PX` 断言。
- **流式渲染只重建尾部**：team 侧 token 级 setter 必须走 `conversation-runtime/stream/use-coalesced-stream-setters`（每帧至多一次提交；`use-team-conversation-state.ts` 是唯一接线处）；历史 entry / 分组不得依赖 `streamBuffer` / `streamingSegments`（`useTeamRenderGroups` 的引用稳定不变量）。chat 侧流式消息组走 `reconcileChatRenderGroups` 前缀复用（`use-chat-render-data.ts` 的流式分组缓存，成对保存 entries/groups）。`MessageRow` 是 memo 组件，显示偏好读取必须走 `useDisplayPreferencesStore` + `useShallow` 单订阅（禁止恢复为每字段一个 hook 订阅），ChatPage 的 `buildRenderMessageActions` 等传入回调必须保持引用稳定，否则整列表 memo 全部失效。
- **顶栏会话标签必须自动入视，且不能退回 `scrollIntoView`**（`components/layout/fusion/use-scroll-active-titlebar-tab.ts`）：`.titlebar-tab-strip__tab-list` 是单行横向滚动容器，切换会话后若不把激活标签滚进视野，用户只能靠手动滚动才知道自己在哪个会话上。实现刻意只改容器自身的 `scrollLeft`——`scrollIntoView` 会连带滚动所有可滚动祖先（整页都可能被带走）；激活标签已完整可见时**不写值**，否则会重置用户手动滚过的位置。配套不变量：点击标签时 `selectTab`（同步 store）先于 `navigate`（transition）生效，中间一帧 location 仍指向旧会话，路由同步 effect 若在这帧把 `activeTabId` 抢回去，标签会闪一下、自动入视来回滚（`TitlebarTabStrip` 的 `pendingSelectSessionIdRef` 就是挡这一帧的，勿删）。
- **标签打开上限只有一个来源，且必须是「软」的**（`stores/ui/ui-state-helpers.ts` 的 `TITLEBAR_MAX_OPEN_TABS`）：这个 12 曾经只写在恢复期 `normalizePersistedTabs` 的 `slice(0, 12)` 里，运行时 `addSessionTab` 完全不认它——一次会话能开到 20+ 个标签，刷新后只剩前 12 个、第 13 个起静默消失，`activeTabId` 还被重置成第一个标签。现在运行期与恢复期同源：超限淘汰「最久未激活（`SessionTab.lastActiveAt`）且非激活且非置顶会话」的标签，结果写进瞬态 `lastEvictedTab` 供顶栏 toast（读到即 `clearLastEvictedTab`，否则重挂载会重播）；恢复期若激活标签被截在线上，用它顶掉 kept 里最靠后的非激活项——保活但**不打乱顺序**，顺序是 `reorderTabs` 的下标语义。候选全被置顶保护时**允许临时超出**上限，绝不替用户关掉他明确置顶的会话。
- **顶栏标签溢出不靠虚拟化，靠收纳菜单**（`hooks/use-horizontal-overflow.ts` + `TitlebarTabOverflowMenu` / `TerminalTabOverflowMenu`）：判据只有 `scrollWidth > clientWidth + 1`（亚像素舍入容忍），不要改成逐标签测矩形——那会让入口随用户横向滚动反复闪。标签量级只有 12–30，虚拟化会打坏 `originalIndex` 的拖拽下标语义，收益为负。刷新时机必须两条并存：渲染后的 `useLayoutEffect`（内容宽度变了）+ `ResizeObserver`（容器宽度变了并且容器元素可能被 `isTeamRoute` / 会话切换换掉）。同一个 hook 服务**两处**（顶栏标签条 + 终端 tab 条）：判据只能有一份，两处各写一份迟早出现「一边弹收纳入口、一边不弹」。
- **终端 tab 条的排序判据只有一份**（`conversation-runtime/terminals/terminal-ownership.ts` 的 `compareTerminalDisplayPriority`）：固定 → 用户终端 → **正在产出（`status === 'running'`）** → 创建时间正序（旧 → 新，新 tab 加在右侧）。三处刻意的取舍，改之前先读那段注释：① `producing` 档放在「用户终端」**之后**，因为归属是稳定分组（agent 终端再多也不会把你自己的终端顶出视野），活跃度只在组内生效；② 组内是**正序**，与 `compareTerminalPriority`（列表视图的「最新在前」）不同，混用会让「新建 tab 位置不对」重现；③ 服务端 SQL 已按 `pinned_at_ms DESC` 排过，面板这份 sort 必须把 `pinned` 放在最前一层，否则「固定的 agent 终端」会被用户终端那一档压下去。
- **终端 tab 条也有软上限，且汰汱候选必须跳过三类**（`components/chat/terminal/QuickTerminalPanel.tsx` 的 `TERMINAL_MAX_VISIBLE_TABS` = 16）：跳过固定（用户要求一直看得见）、当前激活（关掉会让界面直接跳走）、`running`（关掉等于中断 agent 作业）。三条里缺任一条都会变成「用户/agent 的活被莫名打断」。另外两条易错点：① **只在数量增长时收敛**——首次挂载只记基线，否则刷新后打开一个早有 30 个终端的会话会被一次性大批关掉；② 批量关闭必须**先收齐成功项、再算一次 `applyRemoveTerminal` 终态**，不要循环调 `closeSingleTerminal`（它每次都基于同一份闭包 `layout` 提交，第二次会把第一次移除的节点写回去）。
- **终端宽度是 PTY 的进程级单值，前端只负责「谁在跟谁走」**（`components/chat/terminal/use-terminal-session.ts` 的 `applyFit`）：宽度链路只有一条——`fitAddon.fit()` 量容器 → `ResizeObserver` 触发 → 首帧**立即**发（`firstResizeSent`，等 160ms 防抖会让 shell 的首个提示符按 80×24 落格）、后续合并 160ms trailing → WS `resize` 帧或 `POST /resize` → 服务端 `resizeTerminal` 透传给**一个** PTY（`persistent-terminals.ts:412`）→ 程序收 SIGWINCH。由此三条不可动：
  ① **不要为「多端同看一个终端」加 per-viewer 尺寸**：PTY 的窗口尺寸是 ioctl 单值，`vim` / `htop` / 进度条只能按其中一个宽度排版，两个宽度不同的视图同时看，必有一端看到别人的排版。这是终端协议性质、不是缺一层逻辑。普通文本在另一端仍会按自己的 cols 重新 wrap（xterm 对软换行做 reflow），视觉是对的；只有「程序自己画位置」的内容（TUI 全屏、表格、`\r` 覆盖式进度条、多列 `ls`）会错位，且**任何**终端 resize 后都如此——排查时不要当成本仓缺陷。
  ② **后台标签页 / 后台窗口不得上报尺寸**：`applyFit` 在 `document.visibilityState === 'hidden'` 时直接 return，且**刻意不更新** `lastCols` / `lastRows`（本地 `fit()` 与 `refreshTerminal` 照跑，画布不能停在旧尺寸）。漏这条守卫时，后台那一份的 ResizeObserver 会把共享 PTY 改成它的宽度，前台正在看的 TUI 被无声重绘一次，现场观感是「看着看着错位了」。
  ③ **转回前台必须补发一次**：`visibilitychange` 监听调 `applyFit`。因为 ResizeObserver 只在**尺寸变化**时回调，切回前台时容器尺寸通常没变，不补发就会让 PTY 永久停在别的视图设定的宽度上（②的返回值不能省）。非浏览器环境（无 `visibilityState`）按可见处理，与 `use-terminal-ports-feed` 同口径。
  配套：`.terminal-surface` 必须零 padding（它是 FitAddon 的测量父元素，见 `terminal-fit-padding.contract.test.ts`）；交互式 PTY 必须 `convertEol: false`（`\n`→`\r\n` 会破坏 TUI 绝对定位）；`fit()` 后必须 `refreshTerminal(term)`（WebGL 画布不自己感知新网格）。回归：`InteractiveTerminalView.test.tsx` 的「后台标签页（hidden）不上报 resize，转回前台补发一次」。
- **终端 tab 项的派生数据必须走 `useMemo`，但不要为此抽 `memo` 子组件**：`terminalTabLabel`（内含多次 `trim` / `slice`）以前在每个 tab 的渲染 `map` 里跑，任意一次输出刷新都要为全部 tab 重算；收进 `tabVisuals` Map 后只有列表/标题变动才重算。**不**抽 `memo` 的理由是上游 `terminals` 每次刷新都会重建数组项对象（SSE + 轮询合并），引用身份不稳定，命中率不可靠；而把回调稳定化要动到 T-12 拖拽绑定的引用契约，收益不抵风险。
- **已删除会话的标签不得继续渲染（幽灵标签）**（`components/layout/fusion/TitlebarTabStrip.tsx` 的 `visibleOrderedTabs`）：标签是持久化的，而会话可以被多种途径删除（会话列表删除、批量删除、另一个标签页删除），只有**本端发起**的删除会走 `closeSessionTabs` 同步标签；其余来源会留下一条点进去 404 / 空白页的标签。渲染层按 `sessionsById` 兜一层是唯一能覆盖全部来源的位置。两条口径：① 只有 `isLoadingSessions === false` 时才过滤——首帧 `sessions` 还是空数组，直接过滤会让整排标签闪一下消失；取数失败 / 宿主没提供该字段时也保守地不删（宁多一个可见标签，也不吞掉用户的标签）；② 拖拽固化的 `orderedTabIdsRef` **仍用未过滤的 `orderedTabs`**，因为 `applyTabOrder` 要求 id 数量等于 store 里的标签总数，用过滤后的会让「切手动排序」静默失败。
- **`TitlebarTab` 是 `memo`，父级回调必须引用稳定**：props 里的交互回调全部以 `tabId` 为参数（不是闭包），由父级 `useCallback` 持有；`handleCloseTab` 从 `useUIStateStore.getState()` 读当前标签而不是把 `tabs` 放依赖，`handleDragStart` 通过 `orderedTabIdsRef` 取视觉顺序。把 `tabs` / `orderedTabs` 塞回这些回调的依赖数组，等于让整排标签在任意 store 变动时全量重渲（memo 白做）。
- **顶栏标签的展示状态必须从会话数据派生，不能靠「切到它时写一次」**（`components/layout/fusion/TitlebarTabStrip.tsx` 的标题对齐 effect + `stores/ui/uiState.ts` 的 `syncSessionTabTitles`）：`SessionTab.title` 是持久化字段，而会话标题由网关在首条消息之后**异步生成**（会话列表重命名、别的端改名同理）。旧实现只在路由落在某个会话上时把标题写回它自己的标签，于是「发完消息立刻切走」的那条标签永远停在占位名 `会话 1a2b3c4d`，只有再点回它才会更新。现在每次会话列表变化都按 sessionId 全量对齐一次；store 内部逐项比较、无变化返回原 state，因此 15s 兜底刷新不会引起重渲染。配套：`tab.streaming`（标签上的三点动画）由 `pages/chat-page/hooks/use-titlebar-tab-streaming-sync.ts` 维护，**切走 / 卸载必须把上一个会话收尾成 false**——否则旧标签会永远转下去，而该标记还参与标签上限淘汰的「不许动」判定（`isProtectedTitlebarTab`），残留的 `true` 会让那个标签永久免于淘汰。回归：`TitlebarTabStrip.test.tsx` 的「非激活标签的标题随会话列表刷新」、`use-titlebar-tab-streaming-sync.test.tsx`。
- **会话的写操作必须走广播，不能只刷新自己那个 `useSessions` 实例**（`utils/session/session-list-events.ts` 的 `requestSessionListRefresh`）：`useSessions` 在工作台里是**多实例常驻**的（融合侧栏 / 顶栏标签栏 / 移动端面板 / 被无上限缓存的首页，最多 4 个），每个实例各自持有 `sessions` / `extraSessions` / `pinnedExtraSessions` 三份 state；`loadSessionListSingleFlight` 只合并「并发在途」的请求，**不共享结果**。所以任何写操作（重命名 / 删除）只 `setSessions` 本地、或只 `fetchSessions()` 本地，都会留下「侧栏已经改了名、顶部标签还是旧标题」「管理页删掉了、侧栏行还在」这类两侧不一致——轻则等下一拍 15s 兜底刷新，重则**永远不收敛**（历史页 `extraSessions` 只由 `loadMoreSessions` 写，兜底刷新根本不覆盖它）。四条口径：① 改名要同时改**三段**列表（`setSessions` / `setExtraSessions` / `setPinnedExtraSessions`）——置顶补齐段与历史页里的同一条会话否则会停在旧标题；② 写完调 `requestSessionListRefresh()`，**不要**再各自 `void fetchSessions()`：那只刷新自己（两侧仍不一致）且会多打一次请求；③ 会话管理页（`SessionsPage`）有独立的取数路径与独立的 `commitRename` / `deleteSession`，同样必须广播；④ 只读路径不受影响：`subscribeSessionCreated` / `subscribeSessionRunState` 本来就是全局总线，所有实例同帧收到。回归：`useSessions.test.tsx` 的「改名成功会广播刷新，并同步第一页 / 置顶补齐 / 历史页三段列表」。
- **状态点（图标角上那个圆点）的判定只有一处**（`utils/session/session-state-label.ts` 的 `resolveSessionStatusDot` / `formatSessionStatusDotLabel`）：侧栏会话行（`SessionRowIcon`）与顶栏标签（`TitlebarTab`）共用同一份。曾经两处各写一段——侧栏是 `state === 'idle' && error`、顶栏是「非 running/paused 且 error」——同一条会话可能一个亮红点、一个不亮。口径：`running` / `paused` **优先**（它们描述「此刻」，上一轮结论让位）；失败只在「没在跑」时才有意义（失败后 `state_status` 已回落 `idle`）；未知状态值按「没在跑」处理，不吞掉红点。视觉（尺寸 / 阴影 / 动画）可以两处不同，**判定与 aria 文案必须同源**。回归：`session-state-label.test.ts`。
- **折叠行标题必须中文，且「有专用卡片」不等于绕过摘要**：`naturalLanguageSummary`（`tool-call/shared/natural-language-summary.ts`）的通用回退是 `已执行了 <工具名>`，任何没写分支的工具都会把 `run_bash_in_background` / `subagent` 这样的英文名直接摊给用户。新增网关工具时的**固定顺序**：① 先在 `natural-language-summary-coverage.test.ts` 的清单里补名字（该清单是 `MODEL_VISIBLE_GATEWAY_TOOLS` 的手工台账——web 不反向依赖 gateway 服务包，无法自动同步）；② 再在实现里写分支。反过来就会漏。三条容易误判的边界：**有专用展开卡片的工具，折叠行标题仍出自这里**（`subagent` → Task 卡，`generate_image` / `generate_audio` / `convert_media` / `extract_video_frame` → 各自媒体卡）；`bash_output` / `bash_kill`（持久终端进程）与 `background_output` / `background_cancel`（子代理任务）是两套对象，文案不得互相套用；文案还要能被 `toolCallSummary` 的 `/^(?:已)?(运行)了?/` 进行时改写正则识别——写成「已在后台运行了命令」会让运行中显示成自相矛盾的「已在后台…了」，正确写法是「已运行了后台命令」。
- **`tool_invoke` 必须先在 `ToolCallDisplay` 解包，再走卡片路由**（`tool-call-display.tsx` + `shared/tool-invoke-alias.ts`）：网关把 `tool_invoke` 解包成内层折叠工具执行，但 `ToolResult.toolName` 仍是外层 `tool_invoke`。因此路由层必须先调用 `resolveToolInvokeBridge(props.toolName, props.output, props.input)` 换成内层三件套再派发——`convert_media` / `generate_image` / `extract_video_frame` / `look_at` / `computer_use` / `desktop_*` 全在 `DEFERRED_TOOL_NAMES` 里，漏掉这一步会让它们永远落到 `BlockToolCall` 的通用字段表（现场：`convert_media` 转出 png 只看到「10 个字段」的 JSON，图片不显示、生图与 `look_at` 截图同样没有预览）。**只给 `ToolOutputPreview` 加解包不够**：那只能让输出字段表好看一点，到不了专属卡片与图片 / 播放器。外层入参未收全（`{ raw }`）时仍先走 `isToolInputPending` 骨架卡，不要在解析不出内层工具时硬解。回归：`tool-call-display.test.tsx` 的「ToolCallDisplay 的 tool_invoke 归一」。
- **`convert_media` 的图片输出必须走 `ImageContentBlock`**（`chat/media/image-content-block.tsx`）：此前卡片只有 audio / video 两个分支，图片产物（png / jpg / webp / gif）转完只显示 summary 文本。与音视频同口径：按 `artifactId` 走 `useMediaArtifact`（内容型产物 `GET /artifacts/:id`），加载 / 失败复用 `MediaCardStatus`，点击用 `ImageZoomTrigger` 开 `ImageLightbox`。回归：`convert-media-tool-card.test.tsx`、`image-content-block.test.tsx`。
- **折叠段「进行中」只认运行态，审批标记必须随结果收口**：`summarizeExecutionSegment` 的 `active`（折叠头「进行中」标签）只能由 `hasRunningProcessItem`（`status === 'running' || 'paused'`）判定 —— 不能复用 `hasForcedVisibleProcessItem`（它把失败 / compaction / 已结算提问也算「必须可见」），否则段内出现过一次失败调用，折叠头就永久显示「进行中」。配套：`applyToolResultToStreamingSegment`（`conversation-runtime/stream/streaming-segments.ts`）应用 `tool_result` 时**必须显式清掉**上一拍留下的 `pendingPermissionRequestId`（新结果不带时置 `undefined`，不能「只增不减」）—— 残留会让 `requiresVisibleToolPart` 恒真（折叠段永远展开且不可折叠），并让 `clearResolvedPendingPermissionFromMessage` 把已结算的 tool part 整段删掉。回归：`streaming-segments.test.ts` 的「批准后的终态结果必须清掉上一拍的 pendingPermissionRequestId」、`summarize-execution-segment.test.ts` 的「失败的工具是终态，不得让摘要一直显示进行中」。
- **提问工具的流内显隐只有一个裁决处**：`AskUserQuestion`（网关名 `question`）在**等待回答期间**不得在消息流里产出任何工具条目——包括入参未收全时的骨架卡，唯一入口是 composer 上方的 `InlineQuestionPanel`。判据收在 `tool-call/shared/question-tool-suppression.ts` 的 `shouldSuppressQuestionToolCall`，`tool-call-display.tsx`、`ChatPageSections.tsx` 的 `renderToolCallContent`（**必须早于 `isToolInputPending`**）与 `AssistantPartsContent` 的 parts 预过滤三处共用同一函数。**结算后必须恢复可见**（有 `output` / `isError` / `completed` / `failed` 任一信号即不再抑制）：历史会话没有 pending panel，那条只读问答摘要（`question-answer-preview`）是回看「当时问了什么、答了什么」的唯一依据，禁止为了「干净」把已结算的条目也藏掉。
- **服务端命令的异步响应必须按会话归属落库**（`pages/chat-page/conversation/composer/server-command-item.ts`）：`/compact` 这类 server 命令的 `onEvents` / `onCard` 都在 `await` 之后才触发，而它们写的是**当前转录**——请求在途期间用户完全可以切到另一个会话，切走后落库就会把原会话的压缩卡片写进新会话（现场：切过去的会话从没压缩过，却挂着「已压缩上下文」；污染还会被 `sessionViewCache` 一起缓存，切回来仍在）。归属判定收在 `executeServerCommand` 的 `isSessionActive`，两个调用点各自传 `activeSessionRef.current === sessionId`（`use-chat-ui-actions.ts` 的菜单入口、`run-pre-stream-command.ts` 的输入框回车入口），`await` 之后的回调先问一次、false 就整段丢弃；**`await` 之前的乐观事件必须照常推送**（它属于发起会话，此刻仍是它）。新增 server 命令或新的调用点时不得绕过这个参数。
- **新建会话必须本地先插入列表，且刷新不得复用过期的在途请求**（`utils/session/session-list-events.ts` + `hooks/workspace/useSessions.ts` + `pages/chat-page/hooks/run-ensure-session.ts`）：侧栏看见新会话**不能**只靠「创建后广播一次刷新 → 等 `GET /sessions` 回包」——该往返要对每条会话做 runtime reconcile，会话多 / 库大时可达数秒，用户看到的就是「发出首条消息后侧栏里没有这个会话」。两条不变量：① `runEnsureSession` 在创建成功后**先** `publishSessionCreated`（本地置顶插入，`title: null`），**再** `requestSessionListRefresh()`（权威刷新覆盖），顺序不可反；② 刷新事件携带 `requestedAtMs`（`performance.now()`），`loadSessionListSingleFlight` 只允许复用 `startedAtMs >= requestedAtMs` 的在途请求——复用一条「写入之前就发出」的请求等于把旧快照当刷新结果，窗口会一直延续到下一次兜底刷新（手写裸 `Event` 不带 detail 时按「此刻」处理，最保守）。另：`publishSessionCreated` 跑在发送路径上，非法 id 只能静默跳过，不能把「列表没刷新」升级成「发消息失败」。
- **掐断传输必须带会话作用域，且「没发出去」必须报错**（`hooks/gateway/useGatewayClient.ts` + `pages/chat-page/hooks/run-session-attach-effect.ts`）：聊天流只在 `ws.onopen` 里 dispatch payload，所以「开流 → onopen」之间的任何收尾动作都能把一条消息**静默作废**——世代号被推进、`onopen` 里的守卫直接 return：消息没发出、`settled` 仍为 false、界面永远停在「等待接收」，而网关连一条用户消息都没有（刷新后对话是空的、无标题）。两条不变量：① `closeTransports` 的收尾一律传 `{ onlySessionId }`（attach 传输 cleanup 传 `attachOwnerSessionIdRef`，ChatPage 的会话切换 effect 传 `previousSessionId`）——它按 `activeRequestRef` 这个**同步真相**判归属，已属于别的会话时不动手；**禁止**再用 `getActiveStreamSessionId()`（返回 React state，比 `stream()` 的同步写入晚一帧）当守卫，那正是挡不住这条竞态的原因；② 传输被作废时若 `localSend.dispatched === false`，必须 `onError('STREAM_NOT_SENT')` 显式结算；只有已 dispatch 的请求才允许静默让位给新世代（attach / 重放负责续接）。回归：`src/hooks/gateway/use-gateway-client-transport-scope.test.tsx`。

- **收尾必须与服务端对账，且「空终轮」不得定稿**（`pages/chat-page/hooks/final-round-confirmation.ts` + `run-send-message.ts` 的 `onDone` + `conversation/snapshot/use-session-snapshot-loader.ts` 的 `onSnapshot`）：网关的 `done` 早于 `finalizeAssistant` 落库，而客户端收尾之后**没有任何周期轮询**再对账（`/recovery` 的 1s 轮询只在会话 running 时跑），所以「这一次错过」= 永久错过，唯一出路是整页刷新。五条不变量：① 判「本轮有没有内容」只能看**本轮**（本轮 text / thinking / `liveToolCalls` / segments），**不得**用请求级 `toolCallIds` —— 上一轮跑过 bash 时它恒非空，会把「终轮正文整段丢失」误判成有内容，从而写出一条零高度空助手消息并占住「最新消息」位置（现场表现：转录停在工具卡片上、总结要刷新才出现）；② 「哪条收尾需要确认」只有**一个裁决处** `shouldRequestFinalRoundConfirmation`（`cancelled` / `error` 一律不确认 —— error 不走 `onError`，错误只能靠定稿消息的 status 呈现，吞掉它等于把错误静默掉），空终轮**不定稿**，改走 `FINAL_ROUND_CONFIRM_DELAYS_MS`（800ms / 2s / 5s）有界确认，命中即停、读失败即放弃（只 warn，不在同一故障上重试）、放弃不抛错；③ 确认口径是「服务端快照里存在 `clientRequestId` 等于**本次请求 id 本身**的助手消息」——中间轮是 `${id}:assistant:<round>`，**不算**终轮；按正文比较同样不行（上游会改写 / 脱敏）；④ 确认必须观察**服务端视图**（`loadCurrentSessionSnapshot` 的 `onSnapshot` 参数），**禁止**改查本地 `messages`：本地那条可能正是空壳，拿它判会立刻「确认成功」并把缺失固化成「服务端本来就没有」；⑤ 拿不到请求 id（确认链会直接返回）时仍必须保留那次一次性快照 —— **收尾后零刷新是不可接受的退化**（它同时负责用量 / 子会话 / 右栏刷新）。改动上述任一环（判空口径 / 裁决函数 / 延迟表 / 确认口径 / `onSnapshot` / 缺 id 兼容）都要同步回归 `hooks/final-round-confirmation.test.ts` 与 `hooks/run-send-message-empty-final-round.test.ts`。**已知未覆盖**：`run-session-attach-effect.ts` 的 `onDone` 仍是旧口径，attach 期间终轮为空时会写空壳消息，下次改 attach 时捎带修正。

- **侧栏会话列表默认只显示「昨天到今天」**（`utils/session/session-recency.ts` + `components/layout/sidebar/use-session-recency-trim.ts` + `SessionOlderToggle.tsx`）：经典侧栏 `SessionSidebar` 与融合侧栏 `FusionSidebarChatGroupSection` 共用同一套裁剪，默认只渲染**昨天 00:00 起**活跃过的会话，更早的收进组底部按钮，点一次只放出一批（`SESSION_OLDER_BATCH_SIZE` = 10 条），不一次性铺满。四条口径不可动：① 判据是 `updated_at`（活跃时间，走 `parseServerTimestamp`），不是创建时间；② 置顶会话恒在窗口内（置顶就是「我要一直看到它」）；③ 时间不可解析时保守显示——宁可多显示一条，也不能把用户的会话静默藏起来；④ **搜索态关闭窗口**，否则「明明记得有这条会话却搜不到」。组标题计数仍取全量（`group.sessions.length` / `group.sessionCount`），**禁止**改成「可见条数」，否则用户会以为会话丢了；展开态刻意不持久化（写进 localStorage 等于把「默认不加载」的默认值绕过去）。窗口边界按本地自然日、随列表刷新重算，所以跨零点后会自动往前滚一天。

  **两套布局必须同口径**：经典布局 `AppSidebar` 与融合布局 `FusionSidebarChatGroupSection` 都要接 `useSessionRecencyTrim` + `SessionOlderToggle` + `recencyTrim.roots`——曾经只有融合侧栏接了裁剪，经典布局把整个工作区的会话一次性铺开，同一个用户在两种布局之间切换会看到两套行为。`SessionSidebar.tsx` 是**已删除的死文件**（全仓无引用，只有 `SessionSidebarSessionRow` 被复用），不要把它当第三个入口复活。折叠成 rail 时 hover 出来的 `FusionSidebarPeek` 只渲染前 8 条，剩余条数经 `onOpenFullList` 展开完整面板承接（不传该回调时只渲染纯文本，**不得**渲染点不动的按钮）。**更硬的边界在取数侧**：客户端固定 `SESSIONS_LIST_PAGE_LIMIT = 100`（网关 `limit` 上限同为 100），所以「显示更早」最多只能放出**已经拉到本地**的会话；某工作区超过 100 条时需要的是游标分页（按 `updated_at + id`，**不能用 offset**——列表按活跃度排序，offset 在并发写入下会漂移），不是继续加窗口天数。守卫：`sidebar-recency-parity.test.ts`（源码级断言，挡「顺手删掉接线」）。

  **第二级：服务端游标分页（>100 条会话的唯一出路）**：`GET /sessions` 固定只返回一页（`SESSIONS_LIST_PAGE_LIMIT` = 100），`useSessions` 用 `listPage()` 拉第一页并把 `nextCursor` 存进 `nextSessionListCursor`；`loadMoreSessions()` 按游标续页，结果进**独立的 `extraSessions`**（不是 `sessions`）——周期兜底刷新只覆盖第一页，两者混在一起会让用户刚展开的历史每 15 秒被整段收回。合并走 `utils/session/session-page-merge.ts` 的 `mergeSessionPages`（**第一页优先**：同一 id 出现在两页时保留第一页那份，续页是更早的快照；无变化时返回原数组引用）。UI 分两级、顺序固定：`SessionOlderToggle`（放本地窗口外的，10 条/次、零网络）→ 本地放完后才显示 `SessionLoadMoreToggle`（去服务端拉一页）——两者同时出现会让用户分不清「点了会发生什么」，且先拉服务端白多一次往返。**禁止用 offset 翻页**：列表按 `updated_at` 排序，翻页途中任何会话被推高都会让窗口漂移（会话凭空消失 / 重复）；网关侧游标是 `(updated_at, id)` 复合键（`services/agent-gateway/src/session/session-list-cursor.ts`），解码失败一律 400，**不得**静默退回第一页。**续页必须跟着工作区分组走**：侧栏把 `SessionLoadMoreToggle` 渲染在**每个工作区分组**底部，所以那一跳要调 `loadMoreSessions({ workspacePath, sshConnectionId })`——请求带上该分组的 `path`（`includeDescendants: false`，与分组建组用的精确 `workingDirectory` 同口径），游标按分组独立存在 `sessionListCursorByScope`，入口显示用 `hasMoreSessionsFor(scope)`（未探测过 → true；探测到底 / 该分组没有工作区 → false）。用一条列表级游标去续分组，在 A 组底下点一下拉回来的是**全局**更早一页：A 一条都不多、新行全落到 B / C 分组里。列表级 `hasMoreSessions` + 无参 `loadMoreSessions()` 只服务手机端会话面板底部那个**整列表**按钮。会话管理页（`/sessions`）走自己的取数路径，接了 `listPage` + `nextSessionCursor` + 列表底部按钮（同样是列表级作用域），改一处不改另一处就是「管理页看不到历史」。

- **会话列表：组内按活跃度，组间按名称固定位**（`utils/session/session-grouping.ts` 的 `compareSessionsByUpdatedAt` / `sortWorkspaceGroups`）：**组内**会话行按 `updated_at` 降序（置顶优先）；**组间刻意不按活跃度**——未绑定分组沉底 → 有会话组优先 → `workspaceLabel` 字母序，保证工作区分组位置稳定。两处时间比较必须经 `parseServerTimestamp` 转成 epoch 再比，**禁止用 `localeCompare` 比 `updated_at` 字符串**——本地新建会话的时间带毫秒（`…:55.123Z`）、网关列表投影是秒级（`…:55Z`），字典序在同秒内取决于标点权重（`localeCompare` 还随 locale 变），会把先后判反。三条口径：① 未绑定工作区的分组永远沉底（即使它的会话最新）；② 空组排在有会话的组之后；③ 时间并列（同秒内活跃 / 时间不可解析）在**组内**回落标题再 id，不会靠输入顺序抖动。**组间为何不按活跃度（需求，不是遗漏）**：一旦按活跃度，后台有定时任务 / 渠道消息的工作区会不断上浮，把用户正在看的那组顶下去；活跃度只作用于组内会话行。曾实现过「按组内最新活跃时刻排组」并已回滚，测试 `session-grouping.test.ts` 的「组间不随活跃度浮动」锁住这个方向。

- **会话时间文案必须自己走时钟，不能只在渲染时算一次**（通用推进器 `hooks/session/use-session-time-clock.ts`；消费方：侧栏行 `BaseSessionRow` 的 `timeValue`、会话管理页 `SessionCard` + `relativeTime(dateStr, nowMs)`、首页 `HomeRelativeTime`（会话列表 + 仪表盘「最近需要继续的任务」）、通知项 `NotificationItem`；**新增任何展示相对时间的地方都要接它**）：`formatSessionTime` 产出的是 `刚刚 / N分钟前 / HH:mm / 昨天 / 周X`，其中前两档**会随时间自然变化**。把它当渲染期一次性求值的字符串（`timeLabel={formatSessionTime(session.updated_at)}`）就会冻住：列表的周期兜底刷新（`components/layout/shared/use-session-list-revalidation.ts`，`SESSION_LIST_REVALIDATE_INTERVAL_MS`）在 `isSessionListSemanticallyEqual` 相等时**保留旧数组引用**、根本不重渲染，于是「刚刚」能挂几十分钟不变成「N分钟前」，直到用户 hover / 切会话才突然跳一下。现在 `BaseSessionRow` 接 `timeValue`（原值）并由 `useSessionRowClock` 按档位 tick：1 分钟内 10s、1 小时内 30s、更久等到下一个自然日边界且封顶 30 分钟（>`components/layout/sidebar/BaseSessionRow.test.tsx` 的「时间文案」用例锁住推进行为）。四条不可动：① 时间值一律传 `timeValue`，**禁止**把 `formatSessionTime(...)` 的结果再塞回 `timeLabel`（`timeLabel` 只保留给「外部已格式化、不需要动」的调用方）；② **不要**把 ticker 提到侧栏顶层或做成全局共享时钟——那会让整列在同一帧一起重渲染，行级 timer 天然错峰；③ 时间不可解析时不排定时器（`resolveSessionRowClockDelayMs` 返回 `null`），文案为空串就好；④ **两个档位不可合并**：“`row`”（会话侧栏行）在 ≥ 1 小时就退到自然日节拍（那时显示 `HH:mm` / `昨天` / `周X`），“`admin`”（管理页卡片）在 24 小时内仍显示 `N小时前` ⇒ 必须每 5 分钟重算，超 24 小时才退到日节拍。合并成一个要么让侧栏每 5 分钟白重渲染，要么让管理页的「N小时前」几十分钟不动。管理页的 `relativeTime` **必须传 `nowMs`**（来自 `useSessionTimeClock(updated_at, 'admin')`），退回默认 `Date.now()` 等于把这条不变量作废。消息行的 `use-relative-time.ts` 是同一类需求的另一份实现（节拍更密），两者不可互替。

  **运行中的行不显示相对时间，改显示「进行中」（并停掉 ticker）**：`sessions.updated_at` 只在「状态写入（`setPersistedSessionStateStatus`）/ 元数据写入 / 标题生成」时推进，而一轮里可能长时间没有这些写入——单轮长时间流式输出、等上游首 token、长命令执行都属于这种情况。于是活跃会话的文案会从「刚刚」一路走到「N分钟前」，与「它正在跑」直接矛盾（现场反馈：「会话一直活跃，但显示几分钟前」）。修法：`BaseSessionRow` 接 `running`（chat 侧传 `session.state_status === 'running'`，**这个值已是子树聚合后的**，所以「子代理在跑、父会话空闲」也显示进行中）；running 时文案固定「进行中」、`useSessionRowClock(null)` 让该行**不排定时器**（文案不再随时间变，继续每 10s setState 只是白重渲染），真实时间保留在 tooltip（`运行中 · 最后活动 YYYY-MM-DD HH:mm`）。会话管理页卡片（`SessionCard`）、首页会话列表与仪表盘同样按 `state_status === 'running'` 显示「进行中」。**不要改成服务端心跳推进 `updated_at`**：那会把 `updated_at` 的语义从「最后一次活动」变成「最后一次心跳」，并每 15s bump 一次 `gateway_revisions`，把 `GET /sessions` 的 304 优化整片打掉（该端点本就要对每条会话做 runtime reconcile）。已知遗留：组内排序仍按 `updated_at`，所以长回合中的运行会话可能被组内其它刚活跃的会话排到后面——这是「最后一次活动」的正确语义，若产品上要求「运行中恒在最前」，需要单独在 `compareSessionsByUpdatedAt` 里加一档，不要偷偷改 `updated_at`。

- **本地运行态覆盖必须是短期的，剪除方向不对称**（`hooks/workspace/session-run-state-overrides.ts` 的 `pruneStaleRunStateOverrides`；team 侧对应 `use-team-session-list-runtime-state.ts` 的剪除 effect）：侧栏行的 `state_status` 有两个来源——服务端列表快照，与本地流事件（`publishSessionRunState`）叠上去的 `Map<sessionId, SessionRunState>`。后者只用来消除「起流到下一拍刷新」的延迟，必须能过期。四档口径：① 服务端与本地一致 ⇒ 删；② 本端正在跑该会话（`activeStreamSessionId`，来源是 `sessionStorage` 的 active stream snapshot，**每标签页独立**）**且本地记的是 `running` / `paused`** ⇒ 保留（起流瞬间 / 审批刚弹出时服务端快照可能落后一拍）；**本地 `idle` 不在豁免范围**——见下「活跃流为什么不豁免 idle」；③ **本地 `idle`、服务端 `running` / `paused` ⇒ 删**（本端那条 idle 只表示「我这一侧的流结束了」，不掌握网关侧的后续起轮）；④ 本地 `running` / `paused`、服务端 `idle` ⇒ 删（运行线程已不存在）。**活跃流为什么不豁免 `idle`（跨工作区切换的现场缺陷）**：`activeStreamSessionId` 来自 `sessionStorage` 快照且**没有 TTL**，切换会话 / 异常退出 / 清理漏网都可能让它残留指向旧会话。一旦把「活跃流」当成无条件豁免，本地那条 `idle` 就永远剪不掉（第③条走不到），服务端的 `running` 被永久压住——**跨工作区切换会话后，另一个工作区里仍在跑的会话会长期显示「已停止」且不自愈**。而本地 `idle` 的语义只是「**我这一侧**的流结束了」：本端真在跑时服务端必然 `running`，剪掉覆盖后显示 `running` 也是对的。真正需要豁免的只有本地 `running` / `paused`。回归：`session-run-state-overrides.test.ts` 的「活跃流 + 本地 idle + 服务端 running ⇒ 剪掉」。

第③条曾经缺失，现场表现就是**活跃会话在列表里长期显示成「已停止」，要切进去（attach 后重新 publish running）才看得到真实状态**——成因是网关侧起轮客户端完全不知情：待发队列 auto-run、定时任务、渠道消息、子代理唤醒都在网关侧开跑，而本端上一轮的 `publishSessionRunState(idle)` 还留在 map 里，把服务端的 running 永久压住（每次任意 session 的 publish 还会把整个 map 重放一遍，所以它压住的不止自己）。**`running` ↔ `paused` 之间刻意不剪**（本地 `paused`、服务端 `running` 等）：两者都是「存活态」，审批 / 提问刚弹出时网关往往还没落库 `paused`，此刻按「服务端优先」剪掉会让侧栏从「待处理」跳回「活跃」，用户找不到那张等着他批准的卡片；这条不对称是需求，不要为了「统一成服务端优先」抹平（本轮曾误写成「其余一律删」并已收窄）。**显示层不要自行分辨「服务端真在跑」与「服务端还没落库」**：team 的 `resolveDisplayedSessionStatus` 刻意保留本地 idle 优先（本端流刚结束时服务端往往还停在 running，那一刻由本地 idle 给即时反馈才是对的），分辨只发生在**快照刷新时**的剪除里。team 侧只补了第③条，第④条维持既有行为（本地存活优先于服务端 idle）——team 的 running 主要来自 `liveTreeRunStateOverrides`，localOverride 只是补充，两者不对称是有意的。回归：`session-run-state-overrides.test.ts`（含「本地已暂停、服务端还在跑 ⇒ 保留」）与 `use-team-session-list-runtime-state.test.tsx` 的「快照刷新时服务端已报 running」。**实时推送已就位（本轮新增）**：网关的 `setPersistedSessionStateStatus`（唯一写入口）在状态**真的变化**时发布 `session.state.changed`（`services/agent-gateway/src/session/session-state-events-bus.ts`，按旧值比较去重——该函数每轮被调用多次，不去重会把通道刷成噪声），经既有的 `/notification-events` WS 复用同一条带鉴权 / 心跳 / 退避重连的长连接下发；客户端在 `stores/notification-events.ts` 的 `onSessionStateChanged` 里转成 `publishSessionRunState`。**必须走这个入口而不是直接刷快照**：它只改那一行（`applyRunStateOverrideToSession`），整表重放会让陈旧覆盖借别人的事件复活（见上一条第 ③ 条）。周期兜底（`SESSION_LIST_REVALIDATE_INTERVAL_MS`）仍然保留，此时只作为推送丢失 / 断线期间的对账。改 `web-client` 的 `notification-events` 后记得 `bun run --filter @openAwork/web-client build`（mobile 按包入口 `dist/` 解析）。

- **会话显示状态必须按子树聚合，不能逐行照抄 `state_status`**（`utils/session/session-subtree-state.ts`；接线点：`hooks/workspace/useSessions.ts` 出口、`pages/sessions-page/SessionsPage.tsx` 的 `resolveDisplaySessions`）：`sessions.state_status` 只描述**这一条会话自己的回合**，而 `subagent` 派发的子代理是独立会话、在网关侧各跑一轮——父会话那一轮早已落库成 `idle`，于是侧栏出现「子代理还在跑、父会话显示已停止」，用户必须切进去（attach 后重新 publish running）才看得到真实状态。用户眼里父会话那一行代表的是**整棵子代理树**，所以显示值必须是「自身 + 全部后代」的聚合。四条口径：① **聚合方向单向**——只看后代，父在跑不把孩子标成在跑（孩子是独立执行体，往下传染会让每个子会话都亮绿点）；② **优先级 `running` > `paused` > `idle`**（子代理在等审批 ⇒ 父行「待处理」，比 `idle` 有意义）；③ **只聚合列表里真实存在的节点**——子会话被「昨天 00:00 起」窗口裁掉或不在当前过滤结果里时不凭空造 `running`，否则父行会一直亮着而用户找不到是哪个孩子；④ **必须放在 `useSessions` 出口而不是各页面**——侧栏树、顶栏标签、首页、会话管理页全都从会话列表派生，逐处聚合必漏，还会出现「侧栏活跃、顶栏已停」的自相矛盾；且必须在 `applyRunStateOverrides` **之后**，让本地流事件给出的 running 也能向上聚合（否则子代理起跑要等下一拍快照才让父行变活跃）。**只改 `state_status` 一个字段且值未变时保留原对象 / 原数组引用**：排序与最近活跃窗口判据取的仍是各自的 `updated_at`，`SessionCard` 等 memo 组件也不该白重渲染。会话管理页有自己的取数路径（不走 `useSessions`），因此它的 `resolveDisplaySessions` 必须保留同一套聚合，改一处不改另一处就是「同一批会话在两个页面显示不同」。team 侧不适用：team 子会话走 `team_parent_session_id`，其活跃度由 `liveTreeRunStateOverrides`（handoff / 节点状态）表达。回归：`session-subtree-state.test.ts`。

- **侧栏删除工作区必须「先删会话、再摘工作区」，且三条入口共用一套实现**（`components/layout/workspace/workspace-group-deletion.ts` + `use-workspace-group-deletion.ts`）：融合侧栏右键菜单、经典侧栏右键菜单、会话管理页统一走这条链路，文案与判定只有一份。四条不可动口径：① 删除目标是 `workspaceSessionIdsByGroupKey` 的**全量**会话 id，不是正在渲染的 `group.roots`——搜索态下 `roots` 只剩命中项，拿它当目标会「只删了搜到的几条、工作区却没了」；② 任一会话删除失败都**不**摘 `savedWorkspaces`——分组由「已保存工作区 ∪ 会话反推」而来，会话还在时只摘工作区不会让分组消失（下一次渲染就长回来），反而留下一个删不干净的孤儿分组；③ 逐条删除必须静默（`suppressToast`），结果由 hook 汇总成一条提示；④ 菜单文案必须区分「删除工作区及 N 个会话 / 移除工作区 / 删除未绑定分组」，只写「移除工作区」用户就不知道会话会不会跟着没。`WorkspaceDeleteConfirmDialog` 的 `sessionCount` 同样取全量，别传命中数。
- **「新建工作区」不得改写当前会话的工作区绑定**（`components/common/modal/use-workspace-picker-sources.ts` 的 `onCreateLocal` / `onCreateSsh`）：同一个工作区选择弹窗承载两种语义——「把当前会话切到这个工作区」（`onSelectLocal` / `onSelectSsh`，ChatPage 会 PATCH 会话 metadata）与「创建一个工作区供后续会话使用」（`onCreate*`，只登记 `savedWorkspaces` + 更新 `selectedWorkspacePath`）。**只要把两者合并，创建动作就会顺手把创建前活跃的会话搬进刚建好的空目录**——未绑定工作区的会话不受服务端「首次绑定后不可变」锁保护（`isSessionWorkspaceRebindingAttempt` 对 `workingDirectory` 为空一律返回 false），会被直接改写归属；已绑定会话则只会收到一个 409。三条口径：① 创建模式（`openLocal('create')` / 头部 ＋「新建工作空间」）一律走 `onCreate*`，缺省才回退 `onSelect*`（侧栏本来就不绑定会话，模型不变）；② SSH 弹窗同样要按入口区分（`SshWorkspacePickerModal` 的 `initialCreateMode` 只负责展开新建表单，落地语义仍由 `onCreateSsh` 决定）；③ 新增任何「新建工作区」入口时先确认它接的是哪个回调——接错就是一次静默的会话归属改写。回归：`use-workspace-picker-sources.test.ts` 的「新建工作空间入口走独立的创建收口」。

- **置顶与会话面板开关不得进入 `/settings/workspace-state` 的整包现场快照**（`stores/ui/workspace-state-sync.ts` 的 `UI_STATE_KEYS_OUTSIDE_WORKSPACE_SNAPSHOT` + `stripPerDeviceUiState`）：那份快照是**整包 LWW**，而这几个键的语义不是「现场」——`pinnedSessions` 是用户意图（跨端恢复），`reviewPanelOpened` 是**这一端**的现场，`workbenchLayoutMode` 的权威通道是显示偏好（留在快照里会变成两条通道写同一个键：现场回灌改掉它 → display 订阅把它当用户改动 → `localDirty` → 同步被推进「本地优先」分支）。留在快照里时，另一端的任意一次 UI 变化（切 tab、拖面板宽度、开文件）都会把整包推上去，把这一端刚置顶的会话覆盖成旧值（现场反馈：「桌面端置顶，Web 端加载 / 操作一次之后置顶没了」），也会把面板开关来回覆盖。三条不可动：① **读写两侧都要剔除**——只剔写侧不够，服务端记录是逐版本累积的，旧快照里一定带着这些键，回灌时会把它们写回本地；`merge` 是 `{...currentState, ...persistedState}`，剔除后当前内存值原样保留，正是要的语义。② 置顶改走**显示偏好通道**（`stores/settings/display-preferences-sync.ts`：`buildCurrentPayload` 带 `pinnedSessions`、`applyRemoteValues` 校验后 `setPinnedSessions`、订阅里**只在 `pinnedSessions` 变化时** `schedulePush`）。**不要**给服务端做并集合并：取消置顶无法用并集表达（下一次 GET 会把被取消的那条并回来）。③ 网关侧字段在 `user_display_preferences_v1`（`services/agent-gateway/src/user/user-display-preferences.ts`，`z.array(z.string())`）。回归：`workspace-state-sync.test.ts`（「推送的工作台快照不携带置顶与会话面板开关」「回灌历史快照时不得覆盖本端的置顶与会话面板开关」）、`display-preferences-sync.test.ts`（「远端置顶列表回灌到 uiState」「只有置顶变化才触发推送」）。

- **「本地优先」只能由「本地真的有用户改动」触发，不能由「读远端失败」触发**（`stores/settings/display-preferences-sync.ts` 的 `alignedWithRemote` / `buildPushPayload` / `bootstrapRemoteSync` 的 catch）：显示偏好的同步方向是「远端为权威」，只有两种情况允许把本机值推上去——本会话确实发生过用户改动（`localDirty`，由 `schedulePush` 置位，它自己也会写 `pendingPush`），或服务端**明确**没有记录（首次迁移）。四条不可动：① **启动 GET 失败不得写 `pendingPush`**。旧实现无条件写，于是新设备首次登录只要网络抖一下，下次启动就跳过 GET、拿本机的**出厂默认值**全量覆盖服务端（置顶清空、主题 / 布局 / 消息展示全部回退，而用户什么都没做）；跨账号（`ownerMismatch`）时更要把 `pendingPush` 显式置 false + `aligned: false`，否则会把上一个账号的本机值推给新账号。② **本机置顶不可信时 `buildPushPayload` 必须剔掉 `pinnedSessions`**，判据是 `alignedWithRemote || pinnedDirty`（`pinnedDirty` 由 `togglePinSession` 的订阅写入并持久化到 meta，跨重启保留——用户离线置顶后重启，那次改动仍是他的意图）。置顶是整包替换语义（服务端不做并集合并，否则取消置顶无法表达），一台从没读到过远端记录、用户也没在这台设备上改过置顶的机器，本机是空数组——它不是「用户取消了全部置顶」，而是「这台机器不知道用户置顶了哪些」；推上去等于把另一台设备的置顶不可逆地删掉。其余标量偏好不剔：用户看得见也能改回来，而置顶被空数组覆盖后连「哪几条被取消」都无从得知。③ **`alignedWithRemote` 只能由 GET 成功建立**，PUT 成功**不算**：推送成功只说明服务端接受了本端这份值（可能正因为未对齐而剔掉了置顶），把它当基线会让下一次推送立刻带上空置顶。跨重启靠 meta 的 `aligned` 字段延续，scope 变更 / 登出必须重置。④ **历史记录缺 `pinnedSessions` 要补推一次**（`backfillMissingPinnedSessions` + 独立标记 `pinnedBackfilled`，不与 `legacyBackfilled` 共用——那个标记一旦置位就再也不会补别的键）：该字段是后加进网关 schema 的，老记录里根本没有它，而 `applyRemoteValues` 对缺省字段的策略是「保留本机值」，新设备上就是空。补推**只在本机非空时**发生，且只提交缺失键。⑤ **本地优先分支（`hasLocalPendingChanges`）推送前必须先 `applyRemotePinnedOnly`**：这条分支不跑 `applyRemoteValues`，本机置顶还是「这台设备此前看到的」（新设备上就是空），直接全量推送会把另一台设备刚置顶的会话抹掉（现场：「A 端置顶，B 端登录后改个主题，A 端置顶没了」）。用户在本机显式改过置顶（`pinnedDirty`）时不并入——那是他的意图，LWW 覆盖。⑥ 「服务端无记录」分支要立刻把 `aligned: true` 写进 meta：本次已经确认没有远端基线，随后种子推送若失败，下次启动的 `pendingPush` 分支才敢跳过 GET 补推（否则未对齐设备一律要求先 GET，种子永远推不上去）。网关侧配套：`loadUserDisplayPreferences` 在整条 `safeParse` 失败时逐字段回收（`salvageDisplayPreferences`），单个字段值随版本演进失效（例如某个主题风格被移除）不该让整份记录作废——那会被客户端当成「无记录」而触发种子覆盖。回归：`display-preferences-pinned-cross-device.test.ts`（新设备 GET 失败不标记 pendingPush / 未对齐设备 pendingPush 不跳过 GET / 已对齐照常推置顶 / 缺键补推 / 本机空不补推 / 换账号清空置顶 / 现场回灌期间推送带的是远端置顶）、`settings-display-preferences-routes.test.ts` 的「单个字段非法时逐字段回收」。

- **融合布局的会话面板必须按视口三态呈现，不留死区**（`pages/chat-page/layout/use-fusion-chat-layout.ts` 的 `resolveFusionSidePanelPresentation`；渲染在 `FusionChatMainShell` 的 `sidePanelPresentation`）：`canDockSidePanel` 的门槛是 `min-width: 1180px`，而移动端底部面板要到 `<768px` 才渲染 —— 中间的 **768–1179px 曾经是彻底的死区**：顶栏「会话面板」按钮点下去 `reviewPanelOpened` 变成了 true，但没有任何容器渲染面板（现场反馈：「融合布局的会话面板无法打开」；桌面端默认窗口只有 1200px，与 Web 端并排各占半屏时正好落进这个区间）。四态口径：`docked`（≥1180 且非窄视口）/ `overlay`（其余非移动视口，浮层抽屉覆盖在对话区右侧、不挤压布局、不渲染拖拽手柄）/ `mobile`（<768，交给 `FusionMobileBottomPanel`）/ `hidden`（未启用 / 未展开 / 无会话 / 工作区放大态）。门控顺序固定：先判「该不该出现」，再按视口从宽到窄降级。配套两条：① `toggleReviewPanel` 的收起判据必须是**面板此刻是否真的可见**（`sidePanelVisible`），不能只看持久化偏好 `reviewPanelOpened` —— 否则偏好为 true 而面板不可见时，第一次点击只是把状态翻成 false，界面上什么都没发生（用户观感：按钮坏了）；② `resolveTerminalsSyncEnabled` 的 fusion 分支必须用同一个 `sidePanelPresentation`（`docked` 或 `overlay` 都算可见），自己拼 `reviewPanelOpened + canDockSidePanel` 会让浮层里的「后台任务」tab 永远空态。回归：`use-fusion-chat-layout.test.tsx`（overlay / mobile / 「偏好已展开但不可见时点击仍展开」）、`FusionChatMainShell.test.tsx`（overlay 渲染且 split 保持满宽）、`terminal-sync-visibility.test.ts`。

- **`/skills` 三栏工作台的列宽契约（左 296 / 中 1fr / 右 264，≤1360 两栏）**：三条不变量，每条都对应一个真机缺陷。① **同一元素上叠的两个类，后者的「作为 flex 项」规则不会自动给出 `display: flex`，且跨样式表的级联顺序不可信**——`.skills-search` 与 `.console-search` 挂在同一个 `div` 上，而 `.console-search` 只声明了 `flex: 1 1 220px`（它原本是给「搜索行放在工具条里」用的），于是输入框（`.console-field` 是 `width: 100%`）独占一行、「搜索」按钮被挤到第二行，整条 63px；现在 `.skills-col .skills-search`（带列前缀、特异性 0,2,0）显式 `display: flex` + `flex: none` + 输入框 `flex: 1 1 0; width: auto`，并把放大镜伪元素的 `left` 对齐到输入框内边界（同样带 `.skills-col` 前缀）。**不能退回单类名 `.skills-search`**：生产构建里共享的 `console-surfaces.css` 在独立 chunk 中晚于 `skills-page.css` 加载，同级特异性下 `.console-search` 的 `flex: 1 1 220px` 会反超 `flex: none`——搜索区被拉成 447px、列表滚动区只剩 227px（1100 宽设置页里只看得见 4 行，现场截图）。harness 入口因此**刻意按生产顺序**先导 `skills-page.css` 再导 `console-surfaces.css`，`skills-console-verify.mjs` 还额外断言 `flex-grow === '0'`。② **单行省略必须挂在自己的类上**——`.skills-row__name > span:first-child` 在带 ✓ 徽章时命中的是徽章，名字本体仍是 `white-space: normal`，`42crunch-api-security-testing` 这类长名折成两行、行高 52 → 70px，列表里长短名字参差；名字因此有自己的 `.skills-row__label`。③ **分页条在 296px 里必须分两段**（`.skills-pager__range` 区间行 + `.skills-pager__pages` 页码行，页码行居中、`‹ / ›` 只带 aria-label）——单行塞下「显示 1-24 / 共 356 + 5 个页码 + 上下页」时折成 3 行 70px，`console-spacer` 只剩 9px。配套两条口径：中列**正文**（`.skills-doc p/ul`、`.skills-detail__title-group`）按 760px measure 收窄（与 `/dispatches` 单栏同口径），`pre` 仍占满整列；右列元信息在本页改成**纵向行**（`console-meta__row` 的「82px 标签 + 值」在 264px 下会把 `claude-marketplace.anthropic-official` 折成 3 行）。另注：≤1360 的 `max-height: 480px` 内滚动**只作用于列表列**（`.skills-col--list`），加在 `.console-col__scroll` 上会让详情列变成「页面滚动里套一个 480px 滚动框」。真机验收：`harness/skills-console-verify.mjs`（7 宽度 × 明暗两套，量搜索行高 / 行高一致性 / 分页溢出与居中 / 正文词行 / 元信息行数 / 横向溢出 / 详情列内滚动）；结构契约（名字类名、分页两段、aria）在 `components/skills/skills-catalog-list.test.tsx`。

- **手机端会话侧栏抽屉的层级必须高于 ChatPage 移动端底部面板**（`components/layout/fusion/FusionSidebar.tsx` 的 `MOBILE_DRAWER_Z_INDEX` = 450）：抽屉此前是 `zIndex: 40`，而 `FusionMobileBottomPanel.css` 用 398（`position: fixed; inset: 0` 的**全屏遮罩**）/ 400（65vh sheet）/ 401（底部 tab 条）。`reviewPanelOpened` 是**持久化**偏好——手机上点过任一底部 tab（文件 / 浏览器 / 审查 / 会话概览）之后它就是 true，于是那块全屏遮罩会把整个会话侧栏整块盖住：用户点标题栏的「展开会话侧栏」后**界面毫无变化**，点哪里都是「关闭侧面板」，现场反馈就是**手机端融合布局无法切换会话**。**jsdom 不做层叠计算，既有单测（`FusionSidebarPanel.integration.test.tsx` 的「紧凑视口下点选会话后收起抽屉」）对这条缺陷完全免疫**（它只断言 DOM 存在与 store 变化），因此回归写在 `FusionSidebar.mobile-drawer-layering.test.tsx`：直接读 `FusionMobileBottomPanel.css` 取最大 z-index，断言抽屉层级大于它——改回 40 立刻变红（`expected 40 to be greater than 401`）。三条口径：① 上限刻意停在 **500**（全局待处理提示：审批卡 / 提问卡 / 通知面板）与 **1000**（从抽屉内部打开的工作区选择器、重命名弹窗）之下——抽屉是导航层，既不该吞掉待审批提醒，也不该盖住自己打开的模态；② 抽屉底部就是「新建会话」按钮，被底部 tab 条压住 40px 等于点不到，同一条修复顺带解决；③ 新增任何「手机端全屏遮罩」时先确认它的 z-index 低于 450，否则会重新把会话侧栏吞掉。
- **手机端「会话」入口在底部条最左，且绝不能进 tablist**（`panels/FusionMobileBottomPanel.tsx` 的 `fusion-mobile-bottom__tab--nav` + `panels/MobileSessionSwitcherSheet.tsx`）：在它之前，手机切会话只有两条路 —— 顶部已打开的标签、或标题栏那个不显眼的 `☰`（现场反馈：「手机端只有顶部的会话切换」）。新入口把「按工作区切换会话」放进拇指区：点开是底部 sheet，顶部一排工作区 chips、下面是该工作区的会话，选中即收起。五条口径：① **它不是第五个 tab**——那四个 tab 切换的是同一块侧面板的内容（共享 `activeTab` / `reviewPanelOpened`），而「会话」打开的是独立 sheet；写进 tablist 会让屏幕阅读器读出一个不存在的 tab，也让 `resolveMobilePanelTab` 多一个永不命中的分支。它渲染在 tablist **之外**，`role=button` + `aria-haspopup=dialog` + `aria-expanded`，回归 `FusionMobileBottomPanel.test.tsx` 的「不属于 tablist」直接断言 `getAllByRole('tab')` 仍是 4 个。② **两块浮层互斥**：打开任一方都必须关掉另一方（`onTabChange` 里也要关会话面板），否则遮罩与面板互相压住、点哪里都是「关闭」。③ **z-index 420 / 421**：高于底部 tab 条 401（否则遮罩盖不住它）、低于侧栏抽屉 450 与全局待处理提示 500（与上一条同一套层级账）。④ **行必须用 `BaseSessionRow`**：时间文案要它内部的 `useSessionRowClock` 按档位推进，忙碌行停 ticker 改显示「进行中」；自己 `formatSessionTime(updated_at)` 求值一次会冻在「刚刚」，直到下一次列表刷新 —— 而刷新在快照语义相等时保留旧数组引用，根本不会重渲染。⑤ **chips 的选中值存 `groupKey` 不存路径**（`localStorage['openawork:mobile-session-workspace-filter']`，写入前 `encodeURIComponent`）：`groupKey` 是 `(sshConnectionId, workspacePath)` 二元组的编码，两台主机上的同名目录是两个工作区，只存路径会让远端筛选串到本地分组。数据侧复用 `useSessions()` 的 `sessionTreeGroups`（多实例并发由 `loadSessionListSingleFlight` 压成一次），**不要**为了「省一个实例」把 20+ 个字段穿过三层 props 传进来。回归：`MobileSessionSwitcherSheet.test.tsx`（分组 / 嵌套缩进 / chips 筛选与持久化 / 选中回调 / 搜索保留祖先链 / 空态与错误态）。

- **移动端不继承桌面的右面板停靠偏好（`reviewPanelOpened` 是「两义键」）**（`pages/chat-page/hooks/use-mobile-review-panel-collapse.ts`，接线在 `ChatPage` 的 `isMobileViewport` 之后）：这个键在桌面端表示「右面板停靠常驻」（刷新后保持展开是有意的），在移动端却是「临时查看」——面板以 `presentation: 'fullscreen'`（经典布局）或 65vh 底部 sheet + 全屏遮罩（`FusionMobileBottomPanel`）呈现。同一个键承担两种语义必然在跨端 / 跨断点时错位：手机上点过任一底部 tab 就把 true 落盘，之后每次进 Chat 页都自动弹出面板 + 遮罩，用户看到的是「界面被占住、点哪里都在关面板」（与上一条 z-index 缺陷叠加时连会话侧栏都打不开）。判据刻意是**跨越边界**（`false → true`，首帧为 true 也算一次）而不是「本次挂载只跑一次」：后者会漏掉「桌面开着面板 → 把窗口缩到手机宽度」；前者也不会把用户手动展开的面板反复抢走——同一移动视口内 `isMobileViewport` 不再变化，effect 不再触发。**不要改成监听 `reviewPanelOpened` 变化去纠正**（会与用户手动展开打架），也不要与 `run-ensure-session.ts` 的「新建会话后复位」合并——那条管的是「新会话不继承上一会话的展开态」，职责不同。回归：`use-mobile-review-panel-collapse.test.ts`（首帧移动端 / 桌面不动 / 同视口重渲染不抢 / 桌面缩移动 / 再次跨断点）。

## 约定

- 页面组件保持轻量——业务逻辑放在 hooks 或 shared-ui 组件中。
- 禁止从 `dist/` 直接导入——使用 `@openAwork/*` workspace 包。
- 所有本地导入使用 `.js` 扩展名（NodeNext）。

## 浏览器基线

采用任何新的 Web 平台特性（CSS 属性 / JS API / HTML 元素）之前，先读
[`BROWSER-BASELINE.md`](./BROWSER-BASELINE.md)：那里定义了本产物的最低引擎版本
（Chrome 111 / Safari 16.2 / Firefox 121）、各运行时（含 Tauri WebView）的落地差异，以及
「可安全使用 / 必须带回退 / 禁止使用」三张清单。`vite.config.ts` 的 `build.target`
由该文档推导，两者必须保持一致。

## 常用命令

```bash
bun run --filter @openAwork/web dev        # Vite 开发服务器
bun run --filter @openAwork/web build      # 生产构建 → dist/
bun run --filter @openAwork/web test       # 全量单测（必须走这个入口）
```

> **跑测试必须带 `NODE_ENV=test`，不要直接 `npx vitest`。**
>
> `package.json` 的 `test` 脚本已用 `cross-env NODE_ENV=test` 固定。直接 `npx vitest run` 会继承
> shell 里可能存在的 `NODE_ENV=production`，于是 `react/index.js` 走 production 构建——而
> `react.production.js` **没有** `exports.act`（只有 `react.development.js` 有）。
> `@testing-library/react` 的 `act-compat` 因此回落到 `react-dom/test-utils` 的 `act`（React 19 已
> 移除它），最终报 `TypeError: React.act is not a function`，**整个 hook / 组件测试套件全部失败**
> （症状是连未改动的测试也挂）。
>
> 这个报错看起来像「仓库的 React 19 兼容性坏了」，实际只是调用方式不对。单文件调试同样要带：
> `npx cross-env NODE_ENV=test vitest run <file>`。

> **生产构建的 Node 堆上限是 5120 MB（不是 8192），改了要先在本机实测。**
>
> vite 构建（`tsc -b` + rollup + PWA）实测峰值约 **7.1 GB RSS**，而这台机器只有 20 GB：本机部署
> 脚本在暂存目录里跑构建时，峰值叠加网关（约 1.7 GB）、AILinkMarket 的 .NET 进程（约 4 GB）后
> 触发系统级 OOM，内核先杀网关 cgroup 里的 `chrome-headless`，再 SIGKILL 网关主进程 —— 现场就是
> 「构建退出码 1，服务被 systemd 判 oom-kill 后重启」。把上限降到 5120 后峰值降到约 **5.9 GB**，
> 少约 1.2 GB，构建结果与 8192 完全一致（chunk 名 / PWA 预缓存条目相同）。
>
> 不要继续往下压：3072 会在 rollup 阶段报
> `FATAL ERROR: Ineffective mark-compacts near heap limit` 直接失败；4096 能过，但离堆耗尽只剩
> 约 40 MB 余量（RSS 5.18 GB），任何一次依赖增大都会翻车。5120 是「实测最小可用值 + 一档余量」。
> 上界仍是内存安全阀：它只限制 V8 老生代，进程真实 RSS（含 esbuild / rollup 的原生内存）恰好
> 高出约 0.8–0.9 GB，因此 5120 对应的物理占用上限约 6 GB，不再把整机吃穿。

### 真实浏览器验收 harness（`harness/`）

`harness/` 是**开发期验收目录**，不参与构建、不被 `src/` 导入，用于在**真实 Chromium** 里
渲染真实组件，覆盖 jsdom 覆盖不到的部分（真实布局下的截断、真实引擎解析后的计算样式）。

**当前条目**：`skills-console-*`（三栏布局验收）、`tool-cards-entry.tsx`（工具卡片渲染）、
`console-proxy-verify.mjs`（注入脚本验收）。所有验收脚本都在**仓库根目录**执行，且都要带
`NODE_PATH=packages/browser-automation/node_modules`（`playwright` 只装在那个包里）。

- **`console-proxy-verify.mjs`**：注入脚本（`console-proxy.ts`）的真机验收。这类字符串注入
  的失败模式是「补了但没生效」——语法错误、方法名写错、忘了接 `postMessage`，全都不报错，
  表现只是「日志不出现」。`console-proxy.test.ts` 只能做清单式断言（脚本里出现了哪些劫持
  语句）；真机验收补上行为侧：注入 → 依次调 17 个 console 方法 + WebSocket / EventSource /
  sendBeacon → 断言每条都真的产生了 `postMessage`。**自带本地 http server，不需要先起 Vite**：

  ```bash
  NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/console-proxy-verify.mjs
  ```

涉及**布局 / 尺寸 / 省略号 / 主题变量解析**的改动仍然只能靠 `skills-console-verify.mjs`
或人工目测，不要凭 jsdom 断言声称已做真实浏览器验证。

`skills-console.html` + `skills-console-entry.tsx` 是「三栏工作台」的常驻用例（左列表 /
中详情 / 右元信息，数据来自 `skills-console-fixtures.ts`，24 条 / 共 356 条 / 第 1 页）；
配套断言脚本 `skills-console-verify.mjs` 默认打 `127.0.0.1:5199`（避免占用日常 dev 的
5173，可用 `SKILLS_HARNESS_URL` 覆盖），并把截图写到 `temp/`：

```bash
cd apps/web && bunx vite --port 5199 --strictPort      # 另开一个终端
NODE_PATH=packages/browser-automation/node_modules bun apps/web/harness/skills-console-verify.mjs
```

## 代码组织规则

### 文件体积与职责拆分

- 单文件行数上限为 1500 行。1300 行起评估拆分，超过 1500 行必须拆分，不以例外登记豁免。
- 按职责边界拆分：UI 渲染归独立子组件；数据获取与副作用归 `use*.ts` hook；纯计算与格式化归工具模块；常量、枚举与类型归对应的 `*.constants.ts`、`*.types.ts` 或现有目录约定。
- 页面子区域放入对应页面组件目录；跨页面组件放入 `src/components/` 或 `packages/shared-ui/`；与业务无关的纯展示组件优先放在 `shared-ui`。
- 单个渲染块超过 80 行或 JSX 嵌套超过 3 层时提取为独立组件。两个及以上页面或组件重复的 UI 片段按复用范围归并为共享组件。
- 大型页面按自治状态域拆分到 `hooks/` 与相邻功能 helper。`ChatPage` 的主组装层保持职责清楚，具体拆分约束和既有登记见 `docs/architecture/chat-page-split-plan.md`。
- 拆分出具有独立行为边界的 hook、工具或组件时，补充相称的单元测试。不要因为机械移动代码而要求每个文件必须先有独立测试。
- 不用注释分隔代替职责拆分，也不因暂时原因跳过已经明确需要的拆分。

## UI 设计规范

### 核心原则

- 设计质量与功能完整性并重。所有 UI 延续 E · Nebula 产品视觉和现有设计系统。
- 视觉方向、复杂布局或新的组件体系不明确时，查阅相关设计规范，并使用当前可用且适合任务的设计 skill。常规组件改动沿用现有模式和 token。

### 用户体验要求

- 交互元素提供清晰的 hover、active、focus 状态。
- 页面维持明确的信息层级，突出主操作，区分次级操作和辅助信息。
- 间距、字号和色彩遵循既有 design token，不引入无依据的魔法值。
- 为各功能实际涉及的状态提供 loading、empty、error 反馈，不能只覆盖 happy path。
- Web 页面支持响应式布局，最低支持 375px 宽度；可交互元素具备可见的键盘焦点样式。

### 执行约束

- 样式与功能同步交付，结合具体页面场景设计，不复制未经适配的通用布局。
- UI 改动提交前进行视觉自查，检查对齐、间距、色彩对比度和 WCAG AA 可访问性要求。
- 涉及共享 token、主题或基础组件时查阅 `packages/shared-ui/DESIGN-TOKENS.md`；其他改动优先检查目标组件及相邻实现。

## React 19 适配约定

> 项目运行在 `react@^19` + `babel-plugin-react-compiler@^1`（已在 `vite.config.ts` 启用，target=19）。
> 新代码必须遵循下列约束；存量代码可渐进式跟进，但不得新增反模式。

### 推荐写法

- **表单异步提交**：`<form action={fn}>` + `useActionState`。**同一组件**内直接用 `useActionState` 返回的第三个值（`isPending`）；**跨组件 / 设计系统按钮**才需要 `useFormStatus()` 读 pending 避免 prop drilling。参考实现：
  - `src/pages/misc/LoginPage.tsx` — 单组件 form
  - `src/components/onboarding/OnboardingModal.tsx`（`BrowserOnboardingLoginForm`）— 抽出独立子组件，让 step 切走时 `useActionState` 随 unmount 自动重置，避免旧 error 残留
  - `src/pages/team/runtime/tabs/tasks/ClarificationsPanel.tsx`（`PendingCard`）— 同一组件场景，直接用 `isPending` + 受控 `draft` 实现按钮 visual disabled
- **Context Provider**：直接 `<FooContext value={...}>`，不要再写 `<FooContext.Provider value={...}>`。
- **Ref 转发**：函数组件直接把 `ref` 当 prop 接收，**不要**再写 `forwardRef`。
- **乐观更新**：用 `useOptimistic` 替代手写 "先渲染目标态、错误回滚" 模式。
- **数据获取**：如果是一次性 Promise（模块级或 cache 层创建），优先 `use(promise)` + 父级 `<Suspense>`，不要在 `useEffect` 内 fetch + 手写 `setLoading` / `setError`。

### 反模式（禁止）

- ❌ `<FooContext.Provider>` —— 用 `<FooContext>`。**例外**：`react-router` 的 `UNSAFE_LocationContext.Provider` / `UNSAFE_RouteContext.Provider` 是库内部对象，必须保留 `.Provider` 写法。
- ❌ `forwardRef` 包装函数组件。
- ❌ `useFormState`（已弃用）—— 用 `useActionState`（从 `react` 导入，不是 `react-dom`）。
- ❌ `<form onSubmit={async (e) => { e.preventDefault(); setLoading(true); ... }}>` 三件套 —— 用 `<form action>` + `useActionState`。
- ❌ 手写大量 `useMemo` / `useCallback` / `React.memo` —— React Compiler 已自动处理；新代码默认不写，确实需要才补（少数热点 / 大列表稳定引用）。
- ❌ 启用 React Compiler 后直接 mutate state / props（`array.push(...)` / `obj.foo = ...`）—— 编译器以不可变性为前提推断依赖，必须返回新对象 / 新数组。
- ❌ 给 `use()` 传**在 render 中创建的 Promise** —— 会触发无限 Suspense 循环。Promise 必须来自模块级、缓存层或框架 loader。
- ❌ 把 `useActionState` 的 dispatch 从非 form 事件（如 `onClick`）触发 —— 会失去 FormData 语义和表单重置行为。

### 渐进迁移待办（参考）

> 下列数字由 `bun run check:react-compiler` 实测产出（2026-10-14），会随代码变动漂移，**以脚本输出为准**。

- 仍有 ~1800 处 `useMemo` / `useCallback` / `memo` 历史调用，其中 **719 处位于「文件全绿」**（编译器已接管，可评估清理）、1088 处位于有脱靶函数的文件中（**不能盲删**）。不要主动批量删除。
- 仍有 ~250 处手写 `isLoading` / `isPending` / `setLoading` 模式，遇到时优先评估是否能迁 `useActionState` / `useTransition`。
- 数据获取场景目前仍以 `useEffect + useState` 为主；迁 `use() + <Suspense>` 的 promise 缓存层**已就绪**（见下节），遇到新写的取数逻辑直接用它，不要在 render 内裸 `fetch()`。

### 清理手写 memo 前必须先验证编译器是否已接管

React Compiler 对无法优化的组件是**静默跳过**的（不报错、不中断构建）。实测脱靶率约 23%（1293 个函数编译成功 / 390 个脱靶），所以「编译器已接管 ⇒ 可删手写 memo」**不能凭感觉判断**：

- 在**已编译**的文件里删 memo：无害（编译器已接管）
- 在**脱靶**的文件里删 memo：性能回退；若该回调被 `useEffect` 依赖引用，还可能触发**无限渲染循环**

怎么处置取决于脱靶原因：

| 脱靶原因类别                                                                | 处置                                                                                                            |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 代码违规（渲染期读写 ref、改写 props / 参数、条件调用 Hook…）               | **可修**，修完编译器才会进来；收益大于删 memo                                                                   |
| `Existing memoization could not be preserved`（手写 memo 反而挡住了编译器） | **删掉手写 memo 即可解锁**，但要分两类（见下）                                                                  |
| 编译器能力缺口（`try/finally`、try 内值块…）                                | **可绕过**：把整段 `try/catch` **下沉到模块级普通函数**即可（实测有效，见下节）；仅 `import()` 属刻意懒加载不改 |

#### 删 memo 前先分清是哪一类

| 手写的是                            | 编译器行为                          | 处置                                      |
| ----------------------------------- | ----------------------------------- | ----------------------------------------- |
| `useCallback`（函数）               | 编译器会**自动 memoize 函数表达式** | ✅ 直接去掉包装，等价且安全               |
| `useMemo` 里是**对象 / 数组字面量** | 编译器会**自动 memoize 字面量**     | ✅ 直接内联展开                           |
| `useMemo` 里是**带循环的昂贵计算**  | 编译器**不会**自动 memoize 计算过程 | ⚠️ 去掉包装会变成每次渲染重算，需逐案评估 |

实测：`use-provider-catalog-actions.ts`（5 个 useCallback）与 `EditorTabBar.tsx`（8 个 useCallback）按此改造后均 0 脱靶、测试全绿、lint 无回归。剩余 24 处中 19 处所在文件含 `useMemo`，需按上表逐案判断，**不要批量删**。

用法：

```bash
# 全量报告：脱靶率 / 原因分类 / memo 调用点分布
bun run check:react-compiler

# 落盘报表，并与历史报表对比趋势
bun run check:react-compiler -- --json=compiler-report.json
bun run check:react-compiler -- --baseline=compiler-report.json

# CI 门禁：脱靶率超过阈值时退出码 1
bun run check:react-compiler -- --max-bailout-rate=0.25
```

构建口径的脱靶清单（只包含实际进入打包的文件，比脚本遍历目录更贴近线上）：

```bash
OPENAWORK_COMPILER_LOG=1 bun run --filter @openAwork/web build        # 脱靶逐条打到 stderr
OPENAWORK_COMPILER_LOG=report.json bun run --filter @openAwork/web build  # 另存 JSON 报表
```

编辑期由 `apps/web/eslint.config.mjs` 的 `react-compiler` 规则拦截**新增**反模式：存量违规文件在白名单里降级为 `warn`（不阻塞提交），其余一律 `error`。已接入 `bun run lint`（`lint:web`），随 `preflight` 在 pre-push 与 CI 中执行。

**但该规则有明显的能力边界，不能拿它当唯一依据**：

- **口径不同**：规则只上报严重级为 `InvalidReact` / `InvalidJS` 的诊断。同一份代码规则只报 25 处，而构建期脱靶 390 个函数——编译器自身的能力缺口规则并不上报。
- **版本不同代**：规则捆绑的编译器与构建实际使用的 `babel-plugin-react-compiler@1.0.0` 不是同一代，诊断严重级取值体系都不同（`InvalidReact`/`InvalidJS` vs `Error`/`Warning`/`Hint`/`Off`）。该插件目前只有 `19.1.0-rc.2`，没有与编译器 1.0.0 对齐的稳定版。
- **存在已知盲区**：规则**完全无法发现**下一节的「ref 按名字推断」类。

### 抑制指令的识别范围：按函数源码范围判定，挪位置没有出路

编译器（`babel-plugin-react-compiler` 的 `filterSuppressionsThatAffectFunction`）对
`react-hooks/exhaustive-deps` / `react-hooks/rules-of-hooks` 的抑制指令按源码范围判定：

- 指令在函数体内（哪怕离违规点很远、或只是注释里提到）→ **整个函数**退出优化；
- 文件顶部 `/* eslint-disable <rule> */` 且**无配对 `eslint-enable`** → 其后的**所有函数**全部退出优化（比原状态更糟）。

即「把指令挪到不碍事的位置」不存在。`apps/web` 的 lint 并未启用 `exhaustive-deps`
（`eslint.config.mjs` 只登记规则名），这些指令是纯历史包袱——正确做法是**直接删掉指令行**，
把「依赖为什么刻意省略」留在普通注释里。2026-10-14 已按此清掉 9 处（suppressed 归零）。

### 修复的「暴露效应」：每修一层，下一层才显现；总数会先升后降

编译器的报错按分析阶段递进：修掉前一类违规后，后续阶段才会跑到并暴露下一类。
实测本目录 2026-10-14 一轮修复：抑制指令清零后 390→405，ChatPage 声明序修复后 405→426，
最终 418（多为 `try/catch` 类能力缺口被翻出）。**判断进展要看单个函数是否从「未编译」
变为「已接管」（`check:react-compiler` 的 `files` 明细），不要只看总数**——修到最后一层
大概率撞上 `try/catch` / `finally` / `try` 内条件分支等编译器能力缺口，此时应停下登记、
不要继续重构业务代码。

### 「ref 按名字推断」会静默吃掉整个组件

React Compiler 默认开启 `enableTreatRefLikeIdentifiersAsRefs`，会把名字以 `Ref` 结尾的**成员访问**当作「渲染期访问 ref」，从而放弃优化整个组件——即使全文没有一次 `.current` 读取。

```tsx
// ❌ 成员访问：组件整体退出编译（Cannot access refs during render）
<button ref={props.pickerRef} />
<div ref={session.containerRef} />

// ✅ 先取出为局部变量：正常编译，行为完全等价
const { pickerRef } = props;
<button ref={pickerRef} />
```

已在 `ChatComposerModelControls.tsx` / `InteractiveTerminalView.tsx` 落地这个改法：两文件此前共 49 个脱靶事件、编译成功数为 0，改后编译成功 6 个函数、脱靶 0、自动注入 18 个 memo 值。

**变体：把成员访问塞进 `ref=` 也会触发，且与命名无关。**

```tsx
const hover = usePathHoverPreview();
<button ref={hover.setAnchorEl} />; // ❌ 脱靶（换成中性名字同样脱靶）
const { setAnchorEl } = hover;
<button ref={setAnchorEl} />; // ✅ 编译
```

`markdown-path-ref.tsx` / `modified-files-summary-card.tsx` 就是这一变体，解构后即解锁。

**另一个反直觉的坑：注释里写出 eslint 抑制指令的原文，会把该组件自己也排除掉**——编译器按文本匹配识别抑制注释。曾在 `App.tsx` 的注释里写过一次，直接多出 7 处脱靶。

**改动这类文件时不要把它「简化」回去**——两处代码都留了注释说明原因。这类盲区 eslint 规则查不出来（实测即使把 `environment.enableTreatRefLikeIdentifiersAsRefs` 显式设为 `true` 也无变化），只能靠 `check:react-compiler` 发现。

### 渲染期 ref 镜像的合法替代（ref 违规清零后的主战场）

「渲染期读/写 ref」被禁后，按读取点位置选替代，三者都已在本目录落地：

| 场景                                              | 改法                                                                                                                    | 实例                                                                                                                                              |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 读取点全在 effect / 事件回调 / 异步内             | 写下沉 `useEffect(() => { xRef.current = x; }, [x])`                                                                    | `use-chat-session-lifecycle.ts`（`messagesRef`）、`BuiltInBrowser.tsx`、`use-file-editor` 类 hook                                                 |
| 渲染期就要读「上一帧结果」（前缀复用 / 几何缓存） | 容器改惰性 state：`const [cache] = useState(() => new Map())`；写入收敛到模块函数以规避 `This value cannot be modified` | `chat-message-group-list.tsx`（4 个容器 + `ResizeObserver`）、`use-chat-render-data.ts`（模块级 `WeakMap` + 每实例 `useState(() => ({}))` token） |
| 成员访问被塞进 `ref=`                             | 解构为局部量（见上一节变体）                                                                                            | `markdown-path-ref.tsx`                                                                                                                           |

两条实测规律：

- **`ref=` 属性值可达范围内的 ref 读取会被判成渲染期访问**：把 `resizeObserverRef.current` 的读取挪进 ref 回调、或改用局部变量中转、或改名，都**无效**；只能让该读取不再经过 ref（本目录改为 state 容器承载）。
- state 容器方案里，新容器必须保留在使用它的既有 memo 依赖数组内（同实例恒等 ⇒ 运行时等价于不加），否则编译器退回 `Existing memoization could not be preserved`。已在 `chat-message-group-list.tsx` 代码内写明。

### 非 try 族脱靶的处置清单（2026-10-15 一轮：301 → 285）

try 族（259 个）是能力缺口、不可修。其余按下面三类处置，**后两类刻意不改**：

| 类别                                                     | 处置                                              | 说明                                                                                                                                                      |
| -------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CSS 变量做 key（`['--tint' as string]: v`）              | ✅ 断言移到整个对象（`{ ... } as CSSProperties`） | 4 个文件全部转为「已接管」，自动 memo 45~59 个值                                                                                                          |
| computed key 解构（`const { [id]: _x, ...rest } = obj`） | ✅ 浅拷贝 + `delete`                              | `QuickTerminalPanel`、`use-session-terminals`                                                                                                             |
| `for (;;)` 省略 test                                     | ✅ `while (true)` + 循环体末尾自增                | `useSessions`                                                                                                                                             |
| 默认参数位读 ref（`= xRef.current`）                     | ✅ 改可选参数 + 函数体内 `??` 兜底                | `use-settings-providers`                                                                                                                                  |
| 逻辑测试里的三元 / 可选链 / `!` 作赋值目标               | ✅ 拆成 if、或先落局部变量                        | `ChatComposer`、`ChatPageSections`、`OfficeThreeCanvas`                                                                                                   |
| 手写 memo 漏列依赖                                       | ✅ 按上面 ② 补上                                  | `ChatComposer` 补 `textareaRef` 后接管（memo 63）                                                                                                         |
| 动态 `import()`（8）                                     | ❌ 不改                                           | mermaid / docx / xlsx / chart / tauri webview 的**刻意懒加载**，改静态会把巨型依赖打进首屏                                                                |
| 对象 getter（8）                                         | ❌ 不改                                           | 它正是「延迟读 ref」的手段（见上表），改成普通属性会立刻触发 "Cannot access refs during render"                                                           |
| `team-runtime-reference-data.tsx` 的 8 个 useMemo        | ❌ 保留手写 memo                                  | 实测摘包装确实能接管（8 → 0），但**编译产物零 memo 缓存**，8 处聚合每次渲染重算，且 `baseSessions` 是 `useEffect` 依赖、引用每次变 → 属上表 ⚠️ 类，净损失 |

**暴露效应再次被验证**：修掉一层会翻出下一层——`OfficeThreeCanvas` 修掉 `posArr[i]! +=` 后翻出 14 处渲染期读 ref，全部按下表下沉 effect 后归零并自动 memo 25 个值。判断进展仍应看单个函数是否从「未编译」变为「已接管」。

#### try 族能力缺口可绕过：整段 `try/catch` 下沉到模块级函数

原先的结论是「能力缺口改代码无用，等版本升级」，**这个结论已被推翻**（2026-10-15 实测）：

把含 `try/catch` 的整段逻辑搬到**模块级普通函数**（非组件 / 非 hook），编译器就不再检查它，调用方随之转入「已接管」——错误处理一行没删，只是换了执行位置，语义逐字不变（"try 覆盖到哪"照搬，包括 catch 内的三元）。

```tsx
// ❌ 组件内：try 内的条件 / 三元 / 可选链都会报
//    "Support value blocks ... within a try/catch statement" → 整个组件脱靶
try { const r = JSON.parse(c); if (r?.t === 'x') { ... } } catch { }

// ✅ 模块级：编译器不检查普通函数，调用方恢复接管
function tryParse(text: string) { try { ... } catch { return null; } }
```

已按此法归零的两个文件：`ChatPageSections.tsx`（`tryCreateCompactionCard`）、
`channels-tab-content.tsx`（`loadCapabilityCatalogCountsOnce`、`saveChannelOnce`）。

两个配套要点：

- **三元 / 逻辑判断能放在 try 外的就先放外面**（如「选哪个请求」的 thunk），try 内只留会抛异常的 `await`，可少搬代码。
- **catch 参数不要在嵌套回调里被捕获**：`catch (e) { setState(prev => ... e ...); throw e; }` 会报
  "consistently local or context references"（同一变量既是 context 又是 local）。修法是先在回调**外**把文案算成常量，回调只捕获常量。

代价是搬移代码（每个函数约 10~50 行）并逐处核对异常边界，因此 259 处 try 族全量改造属**大工程**，需按文件收益排队，不要一次铺开。

#### 降本关键：同一文件里的 try/finally 往往高度重复，用「一个包装函数」批量吃下

盘点发现，多数文件的多个 try/catch/finally 是**同一个模板**——「置 pending → try → catch 映射错误文案 → finally 清 pending」。这种不需要给每处各写一个函数，只要下沉**一个**通用包装函数，把差异部分当 `run` 回调传入：

```ts
// 模块级：一个函数吃掉本文件所有同构的 try/catch/finally
async function runPendingActionOnce(ctx: {
  pending: PendingAction;
  fallbackMessage: string;
  setActionError: (m: string | null) => void;
  setPendingAction: (a: PendingAction | null) => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setPendingAction(ctx.pending);
  ctx.setActionError(null);
  try {
    await ctx.run();
  } catch (error) {
    ctx.setActionError(error instanceof Error ? error.message : ctx.fallbackMessage);
  } finally {
    ctx.setPendingAction(null);
  }
}
```

已确认适用：`PromptSnippetsPanel.tsx`（10 处，其中 6 处同构）、
`ChannelSubscriptionSettings.tsx`（7 处全部同构）、`desktop-web-access-section.tsx`（多数同构）。
差异项（是否忽略 abort、固定文案还是归一化文案、finally 收的是 pending 还是别的 loading 标志）
用可选的 `ignoreAbort` / `fixedErrorMessage` 字段或另起一个专用函数处理即可。

优先级建议：按「单文件 try 族数量」降序处理，前 25 个文件即占总量约四成。

**实测踩过的坑（务必照此实现）**：包装函数「不传 `onError` 就什么都不做」会把异常**吞掉**——原代码里 `try` 无 `catch` 意味着「异常向上抛」给表单就地展示，改写后必须显式 `throw error`。`SshWorkspacePickerModal` 因此被自家测试抓到一个失败用例（「新建失败时就地展示错误且不改动当前连接」），修法：

```ts
catch (error) {
  if (!ctx.onError) throw error;   // 没有错误处理器 = 调用方要「向上抛」的原语义
  ctx.onError(error);
}
```

结论：**改完这类文件必须跑对应测试**（`bun run --filter @openAwork/web test <文件>`），脱靶报表证明「编译器进来了」，测试才证明「行为没变」。

### 既有 memo 的依赖校验：`PreserveManualMemo` 两类差异与修法

ref 类违规清零后，编译器才会跑到既有 memo 的依赖校验，报 `Existing memoization could not be preserved`，并在 `description` 里给出「推断依赖 vs 源码依赖」原文。两类典型差异：

```tsx
// ① Inferred less specific property than source
//    推断 workspace，源码 workspace.searchFileIndex —— 「hook 返回对象上的方法调用」
//    会被推断成整个对象依赖（async 方法如 `await workspace.setWorkspace(...)` 同理）
workspace.searchFileIndex(root, {...})       // ❌ 依赖写 workspace.searchFileIndex 也不匹配
const { searchFileIndex } = workspace;      // ✅ 先取局部量，body 与 deps 都用它
searchFileIndex(root, {...})

// ② Inferred dependency not present in source
//    源码 deps 为 []，推断 textareaRef / setMessages ——
//    memo 内引用的 ref 对象、以及自定义 hook 返回的 setter 必须列入依赖
useCallback((text) => { textareaRef.current?.focus(); }, []);          // ❌
useCallback((text) => { textareaRef.current?.focus(); }, [textareaRef]); // ✅（ref 身份稳定，行为不变）
```

要点：hook 返回的方法/刷新函数若是 `useCallback` 包出来的，取成局部量后引用身份与原先完全一致，属等价改写；自定义 hook 返回的 setter 漏列依赖则是存量隐患（典型症状：provider 切换后仍沿用旧 key 计算），补上属修复。诊断命令：

```bash
node scripts/check-react-compiler-bailout.mjs --json=/tmp/report.json   # 全量
node -e "…babel + babel-plugin-react-compiler + logger…"                # 单文件打印 description
```

### 取数：`usePromiseValue` + `<Suspense>`

`use() + <Suspense>` 的 promise 缓存层已落地，新写的一次性取数（目录清单、静态配置、跨组件复用的同一份数据）直接用它，不要再 `useEffect` + `setLoading` / `setError`：

```tsx
// 模块级：缓存实例必须长期存活，在渲染期新建等于没有缓存
const agentCatalog = createPromiseCache<AgentInfo[]>({ ttlMs: 5 * 60_000 });

function AgentList() {
  const agents = usePromiseValue(agentCatalog, 'all', () => listAgents());
  return (
    <ul>
      {agents.map((a) => (
        <li key={a.id}>{a.name}</li>
      ))}
    </ul>
  );
}

// 上层必须有边界：挂起 → Suspense fallback，失败 → 错误边界
<Suspense fallback={<Spinner />}>
  <AgentList />
</Suspense>;
```

位于 `src/lib/async/`：`promise-cache.ts`（与框架无关，同一 key 只取一次）/ `use-promise-value.ts`（接 `use()`）。核心不变量是 `get()` **先同步写入缓存再启动取数**，因此重渲染拿到的是同一个 promise，`use()` 不会进入无限挂起循环。

不适用：轮询 / 实时数据、写操作（走 `useActionState`）、分页与乐观更新——本模块刻意保持最小，这类需求应单独评估。

## 禁止事项

- **attach 的自动清理只清「瞬时传输错误」，不得抹掉持久化的轮次失败提示**（`pages/chat-page/hooks/use-persisted-stream-error.ts` 的 `preserveDurableStreamError`，接线在 `run-session-attach-effect.ts` 的 `terminal` / `attached` / `no_active_stream` 三处与 `attach-reconnect-handler.ts` 的 `settleAsEnded`）：错误条（含上「继续对话」按钮）是**会话级持久化**的（`sessionStorage` `chat_stream_error_<id>`，5 分钟 TTL，见 `usePersistedStreamError`），但 attach 生命周期的 `setStreamError(null)` 会顺手把它从盘里 `removeItem` —— 现场就是「错误条只在当屏可见，切换会话或刷新后连同继续对话一起消失」。判据只有两类：瞬时传输噪声（`TRANSIENT_STREAM_ERROR_PATTERNS`，如「实时流连接已断开」）由连接层清掉；其余（轮次失败）只由**用户动作**清（「知道了」/ 发送新一轮 / 重试 / 继续）。配套两条：`setStreamError` 对**同值写入**直接跳过（否则 attach 反复调用会把 5 分钟 TTL 一直续期）；新增 attach 出口时不得退回 `setStreamError(null)`。回归：`ChatPage.session-switch.test.tsx` 的「会话仍被判为 running 时，attach 流程不得清掉已持久化的轮次失败提示」「刷新后（重新挂载）仍能看到上一轮的错误提示条」「切到别的会话再切回来，错误提示条仍在」与 `use-persisted-stream-error-persistence.test.ts` 的 `preserveDurableStreamError` 三例。
- 禁止移除 `useHasHydrated()` 守卫——会导致刷新时认证闪烁。
- 禁止在页面文件中直接写业务逻辑——提取到 hooks 中。
- 禁止从 `@openAwork/*/dist/` 导入——使用 workspace 入口点。
- **禁止把标签栏的自动排序结果写回 `tabs` 数组**（`components/layout/fusion/titlebar-tab-order.ts`）：`tabs` 同时承载打开顺序、拖拽结果与持久化顺序，`reorderTabs(from, to)` 的下标直接绑定在它上。排序只在渲染层派生；唯一的例外是用户开始拖拽时把当前视觉顺序固化一次（`applyTabOrder`），否则自动排序下拖拽会跳到错误位置。
- **置顶工作区与标签栏排序走显示偏好通道，不进 `/settings/workspace-state` 整包快照**：`pinnedWorkspaces` / `titlebarTabSortMode` 都在 `workspace-state-sync.ts` 的 `UI_STATE_KEYS_OUTSIDE_WORKSPACE_SNAPSHOT` 里。整包快照是 LWW，另一端任意一次 UI 变化都会把它们覆盖成旧值。`pinnedWorkspaces` 与 `pinnedSessions` 同为整包替换语义，推送前必须过 `pinnedWorkspacesDirty` / `aligned` 守卫（两个 dirty 标记刻意独立）。
- **删除会话必须剪掉列表的每一段，并摘掉指向它的置顶 id**（`hooks/workspace/useSessions.ts` 的 `forgetDeletedSessionsLocally`）：会话列表是**三段拼接**的（`mergedSessions` = 第一页 `sessions` + 置顶补齐 `pinnedExtraSessions` + 历史页 `extraSessions`）。只剪第一页时，一条「置顶但不在第一页」的会话会从补齐那段继续被渲染出来——现场反馈就是「删除置顶会话后行还在，而且仍排在组内最前，只有刷新页面才消失」（刷新丢掉这份内存态）。同一处必须把 id 从 `uiState.pinnedSessions` 摘掉：它指向的会话已不存在，留着只会在下一拍刷新与其它设备上继续打 404 补齐，还占着 `PINNED_SESSION_HYDRATE_LIMIT` 的名额；反过来——这份**全局**置顶状态的变化正是其它常驻实例（顶栏 / 首页 / 手机会话面板）剪掉各自 `pinnedExtraSessions` 的通道，所以漏掉它就会在别的实例里留下幽灵行。回归：`useSessions.test.tsx` 的「删除置顶补齐的会话后立刻从列表消失，并摘掉已失效的置顶 id」「删除『加载更早』页里的会话后立刻从列表消失」。

- **首页工作台（`/home`）的标题区必须渲染在 `.wb-canvas` 容器内部**（`pages/home/workbench/HomeWorkbenchPage.tsx`）：窄容器下把 `.wb-header` 切成纵向堆叠的规则挂在 `@container wb-canvas (max-width: 1080px)` 上，容器外的元素命中不了这条查询——小屏下 `.wb-title-block`（`min-width: 0`）会被右侧 `flex-shrink: 0` 的 `.wb-controls` 挤成 0 宽、标题逐字竖排（实测 375/768 下 header 高 907px 并横向溢出）。因此 `HomeWorkbenchHeader` 拆成两块：`HomeWorkbenchTopbar` 是 `.wb-scroll` 的直接子元素（吸顶、全宽，**不能**进容器），`HomeWorkbenchHeader` 必须留在 `.wb-canvas` 里（与画布内边距对齐）。回归：`home-workbench-page.test.tsx` 的「标题区必须渲染在 .wb-canvas 容器内，吸顶搜索条留在容器外」。另：`leftSidebarOpen` 不进工作台现场整包快照（`stores/ui/workspace-state-sync.ts` 的 `UI_STATE_KEYS_OUTSIDE_WORKSPACE_SNAPSHOT`）——它按视口语义（桌面 true = 侧栏常驻展开，紧凑视口 true = 模态抽屉打开），桌面推上去的 true 会在手机回灌时把刚自动收起的抽屉重新打开、整页盖住工作台。同一根因还有第二处：筛选控件此前只按视口折叠（`@media (max-width: 560px)`），而融合布局 641–1179 是 64px Rail + 行内 Panel（288–364px）占位，641px 视口下 `.wb-canvas` 内容宽只剩 ~190px——四颗筛选按钮（最小内容宽 ~289px）把 `.wb-scroll` 撑出横向滚动条（实测 641px 溢出 97px、700px 溢出 38px）。因此筛选区必须按**容器宽度**折叠：`@container wb-canvas (max-width: 440px)` 铺满（控件换行 + 筛选条铺满 + 下拉框铺满），`@container wb-canvas (max-width: 300px)` 让四颗按钮折成两行两列。回归：`home-workbench-width-contract.test.ts`。
