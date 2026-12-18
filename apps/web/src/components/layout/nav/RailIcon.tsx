import React from 'react';

export interface NavItem {
  to: string;
  label: string;
  iconKey: string;
}

export interface RailItem {
  readonly to: string;
  readonly label: string;
}

export interface RailGroup {
  readonly id: string;
  readonly title: string;
  readonly items: readonly RailItem[];
}

export const railLabelCn: Record<string, string> = {
  About: '关于',
  Agents: '智能体',
  Bots: '数字同事',
  Channels: '渠道',
  Chat: '对话',
  Compare: '模型对比',
  Dispatches: '个人派工',
  Images: '图像',
  Schedules: '定时任务',
  Sessions: '会话',
  Settings: '设置',
  Skills: '技能',
  Tasks: '任务池',
  Team: '团队',
  Templates: '模板',
  Usage: '用量',
  Workflows: '工作流',
};

export const railGroups: readonly RailGroup[] = [
  {
    id: 'workspace',
    title: '工作区',
    items: [
      { to: '/chat', label: 'Chat' },
      { to: '/team', label: 'Team' },
      { to: '/sessions', label: 'Sessions' },
      { to: '/images', label: 'Images' },
    ],
  },
  {
    id: 'automation',
    title: '自动化',
    items: [
      { to: '/workflows', label: 'Workflows' },
      { to: '/schedules', label: 'Schedules' },
      { to: '/dispatches', label: 'Dispatches' },
      { to: '/tasks', label: 'Tasks' },
      { to: '/compare', label: 'Compare' },
      { to: '/skills', label: 'Skills' },
      { to: '/agents', label: 'Agents' },
      { to: '/bots', label: 'Bots' },
    ],
  },
  {
    id: 'ops',
    title: '运维',
    items: [
      { to: '/channels', label: 'Channels' },
      { to: '/usage', label: 'Usage' },
      { to: '/templates', label: 'Templates' },
    ],
  },
];

/** 顶部区块导航项：定时任务 / 技能 / 智能体 */
export const TOP_NAV_ITEMS: NavItem[] = [
  { to: '/dispatches', label: '个人派工', iconKey: 'Dispatches' },
  { to: '/tasks', label: '任务池', iconKey: 'Tasks' },
  { to: '/compare', label: '模型对比', iconKey: 'Compare' },
  { to: '/bots', label: '数字同事', iconKey: 'Bots' },
  { to: '/schedules', label: '定时任务', iconKey: 'Schedules' },
  { to: '/skills', label: '技能', iconKey: 'Skills' },
  { to: '/agents', label: '智能体', iconKey: 'Agents' },
];

/** 底部区块导航项：设置 */
export const BOTTOM_NAV_ITEMS: NavItem[] = [
  { to: '/settings', label: '设置', iconKey: 'Settings' },
];

const I = ({ d, children }: { d?: string; children?: React.ReactNode }) => (
  <svg
    width="17"
    height="17"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {d && <path d={d} />}
    {children}
  </svg>
);

export function railIcon(label: string) {
  switch (label) {
    case 'Tasks':
    case 'Dispatches':
      return <I d="M4 5h16v14H4zM8 9h8m-8 3h8m-8 3h4" />;
    case 'Bots':
      return (
        <I>
          <rect x="4" y="8" width="16" height="12" rx="3" />
          <path d="M12 4v4" />
          <circle cx="12" cy="4" r="1.5" />
          <circle cx="9" cy="14" r="1" />
          <circle cx="15" cy="14" r="1" />
        </I>
      );
    case 'Compare':
      return (
        <I>
          <rect x="3" y="5" width="7" height="14" rx="1.5" />
          <rect x="14" y="5" width="7" height="14" rx="1.5" />
          <line x1="6" y1="9" x2="7" y2="9" />
          <line x1="17" y1="9" x2="18" y2="9" />
        </I>
      );
    case 'Chat':
      return <I d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />;
    case 'Images':
      return (
        <I>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <circle cx="8.5" cy="10" r="1.5" />
          <path d="M21 15l-5-5L5 21" />
        </I>
      );
    case 'Sessions':
      return (
        <I>
          <line x1="8" y1="6" x2="21" y2="6" />
          <line x1="8" y1="12" x2="21" y2="12" />
          <line x1="8" y1="18" x2="21" y2="18" />
          <line x1="3" y1="6" x2="3.01" y2="6" />
          <line x1="3" y1="12" x2="3.01" y2="12" />
          <line x1="3" y1="18" x2="3.01" y2="18" />
        </I>
      );
    case 'Channels':
      return (
        <I>
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          <line x1="9" y1="10" x2="9" y2="10" />
          <line x1="12" y1="10" x2="12" y2="10" />
          <line x1="15" y1="10" x2="15" y2="10" />
        </I>
      );
    case 'Usage':
      return (
        <I>
          <line x1="18" y1="20" x2="18" y2="10" />
          <line x1="12" y1="20" x2="12" y2="4" />
          <line x1="6" y1="20" x2="6" y2="14" />
        </I>
      );
    case 'Schedules':
      return (
        <I>
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </I>
      );
    case 'Skills':
      return (
        <I>
          <path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.47 1.229 0 1.698l-1.568 1.568a1.1 1.1 0 0 0-.289.878l.31 2.208a1.1 1.1 0 0 1-1.271 1.271l-2.208-.31a1.1 1.1 0 0 0-.878.289l-1.568 1.568a1.2 1.2 0 0 1-1.698 0l-1.568-1.568a1.1 1.1 0 0 0-.878-.289l-2.208.31a1.1 1.1 0 0 1-1.271-1.271l.31-2.208a1.1 1.1 0 0 0-.289-.878L4.753 13.1a1.2 1.2 0 0 1 0-1.698l1.568-1.568a1.1 1.1 0 0 0 .289-.878l-.31-2.208a1.1 1.1 0 0 1 1.271-1.271l2.208.31a1.1 1.1 0 0 0 .878-.289l1.568-1.568a1.2 1.2 0 0 1 1.698 0l1.568 1.568a1.1 1.1 0 0 0 .878.289l2.208-.31a1.1 1.1 0 0 1 1.271 1.271z" />
          <circle cx="12" cy="12" r="3" />
        </I>
      );
    case 'Agents':
      return (
        <I>
          <rect x="3" y="4" width="7" height="7" rx="2" />
          <rect x="14" y="4" width="7" height="7" rx="2" />
          <rect x="3" y="13" width="7" height="7" rx="2" />
          <rect x="14" y="13" width="7" height="7" rx="2" />
        </I>
      );
    case 'Workflows':
      return (
        <I>
          <circle cx="6" cy="6" r="2" />
          <circle cx="18" cy="6" r="2" />
          <circle cx="12" cy="18" r="2" />
          <path d="M8 6h8" />
          <path d="M7 7.5 10.8 15" />
          <path d="M17 7.5 13.2 15" />
        </I>
      );
    case 'Team':
      return (
        <I>
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </I>
      );
    case 'Templates':
      return (
        <I>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <line x1="3" y1="9" x2="21" y2="9" />
          <line x1="9" y1="9" x2="9" y2="21" />
        </I>
      );
    case 'Settings':
      return (
        <I>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </I>
      );
    case 'About':
      return (
        <I>
          <circle cx="12" cy="12" r="9" />
          <line x1="12" y1="11" x2="12" y2="17" />
          <line x1="12" y1="7.5" x2="12" y2="7.51" />
        </I>
      );
    default:
      return (
        <I>
          <circle cx="12" cy="12" r="3" />
        </I>
      );
  }
}
