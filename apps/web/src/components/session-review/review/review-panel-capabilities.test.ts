import { describe, expect, it } from 'vitest';
import {
  CHAT_REVIEW_PANEL_CAPABILITIES,
  TEAM_OWNER_REVIEW_CAPABILITIES,
  resolveSharedReviewCapabilities,
} from './review-panel-capabilities.js';

describe('review-panel-capabilities', () => {
  it('Chat 宿主全部能力开启', () => {
    expect(CHAT_REVIEW_PANEL_CAPABILITIES).toEqual({
      artifacts: true,
      close: true,
      decide: true,
      reviewComments: true,
      revertBlock: true,
      sendComments: true,
    });
  });

  it('Team 本人只关闭收起能力，其余与 Chat 一致', () => {
    expect(TEAM_OWNER_REVIEW_CAPABILITIES).toEqual({
      ...CHAT_REVIEW_PANEL_CAPABILITIES,
      close: false,
    });
  });

  it('共享会话 operate 档位可提交审查决定与块回滚，其余能力仍关闭', () => {
    expect(resolveSharedReviewCapabilities('operate')).toEqual({
      artifacts: false,
      close: false,
      decide: true,
      reviewComments: false,
      revertBlock: true,
      sendComments: false,
    });
  });

  it('共享会话 view / comment / 未授权档位保持只读', () => {
    for (const permission of ['view', 'comment', null] as const) {
      expect(resolveSharedReviewCapabilities(permission)).toEqual({
        artifacts: false,
        close: false,
        decide: false,
        reviewComments: false,
        revertBlock: false,
        sendComments: false,
      });
    }
  });
});
