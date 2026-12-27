# session-review — 会话级「文件变更 / 源代码」共享层

> 本目录承载 chat 与 team 共用的审查（文件变更）面板与源代码管理面板。
> 两个产品的入口壳不同，但面板本体、纯逻辑与 hooks 只有这一份。

## 目录

```
session-review/
├── review/          # 审查面板（会话级文件变更）
│   ├── ReviewPanelTab.tsx           # 面板主体（capabilities 可裁剪）
│   ├── ReviewPanel*.tsx / *.css     # Header / FileList / DiffPreview / 浮动条 / 评论 / 产物 …
│   ├── review-panel-*.ts            # 纯逻辑（分组 / 模型 / 块回滚 / 产物模型）
│   ├── review-comment-*.ts          # 审查评论锚点 / 消息 / 发送
│   ├── use-review-*.ts / useReviewPanelArtifacts.ts / use-review-comments.ts
│   └── review-panel-capabilities.ts # 能力契约（Chat / Team owner / 共享按权限）
└── source-control/  # 源代码管理面板（git 工作区）
    ├── SourceControlPanel.tsx / SourceControlHistory.tsx / BranchDrawer.tsx
    ├── source-control-model.ts
    └── use-source-control.ts
```

## 依赖约束

- ❌ 禁止 import `pages/chat-page/**`、`pages/team/**`（产品装配层）
- ✅ 允许 `@openAwork/*`、React、`components/common/**`、`utils/**`、本目录内模块
- Chat 侧 `pages/chat-page/panels/` 保留同名 **re-export stub**（`export * from '...'`），
  **不可删除**：chat 的既有 import 与测试依赖它（保持 chat 行为 / 接口 / 样式基线不变）

## 不变量（改动前必读）

- **`ReviewPanelCapabilities` 缺省值 = Chat 全量**（`CHAT_REVIEW_PANEL_CAPABILITIES`）。
  新增能力开关时缺省必须为 `true`，否则抽取前后 Chat 行为会漂移。
- **Chat 走薄包装**：`pages/chat-page/panels/FusionReviewTab.tsx` 只负责读
  `useUIStateStore.reviewPanelOpened`（`active` / 关闭态 waiting 替换 / `onClose`），
  面板本体在 `review/ReviewPanelTab.tsx`。
- **Team 走 `TeamFileChangesTab` / `TeamSourceControlTab`**：
  - owner 会话：能力 = `TEAM_OWNER_REVIEW_CAPABILITIES`（仅 `close:false`），数据走默认
    `sessionsClient.getFileChanges`；
  - 共享会话：能力 = `resolveSharedReviewCapabilities(permission)`——`operate` 开
    `decide` + `revertBlock`（写路由已对 operate 开放，数据仍按会话 owner 落库），
    `view` / `comment` 仍全只读；数据读走 `sessionsClient.getSharedFileChanges`
    （共享只读端点）；
  - 共享 `operate` 由 `TeamFileChangesTab` 注入写实现：`reviewFileChange` /
    `revertFileContent` 两个 props 透传到 `ReviewPanelTab` → 两个 hook（缺省 = owner 端点）。
    不要在 hook 里判断权限；能力关着时两个注入也不传；
  - 共享会话不挂载 `SourceControlPanel`（git 路由按用户 workspace allowlist 鉴权，不跨用户授权）。
- **`useReviewPanelFileChanges` 的 `loadFileChanges` 缺省 = owner 端点**；
  共享会话由调用方注入 `getSharedFileChanges`，不要改成在 hook 里判断权限。
- **CSS class 名与样式基线不可改**：`review-panel-*` / `fusion-side-panel__review-*` 被
  Chat 与 Team 两处共用，改样式会影响 Chat 基线。
- 共享层不读任何产品级 store（`useUIStateStore` 等），状态一律由宿主通过 props 传入。
- **跨端刷新**：审查决定 / 块回滚落库后网关发 `session.review.changed` 脏标记帧
  （`session/session-review-events-bus.ts`，按 userId 扇出到 owner + 共享接收者）；
  Team 的 `useTeamReviewRevision` 按 `sessionId` 过滤后立即 bump（不去抖）。
