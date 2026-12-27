import { CommandPalette, PermissionConfirmDialog } from '@openAwork/shared-ui';
import QuestionPromptCard from './common/display/QuestionPromptCard.js';
import { FloatingPermissionPrompt } from './layout/shared/FloatingPermissionPrompt.js';
import { LayoutTransitionOverlay } from './layout/shared/LayoutTransitionOverlay.js';
import { useLayoutShared } from './layout/shared/useLayoutShared.js';
import { useSessionListRevalidation } from './layout/shared/use-session-list-revalidation.js';
import { LayoutFusion } from './layout/fusion/LayoutFusion.js';
import { LayoutClassic } from './layout/LayoutClassic.js';

export interface LayoutProps {
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
  onOpenFile?: (path: string, options?: { line?: number; endLine?: number }) => void;
}

export default function Layout({ theme = 'dark', onToggleTheme }: LayoutProps = {}) {
  const shared = useLayoutShared(theme, onToggleTheme);
  // 会话列表在所有布局 / 视口下都可用（team 路由 + 窄视口下全局侧栏改为抽屉形态，
  // 不再被隐藏），因此只要登录就持续后台刷新会话列表。
  useSessionListRevalidation(Boolean(shared.accessToken) && Boolean(shared.gatewayUrl));

  return (
    <>
      <style>{`@keyframes toast-in { from { opacity:0; transform:translateY(10px); } to { opacity:1; transform:translateY(0); } }
@keyframes permissionSlideIn { from { opacity:0; transform:translateY(-12px); } to { opacity:1; transform:translateY(0); } }
@keyframes permissionPulse { 0%,100% { opacity:1; transform:scale(1); } 50% { opacity:0.6; transform:scale(1.35); } }`}</style>
      <CommandPalette
        commands={shared.paletteCommands}
        emptyLabel={
          shared.paletteQuery.trim().length >= 2
            ? '没有匹配的命令或会话'
            : '输入至少 2 个字符开始搜索'
        }
        isOpen={shared.isPaletteOpen}
        onClose={() => shared.setIsPaletteOpen(false)}
        onQueryChange={shared.setPaletteQuery}
        placeholder="搜索命令、会话内容…"
        query={shared.paletteQuery}
      />
      <FloatingPermissionPrompt onPendingChange={shared.setPendingPermissionIndicator} />
      {shared.pendingQuestion && !shared.isChatRoute && (
        <QuestionPromptCard
          answers={shared.pendingQuestionAnswers}
          errorMessage={shared.pendingQuestionReplyError ?? undefined}
          pendingAction={shared.pendingQuestionReplyStatus}
          request={shared.pendingQuestion}
          onDismiss={() => {
            void shared.replyPendingQuestion('dismissed');
          }}
          onSubmit={() => {
            void shared.replyPendingQuestion('answered');
          }}
          onToggleOption={shared.togglePendingQuestionAnswer}
        />
      )}
      <PermissionConfirmDialog
        open={shared.pendingConfirmDialog !== null}
        skillName={shared.pendingConfirmDialog?.skillName ?? ''}
        permissions={shared.pendingConfirmDialog?.permissions ?? []}
        trustLevel={shared.pendingConfirmDialog?.trustLevel ?? 'standard'}
        onConfirm={() => {
          shared.setPendingConfirmDialog(null);
        }}
        onCancel={() => {
          shared.setPendingConfirmDialog(null);
        }}
      />
      {/*
        终帧必须是 transform: none，不能写 translateY(0)。

        animation-fill-mode: both 会把终帧样式**永久**留在元素上，而任何非 none 的
        transform 都会让该元素成为其后代 position: fixed 的包含块。第 1 个子节点是
        FusionSidebar（手机端宽度为 0 + overflow: hidden），它的会话侧栏抽屉与入口按钮
        都是 fixed —— 一旦包含块变成这个 0 宽容器，抽屉就会被整体裁剪，手机端完全打不开
        会话列表（且 jsdom 测试无布局，测不出来）。
      */}
      <style>{`@keyframes layout-titlebar-slide-down { from { opacity:0; transform:translateY(-10px); } to { opacity:1; transform:none; } }
.layout-switch-wrapper > *:nth-child(1) { animation:layout-titlebar-slide-down 320ms cubic-bezier(0.22,0.61,0.36,1) both; animation-delay:0ms; }
.layout-switch-wrapper > *:nth-child(2) { animation-delay:50ms; }
.layout-switch-wrapper > *:nth-child(3) { animation-delay:100ms; }
.layout-switch-wrapper > *:nth-child(4) { animation-delay:150ms; }
.layout-titlebar-fusion { position: relative; z-index: 20; animation: layout-titlebar-slide-down 320ms cubic-bezier(0.22, 0.61, 0.36, 1) both; }`}</style>
      <LayoutTransitionOverlay />
      {shared.layoutMode === 'fusion' ? (
        <LayoutFusion shared={shared} theme={theme} onToggleTheme={onToggleTheme} />
      ) : (
        <LayoutClassic shared={shared} theme={theme} onToggleTheme={onToggleTheme} />
      )}
    </>
  );
}
