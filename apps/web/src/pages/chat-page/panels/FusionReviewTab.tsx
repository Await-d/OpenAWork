import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { CHAT_REVIEW_PANEL_CAPABILITIES } from '../../../components/session-review/review/review-panel-capabilities.js';
import { ReviewPanelTab } from '../../../components/session-review/review/ReviewPanelTab.js';
import type { ChangeScope, DiffViewMode, ReviewPanelContentState } from './review-panel-model.js';

export interface FusionReviewTabProps {
  readonly changeScope: ChangeScope;
  readonly diffViewMode: DiffViewMode;
  readonly gatewayUrl: string;
  readonly onChangeScope: (scope: ChangeScope) => void;
  readonly onChangeViewMode: (mode: DiffViewMode) => void;
  readonly onReviewMutated: () => void;
  readonly revision: number;
  readonly sessionId: string | null;
  readonly state: ReviewPanelContentState;
  readonly token: string | null;
}

export function FusionReviewTab(props: FusionReviewTabProps) {
  const reviewPanelOpened = useUIStateStore((s) => s.reviewPanelOpened);
  const toggleReviewPanelOpened = useUIStateStore((s) => s.toggleReviewPanelOpened);

  return (
    <ReviewPanelTab
      active={reviewPanelOpened}
      capabilities={CHAT_REVIEW_PANEL_CAPABILITIES}
      changeScope={props.changeScope}
      diffViewMode={props.diffViewMode}
      gatewayUrl={props.gatewayUrl}
      onChangeScope={props.onChangeScope}
      onChangeViewMode={props.onChangeViewMode}
      onClose={toggleReviewPanelOpened}
      onReviewMutated={props.onReviewMutated}
      revision={props.revision}
      sessionId={props.sessionId}
      state={reviewPanelOpened ? props.state : { kind: 'waiting', message: '等待会话上下文' }}
      token={props.token}
    />
  );
}
