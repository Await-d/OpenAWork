import type { SharedSessionPermission } from '@openAwork/web-client';

/**
 * 审查面板的能力开关。
 *
 * 面板 UI 与数据层共用同一份实现，但不同宿主（Chat / Team 共享会话）对「能不能做」
 * 的授权不同：Chat 全开；Team 本人只读不可关闭；共享会话按权限档位——`operate` 可
 * 提交审查决定与块回滚（写路由已对 operate 开放），其余能力仍关闭。
 * 把开关集中在调用方解析成一份能力对象，避免面板内部到处判断角色或权限来源。
 */
export interface ReviewPanelCapabilities {
  /** 能否提交文件级审查决定（接受 / 拒绝 / 批量）。 */
  readonly decide: boolean;
  /** 能否回滚 diff 里的单块变更。 */
  readonly revertBlock: boolean;
  /** 能否查看与维护行级审查评论。 */
  readonly reviewComments: boolean;
  /** 能否把未解决评论发送到会话。 */
  readonly sendComments: boolean;
  /** 能否查看会话产物分区。 */
  readonly artifacts: boolean;
  /** 能否通过面板头部按钮收起面板。 */
  readonly close: boolean;
}

export const CHAT_REVIEW_PANEL_CAPABILITIES: ReviewPanelCapabilities = {
  artifacts: true,
  close: true,
  decide: true,
  reviewComments: true,
  revertBlock: true,
  sendComments: true,
};

export const TEAM_OWNER_REVIEW_CAPABILITIES: ReviewPanelCapabilities = {
  ...CHAT_REVIEW_PANEL_CAPABILITIES,
  close: false,
};

export function resolveSharedReviewCapabilities(
  permission: SharedSessionPermission | null,
): ReviewPanelCapabilities {
  // `operate` = 可写共享会话（网关的 shared 写路由按它鉴权）。`view` / `comment` 仍只读。
  const canOperate = permission === 'operate';
  return {
    artifacts: false,
    close: false,
    decide: canOperate,
    reviewComments: false,
    revertBlock: canOperate,
    sendComments: false,
  };
}
