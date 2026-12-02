import { confirmAction } from '@openAwork/shared-ui';
import type { useBuddyVoicePreferences } from '../../../components/chat/companion/use-buddy-voice-preferences.js';
import { SettingsCardRow } from '../shared/settings-row.js';
import { SettingsToggle } from '../shared/settings-toggle.js';
import { SS, ST } from '../shared/settings-section-styles.js';

type BuddyState = ReturnType<typeof useBuddyVoicePreferences>;

interface CompanionMainControlsSectionProps {
  buddy: BuddyState;
}

interface ToggleRowProps {
  checked: boolean;
  description: string;
  label: string;
  onToggle: () => void;
}

/**
 * 单行 toggle，组合 shared/settings-row.tsx 的卡片式行容器与 shared/settings-toggle.tsx
 * 的统一开关。仅 main-controls section 内部使用，不导出。
 */
function ToggleRow({ checked, description, label, onToggle }: ToggleRowProps) {
  return (
    <SettingsCardRow title={label} description={description}>
      <SettingsToggle checked={checked} onChange={onToggle} ariaLabel={label} />
    </SettingsCardRow>
  );
}

/**
 * Buddy 主控制 section：5 个全局开关 + 恢复默认按钮。
 *
 * 这一步骤主要从 companion-tab-content 抽出 JSX。批次 3.3 在底部追加
 * 「恢复默认偏好」按钮——它只重置 preferences（hook 暴露的
 * resetPreferencesToDefault 内部走相同的 dirty tracking + 防抖 PUT 链路），
 * 不影响任何 Agent 绑定。
 *
 * 外层在 feature off 时会套禁用 wrapper（见 companion-tab-content），所以
 * 这里不感知 feature mode。
 */
export function CompanionMainControlsSection({ buddy }: CompanionMainControlsSectionProps) {
  const {
    enabled,
    muted,
    quietMode,
    reducedMotion,
    resetPreferencesToDefault,
    setEnabled,
    setMuted,
    setQuietMode,
    setReducedMotion,
    setVoiceOutputEnabled,
    voiceOutputEnabled,
  } = buddy;

  const handleResetClick = () => {
    void (async () => {
      const confirmed = await confirmAction({
        title: '恢复默认偏好',
        description: 'Buddy 的偏好设置将恢复为默认值，已绑定 Agent 的专属配置不受影响。',
        confirmLabel: '恢复默认',
        tone: 'danger',
      });
      if (confirmed) {
        resetPreferencesToDefault();
      }
    })();
  };

  return (
    <section style={SS} aria-labelledby="buddy-main-controls-title">
      {/* 只清 h3 默认的 marginTop；ST 自带的 marginBottom 必须保留，否则与改造前的盒模型不一致。 */}
      <h3 id="buddy-main-controls-title" style={{ ...ST, marginTop: 0 }}>
        主控制
      </h3>
      <ToggleRow
        checked={enabled}
        label="启用 Buddy 伴侣"
        description="关闭后，聊天页隐藏 Buddy，request-scoped companion prompt 也会停用。"
        onToggle={() => setEnabled((value) => !value)}
      />
      <ToggleRow
        checked={voiceOutputEnabled}
        label="启用本地播报"
        description="允许 Buddy 在关键短句上用本地 TTS 出声；不影响主开关。"
        onToggle={() => setVoiceOutputEnabled((value) => !value)}
      />
      <ToggleRow
        checked={muted}
        label="静音 Buddy"
        description="保留面板与 companion prompt，但阻止当前设备的可听播报。"
        onToggle={() => setMuted((value) => !value)}
      />
      <ToggleRow
        checked={quietMode}
        label="安静模式"
        description="减少环境提示与主动表达，只保留更克制的陪跑反馈。"
        onToggle={() => setQuietMode((value) => !value)}
      />
      <ToggleRow
        checked={reducedMotion}
        label="减少动效"
        description="在 Chat 页 companion shell 中降低动画强度，适合长时间停留。"
        onToggle={() => setReducedMotion((value) => !value)}
      />
      <div
        style={{
          marginTop: 4,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ fontSize: 11, lineHeight: 1.6, color: 'var(--fg-muted)', flex: '1 1 240px' }}>
          想清空一次性的实验性调整？把 Buddy 偏好恢复成出厂默认。Agent 绑定不会被动到。
        </div>
        <button
          onClick={handleResetClick}
          style={{
            height: 30,
            padding: '0 12px',
            borderRadius: 999,
            border: '1px solid var(--border-default)',
            background: 'transparent',
            color: 'var(--fg-default)',
            fontSize: 12,
            fontWeight: 700,
            cursor: 'pointer',
          }}
          type="button"
        >
          恢复默认偏好
        </button>
      </div>
    </section>
  );
}
