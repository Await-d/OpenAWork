/**
 * team 角色窗口墙验收 harness（真实 Chromium）。
 *
 * 覆盖 jsdom 覆盖不到的部分：卡片墙在**真实排版**下的
 *   - 头部标题是否被右侧提示挤掉（`flex` 收缩 + 无 `nowrap` 会直接裁字）；
 *   - 折叠 / 展开两态的卡高是否一致、展开态消息区是否正确滚到底；
 *   - 双栏布局（主对话 + 侧栏）在 1920 视口下的真实宽度分配；
 *   - 卡片内是否出现横向溢出（长英文 / 长路径 / 长数字）。
 *
 * 渲染的是真实组件（`TeamConversationLayerSidePanel` → `TeamMultiLayerCardWall`），
 * token 来自真实 `index.css`，不手写近似色。
 *
 * 运行方式见同目录 `README.md`。
 */
import { createRoot } from 'react-dom/client';
import type { ChatMessage } from '../src/components/conversation-runtime/messages/support.js';
import type { LayerMessages } from '../src/pages/team/conversation/extras/team-layer-messages.js';
import { TeamConversationLayerSidePanel } from '../src/pages/team/conversation/TeamConversationLayerSidePanel.js';
import {
  resolveTeamConversationMainPanelStyle,
  TEAM_CONVERSATION_DUAL_LAYOUT_STYLE,
} from '../src/pages/team/conversation/team-conversation-view-helpers.js';
import '../src/index.css';
import '../src/pages/team/runtime/styles/team-runtime.css';

const noop = (): void => undefined;

const LONG_LIST = `1. [researcher] 采集数据：从 Ubuntu CVE Tracker（可按 priority/status 过滤）、Ubuntu Security Notices、NVD 拉取当前未修复的 Critical/High CVE 列表，记录抓取时间。
2. [researcher] 筛选分级：按 Ubuntu priority、CVSS、是否有公开 PoC 或在被利用，影响 main 还是 universe 排序，挑出 Top 5~10 条。
3. [researcher] 逐条整理：受影响版本范围、触发条件、缓解/规避建议（如启用模块、防火墙收敛、可升级到的已修复版本）。
4. [reviewer] 交叉核验：对照 USN 与 NVD 确认状态未过期，剔除已修复或误报条目，标注数据回收时间。
5. [executor]（可选）按需生成一份当前可执行的加固 checklist。

约束：所有结论必须以可查证来源为准，标注查证日期；不得把「已修复但未推送」与「完全未修复」混为一谈。`;

function makeMessage(
  id: string,
  role: 'user' | 'assistant',
  content: string,
  offsetMs: number,
  agentId?: string,
): ChatMessage {
  return {
    id,
    role,
    content,
    createdAt: Date.UTC(2026, 10, 25, 13, 39) + offsetMs,
    ...(agentId ? { agentId } : {}),
  };
}

const RECEPTION_MESSAGES: ChatMessage[] = [
  makeMessage('r-1', 'user', '帮我梳理一下 Ubuntu 24.04 服务器上还没修的严重漏洞', 0),
  makeMessage('r-2', 'assistant', LONG_LIST, 30_000, 'reception'),
  makeMessage('r-3', 'assistant', '已把清单派发给规划层，稍后汇总。', 90_000, 'reception'),
];

const PM1_MESSAGES: ChatMessage[] = [
  makeMessage('p-1', 'user', '拆解上面的任务', 120_000),
  makeMessage(
    'p-2',
    'assistant',
    `已接收。按「采集 → 筛选 → 整理 → 复核」四段拆解，产出 Top 未修复漏洞清单。

**交接说明**
- 计划跑查哪些 spec 全部 14 条明确的与 9 条前校验结果（含 3 条边界语用）
- 请 PM2 执行完后把实际分发与计划核对一遍，缺失的部分需要落回 context
- 日志文件路径：/var/log/openawork/team/pm1-plan-2026-11-25.log`,
    150_000,
    'pm1',
  ),
  makeMessage(
    'p-3',
    'assistant',
    '派发顺序：先 researcher，再 reviewer，最后接待汇总。',
    180_000,
    'pm1',
  ),
  makeMessage(
    'p-4',
    'assistant',
    '若当日真实抓取因网络受限失败，请按 §8 与边界 1 统一交付「数据不可用」而不是勉强拼凑。',
    210_000,
    'pm1',
  ),
];

const LAYERS: LayerMessages[] = [
  {
    layer: 'reception',
    messages: RECEPTION_MESSAGES,
    sessionIds: ['session-reception-0001'],
    isActive: true,
    displayName: '接待',
    sourceLayer: null,
    sourceDisplayName: null,
  },
  {
    layer: 'pm1',
    messages: PM1_MESSAGES,
    sessionIds: ['session-pm1-0002'],
    isActive: false,
    displayName: 'PM1 规划',
    sourceLayer: 'reception',
    sourceDisplayName: '接待',
  },
];

/** 单栏容器：只渲染侧面板本体，验证面板内部布局。 */
function PanelCase({ label, width }: { label: string; width: number }) {
  return (
    <section className="harness-case" data-case={`panel-${String(width)}`}>
      <div className="harness-case__label">{label}</div>
      <div
        className="harness-case__panel"
        style={{ width, height: 620, display: 'flex' }}
        data-panel-width={width}
      >
        <TeamConversationLayerSidePanel
          activeLayer="reception"
          activeModelId="deepseek-v4"
          activeModelLabel="DeepSeek V4"
          activeProviderId="deepseek"
          currentSessionId="session-reception-0001"
          currentUserEmail="user@example.com"
          isOpen
          layers={LAYERS}
          mode="cards"
          onLayerSelect={noop}
          onOpenSession={noop}
          providerCatalog={new Map()}
          scrollRegionRef={{ current: null }}
        />
      </div>
    </section>
  );
}

/**
 * 双栏复刻：与 `TeamConversationView` 的真实容器样式一致
 * （`TEAM_CONVERSATION_DUAL_LAYOUT_STYLE` + `resolveTeamConversationMainPanelStyle('dual')`
 * + 侧栏自身的 `flex: 1 1 45%`）。
 *
 * 主对话区用占位块代替（它的内部布局由 chat 侧 harness 覆盖），
 * 这里只验证「两块的真实分配宽度」是否符合预期。
 */
function DualCase({ label, width }: { label: string; width: number }) {
  return (
    <section className="harness-case" data-case={`dual-${String(width)}`}>
      <div className="harness-case__label">{label}</div>
      <div
        className="harness-case__dual"
        style={{ ...TEAM_CONVERSATION_DUAL_LAYOUT_STYLE, width, height: 620, overflow: 'hidden' }}
        data-dual-width={width}
      >
        <div style={resolveTeamConversationMainPanelStyle('dual')} data-main-panel>
          <div className="harness-case__main-fill">主对话区占位</div>
        </div>
        <TeamConversationLayerSidePanel
          activeLayer="reception"
          activeModelId="deepseek-v4"
          activeModelLabel="DeepSeek V4"
          activeProviderId="deepseek"
          currentSessionId="session-reception-0001"
          currentUserEmail="user@example.com"
          isOpen
          layers={LAYERS}
          mode="cards"
          onLayerSelect={noop}
          onOpenSession={noop}
          providerCatalog={new Map()}
          scrollRegionRef={{ current: null }}
        />
      </div>
    </section>
  );
}

createRoot(document.getElementById('root')!).render(
  <>
    <PanelCase label="侧栏 480px（窄面板）" width={480} />
    <PanelCase label="侧栏 760px" width={760} />
    <PanelCase label="侧栏 1030px（1920 视口下的真实宽度）" width={1030} />
    <DualCase label="双栏 1670px（1920 视口 − 侧栏导航 250px）" width={1670} />
  </>,
);
