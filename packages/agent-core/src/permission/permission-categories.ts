import type { WorkspacePermissionAction } from './workspace-permission-config.js';

export interface PermissionCategoryMeta {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly defaultAction: WorkspacePermissionAction;
  readonly supportsPatterns: boolean;
}

export const PERMISSION_CATEGORIES: PermissionCategoryMeta[] = [
  {
    id: 'read',
    label: '读取文件',
    description: '读取工作区文件内容',
    defaultAction: 'allow',
    supportsPatterns: true,
  },
  {
    id: 'edit',
    label: '编辑文件',
    description: '修改现有文件（edit、patch）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'write',
    label: '写入文件',
    description: '创建或覆盖写入文件',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'bash',
    label: '执行命令',
    description: '运行 Shell 命令',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'glob',
    label: '文件列表',
    description: '列举工作区文件结构',
    defaultAction: 'allow',
    supportsPatterns: false,
  },
  {
    id: 'grep',
    label: '内容搜索',
    description: '搜索文件内容',
    defaultAction: 'allow',
    supportsPatterns: false,
  },
  {
    id: 'task',
    label: '子任务管理',
    description: '直接创建和更新任务记录',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'task_run',
    label: '子任务委派',
    description: '启动子代理执行委派任务（默认需用户批准；yolo 档位与 team 后台成员免审批）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'skill',
    label: '技能调用',
    description: '执行已安装的技能',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'mcp_call',
    label: 'MCP 工具',
    description: '调用外部 MCP 服务工具',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'mcp_manage',
    label: 'MCP 管理',
    description: '添加、修改、启停或移除 MCP 服务器配置（默认需用户批准）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'memory_manage',
    label: '记忆管理',
    description: '新增、修改或删除用户的长期记忆（默认需用户批准）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'skill_manage',
    label: '技能管理',
    description: '安装、卸载或启停技能（默认需用户批准）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'plugin_manage',
    label: '插件管理',
    description: '安装、卸载或启停网关插件（默认需用户批准）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'schedule_manage',
    label: '定时任务管理',
    description: '新建、修改、启停或删除定时任务（默认需用户批准）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'agent_manage',
    label: 'Agent 管理',
    description: '新建、修改或删除自定义 Agent（默认需用户批准）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'team_manage',
    label: '团队工作区管理',
    description: '新建、修改或删除团队工作区及其能力绑定（默认需用户批准）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'channel',
    label: '消息渠道发送',
    description: '向 Telegram、飞书、微信等消息渠道发送或回复内容',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'lsp',
    label: 'LSP 操作',
    description: '语言服务协议操作（重命名等）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'websearch',
    label: '网页搜索',
    description: '搜索互联网内容',
    defaultAction: 'allow',
    supportsPatterns: false,
  },
  {
    id: 'webfetch',
    label: '网页抓取',
    description: '抓取网页内容',
    defaultAction: 'allow',
    supportsPatterns: false,
  },
  {
    id: 'codesearch',
    label: '代码搜索',
    description: '语义化代码搜索',
    defaultAction: 'allow',
    supportsPatterns: false,
  },
  {
    id: 'code_exec',
    // 与 bash 同级风险，但审批规则无法用命令前缀表达（参数是一段 JS 源码），
    // 所以单独成类：默认 ask，且只能被显式授权。
    label: '执行代码',
    description: '执行模型生成的代码（run_code），可调用其它工具',
    defaultAction: 'ask',
    supportsPatterns: false,
  },
  {
    id: 'custom',
    label: '自定义工具',
    // 注意：这一类**不包含**未登记工具的兜底（那是 unclassified，且刻意不进本列表）。
    // 若把兜底也算进 custom，对 custom 整体 allow 就会静默覆盖未来所有新工具。
    description: '用户自定义或动态注册的工具',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'desktop_automation',
    label: '桌面自动化',
    description: '控制桌面浏览器操作',
    defaultAction: 'ask',
    supportsPatterns: false,
  },
  {
    id: 'desktop_control',
    label: '系统桌面控制',
    description: '控制本机系统桌面截图、鼠标和键盘',
    defaultAction: 'ask',
    supportsPatterns: false,
  },
  {
    id: 'external_workspace',
    label: '跨工作区访问',
    description: '访问当前会话绑定工作区之外的路径（需用户确认）',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
  {
    id: 'session',
    label: '会话管理',
    description: '重命名会话标题、切换或解绑会话工作目录',
    defaultAction: 'ask',
    supportsPatterns: true,
  },
];
