export type MemoryType =
  'preference' | 'fact' | 'instruction' | 'project_context' | 'learned_pattern';

export type MemorySource = 'manual' | 'auto_extracted' | 'api';

export interface MemoryEntry {
  id: string;
  type: MemoryType;
  key: string;
  value: string;
  source: MemorySource;
  confidence: number;
  priority: number;
  workspaceRoot: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryStats {
  total: number;
  enabled: number;
  disabled: number;
  bySource: Record<MemorySource, number>;
  byType: Record<MemoryType, number>;
}

export interface MemorySettings {
  enabled: boolean;
  autoExtract: boolean;
  semanticMaintenance?: boolean;
  /**
   * 低风险整理自动应用：完全重复的合并、过期 / 临时条目的归档在整理任务中直接生效（可回滚）；
   * 冲突与删除仍需用户确认。
   */
  autoApplySafeMaintenance?: boolean;
  maxTokenBudget: number;
  minConfidence: number;
  /**
   * 历史键名（持久化 JSON 的键，不可改名）：候选入队阈值。低于该值的候选按
   * `reviewLowConfidence` 决定「丢弃」还是「生成待确认提议」，不存在自动写入路径。
   */
  autoWriteMinConfidence: number;
  /** 低置信候选是否仍生成待确认提议（关闭时低于阈值的候选直接丢弃）。 */
  reviewLowConfidence: boolean;
}

/** 周期整理任务类型（与 agent-core 的 `MemoryJobKind` 同名同值）。 */
export type MemoryMaintenanceKind = 'daily_patrol' | 'weekly_semantic' | 'monthly_review';

/**
 * 整理报告：一次周期整理任务的产出摘要。
 *
 * 契约以后端 `@openAwork/agent-core` 的 `MemoryMaintenanceSummary` 为准，但这里
 * **全部字段都是可选的**，原因有二：
 * ① `autoApplied` 是后加的字段，历史报告落库时并不带它，旧数据反序列化出来就是缺字段，
 *    设置页必须容错而不是抛错；
 * ② 设置页只展示其中几个计数，没有必要为此把 agent-core 的运行时类型拉进 web 包。
 *
 * 特别注意 `autoApplied` 与 `proposalsCreated` 是**子集关系**：被自动应用的提议同样计入
 * `proposalsCreated`（提议确实创建了，只是随后立即被提交），所以两者不能相加。
 */
export interface MemoryMaintenanceReport {
  kind?: MemoryMaintenanceKind;
  /** 本次扫描的条目数。 */
  checked?: number;
  /**
   * 本次创建的提议条数（含随即被自动应用的那些）。
   *
   * 注意它不是本页「待确认」条数：自动生效的提议已经离开待确认队列。
   */
  proposalsCreated?: number;
  /** 本次因过期而作废的提议条数。 */
  expiredProposals?: number;
  /** 其中没有询问用户、由「低风险整理自动应用」直接生效的条数（⊆ `proposalsCreated`）。 */
  autoApplied?: number;
  duplicates?: number;
  conflicts?: number;
  transient?: number;
  notes?: string[];
}

export interface MemoryCreateInput {
  type: MemoryType;
  key: string;
  value: string;
  workspaceRoot: string;
}

export type MemoryLoadStatus = 'idle' | 'loading' | 'loaded' | 'error';
export type MemoryActionStatus = 'idle' | 'pending' | 'success' | 'error';

export interface MemoryActionFeedback {
  status: MemoryActionStatus;
  message: string | null;
}

/** 列表的类型筛选：「全部」或某个具体类型（服务端 `type` 参数）。 */
export type MemoryTypeFilter = 'all' | MemoryType;

/** 列表的启用状态筛选（服务端 `enabled` 参数）。 */
export type MemoryEnabledFilter = 'all' | 'enabled' | 'disabled';

export type MemoryLoadMoreStatus = 'idle' | 'loading';

export interface UseMemoryManagementResult {
  /** 当前已加载的条目（首屏一页 + 「加载更多」累加的部分）。 */
  memories: MemoryEntry[];
  loadStatus: MemoryLoadStatus;
  loadError: string | null;
  /**
   * 同过滤条件下的**全量**条数（服务端 COUNT）。
   *
   * 与 `stats.total` 是两件事：后者是「这个用户一共有多少记忆」，与搜索 / 筛选无关，
   * 概览卡用它；这里带当前过滤条件，页脚「已显示 N / 共 M 条」用它。
   */
  total: number;
  /** 是否还有下一页（已加载条数 < `total`）。 */
  hasMore: boolean;
  loadMoreStatus: MemoryLoadMoreStatus;
  /** 「加载更多」的失败文案；失败时既有条目保持不动，只有这一行提示。 */
  loadMoreError: string | null;
  /** 再取一页并追加到当前列表末尾。 */
  loadMore: () => Promise<void>;
  stats: MemoryStats | null;
  statsStatus: MemoryLoadStatus;
  settings: MemorySettings;
  settingsStatus: MemoryLoadStatus;
  actionFeedback: MemoryActionFeedback;
  clearActionFeedback: () => void;
  refreshMemories: () => Promise<void>;
  refreshStats: () => Promise<void>;
  createMemory: (input: MemoryCreateInput) => Promise<void>;
  deleteMemory: (id: string) => Promise<void>;
  updateMemory: (id: string, value: string) => Promise<void>;
  extractMemories: () => Promise<void>;
  updateSettings: (patch: Partial<MemorySettings>) => Promise<void>;
  /** 搜索框里的即时文本（防抖后才发给服务端）。 */
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  typeFilter: MemoryTypeFilter;
  setTypeFilter: (filter: MemoryTypeFilter) => void;
  enabledFilter: MemoryEnabledFilter;
  setEnabledFilter: (filter: MemoryEnabledFilter) => void;
}
