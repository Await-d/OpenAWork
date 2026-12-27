/**
 * 源代码管理面板 — 纯展示模型
 * ────────────────────────────
 *
 * 只做三件事：把双轴状态**分组**、把状态字母**翻译**成徽标、把行数/冲突**汇总**成
 * 头部计数。全部是纯函数，方便单测，也让面板组件只负责渲染。
 *
 * 术语与方案文档一致（禁止混用）：**未暂存 / 已暂存 / 合并更改（冲突）**。UI 里
 * 不出现「接受 / 拒绝」——那是会话归属轴的词，两轴语义不同（见方案 §3.1）。
 */

import type { FileTreeNode } from '../../../components/common/modal/WorkspacePickerModal.js';

import type {
  GitBlameLineView,
  GitBranchEntryView,
  GitChangeEntryView,
  GitCommitEntryView,
  GitConflictSideView,
  GitConflictStateView,
  GitDiffScopeView,
  GitFileStatusView,
  GitOperationView,
  GitStatusView,
} from '@openAwork/web-client';

/**
 * diff 比较轴固定为「工作区 ↔ HEAD」。
 *
 * 理由：这是用户点开一个文件时真正想看的「相对上次提交的净改动」。只取
 * `worktree-vs-index` 会让已暂存文件显示空白（D-4），只取 `index-vs-head` 又会
 * 漏掉未暂存修改。空仓库由网关自动回落到 `--cached`（等价「暂存区 vs 空树」）。
 */
export const SOURCE_CONTROL_DIFF_SCOPE: GitDiffScopeView = 'worktree-vs-head';

/** 面板分组：顺序即渲染顺序（冲突置顶，因为它必须先被处理）。 */
export interface SourceControlGroups {
  readonly conflicted: readonly GitChangeEntryView[];
  readonly staged: readonly GitChangeEntryView[];
  readonly unstaged: readonly GitChangeEntryView[];
}

export interface SourceControlSummary {
  readonly total: number;
  readonly staged: number;
  readonly unstaged: number;
  readonly conflicted: number;
}

/** 冲突条目：只要任一侧是 conflicted，或有 conflict 种类，就算冲突。 */
export function isConflicted(entry: GitChangeEntryView): boolean {
  return (
    entry.conflict !== undefined || entry.index === 'conflicted' || entry.worktree === 'conflicted'
  );
}

/**
 * 已暂存：索引侧有内容且不是冲突。
 *
 * 冲突条目**不算可提交内容** —— 未解决的冲突会让 `git commit` 必然失败，把它算进
 * 「已暂存」只会让提交按钮亮着却提交不了（网关侧 `isStagedEntry` 同一口径）。
 */
export function isStaged(entry: GitChangeEntryView): boolean {
  if (isConflicted(entry)) return false;
  return entry.index !== null && entry.index !== 'ignored';
}

/** 未暂存：工作区侧有内容且不是冲突（`ignored` 永远不该出现在面板里）。 */
export function isUnstaged(entry: GitChangeEntryView): boolean {
  if (isConflicted(entry)) return false;
  return entry.worktree !== null && entry.worktree !== 'ignored';
}

/**
 * 分组。
 *
 * 同一个文件可能**同时**出现在「已暂存」和「未暂存」两段（`MM`：暂存后又改）。
 * 这是 git 的真实语义，不是重复 —— 面板必须让用户分别看到并分别操作。
 */
export function groupGitEntries(entries: readonly GitChangeEntryView[]): SourceControlGroups {
  const conflicted: GitChangeEntryView[] = [];
  const staged: GitChangeEntryView[] = [];
  const unstaged: GitChangeEntryView[] = [];

  for (const entry of entries) {
    if (entry.worktree === 'ignored') continue;
    if (isConflicted(entry)) {
      conflicted.push(entry);
      continue;
    }
    if (isStaged(entry)) staged.push(entry);
    if (isUnstaged(entry)) unstaged.push(entry);
  }

  return { conflicted, staged, unstaged };
}

/**
 * 汇总计数。
 *
 * `total` 是**文件数**（按 path 去重），不是分段条目数：`MM` 文件同时出现在暂存段
 * 与未暂存段，分段相加会把它算两次，头部徽标就会显示「4 个改动」而实际只有 3 个
 * 文件（VS Code 的徽标同样是文件数）。
 */
export function summarizeEntries(entries: readonly GitChangeEntryView[]): SourceControlSummary {
  const groups = groupGitEntries(entries);
  const filePaths = new Set<string>();
  for (const group of [groups.conflicted, groups.staged, groups.unstaged]) {
    for (const entry of group) filePaths.add(entry.path);
  }
  return {
    total: filePaths.size,
    staged: groups.staged.length,
    unstaged: groups.unstaged.length,
    conflicted: groups.conflicted.length,
  };
}

/**
 * 单侧状态 → porcelain 字母。
 *
 * 用字母而不是中文，是为了和 `git status` 的肌肉记忆对齐（用户在终端看到的也是
 * `M` / `A` / `D`）。中文只出现在 `describeStatus` 的 tooltip 里。
 */
export function formatStatusCode(status: GitFileStatusView | null): string {
  switch (status) {
    case 'added':
      return 'A';
    case 'modified':
      return 'M';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    case 'copied':
      return 'C';
    case 'typechanged':
      return 'T';
    case 'untracked':
      return '?';
    case 'conflicted':
      return 'U';
    case 'submodule':
      return 'S';
    case 'ignored':
      return '!';
    default:
      return '';
  }
}

/**
 * 双轴徽标：`XY`（X = 索引侧，Y = 工作区侧，空位用 `·` 占位）。
 *
 * `MM` / `AM` / ` M` 这些组合是 git 的原生表达，用户能一眼看出「哪一侧有内容」。
 * 两侧都空时返回空串（不该发生，但不制造假徽标）。
 */
export function formatEntryBadge(entry: GitChangeEntryView): string {
  if (isConflicted(entry)) return 'UU';
  const index = formatStatusCode(entry.index) || '·';
  const worktree = formatStatusCode(entry.worktree) || '·';
  if (index === '·' && worktree === '·') return '';
  return `${index}${worktree}`;
}

/** 状态的中文说明（tooltip / 读屏）。 */
/**
 * 这个未跟踪条目是不是「整个目录」。
 *
 * 判据只有一条：路径以斜杠结尾。`git status --porcelain=v2 --untracked-files=normal`
 * 会把未跟踪目录**聚合成一条** `? node_modules/`（实测），尾斜杠是它唯一的标记。
 *
 * 为什么面板必须知道这件事：忽略一个目录等于忽略它**整个子树**（包括以后新加的
 * 文件），而忽略一个文件只影响那一个。按钮文案不区分，用户会以为只忽略了眼前这条。
 */
export function isDirectoryEntry(entry: GitChangeEntryView): boolean {
  return entry.path.endsWith('/') || entry.path.endsWith('\\');
}

/**
 * 「忽略」按钮的文案与说明。
 *
 * 目录版必须说清「整个目录」—— 这是唯一会让用户改变决定的信息。
 */
export function formatIgnoreAction(entry: GitChangeEntryView): { label: string; title: string } {
  if (isDirectoryEntry(entry)) {
    return {
      label: '忽略目录',
      title: `把 ${entry.path} 整个目录加入 .gitignore（包含以后新增的文件）`,
    };
  }
  return { label: '忽略', title: `把 ${entry.path} 加入 .gitignore（不再显示这个文件）` };
}

/** 建树过程中的中间节点。 */
interface TreeNode {
  readonly dirs: Map<string, TreeNode>;
  readonly files: GitChangeEntryView[];
}

/** 树里的一行：要么是目录，要么是文件。 */
export type SourceControlTreeRow =
  | {
      readonly kind: 'dir';
      /** 目录的完整路径（无尾斜杠），用于 key 与折叠态。 */
      readonly path: string;
      /** 末段名（显示用）。 */
      readonly name: string;
      readonly depth: number;
      /** 子树里的文件总数（目录行右侧显示）。 */
      readonly fileCount: number;
      /** 子树求和；有子项算不出来时为 `null`（此时不显示汇总行数）。 */
      readonly additions: number | null;
      readonly deletions: number | null;
    }
  | {
      readonly kind: 'file';
      readonly entry: GitChangeEntryView;
      readonly name: string;
      readonly depth: number;
    };

/**
 * 把平铺的文件清单折成树。
 *
 * 三条刻意的规则：
 *
 * 1. **单链目录名合并**（`a/b/c.ts` 且 `a`、`b` 都只含一个子目录时，合成一行
 *    `a/b/`）。否则一个 `src/utils/format/date/index.ts` 会独占五行只含一个子项的
 *    空壳目录。**但目录行与文件行始终都保留** —— 只改一个文件时，用户需要看得到
 *    它属于哪个目录。（VS Code 会进一步压成单行 `a/b/c.ts`；这里刻意不压。）
 * 2. **目录排在前、同级按名称排序**，文件在后 —— 目录是容器，混排会让层级看不出来。
 * 3. **目录行的行数是子树求和**，但**只在所有子项都有行数时才显示**：部分子项是
 *    二进制 / 超大文件时求和会给出一个偏小的数字，那比不显示更误导。
 *
 * `collapsed` 是被折叠的目录路径集合；被折叠的目录**不产出子行**（但仍产出目录行本身）。
 */
/**
 * 把变更清单折成 `FileTreeNode[]`，交给文件目录面板同一套 `FileTreeView` 渲染。
 *
 * 与 `buildEntryTree` 的区别只在**产出形态**：那个产出扁平的 `{kind, depth}` 行
 * 数组（自带缩进），这个产出嵌套的树节点（缩进由 `FileTreeRow` 按 depth 算）。
 * 之所以两个都留：
 *
 *  - `buildEntryTree` 是**纯数据**表达，单测断言折叠 / 压平 / 子树求和都在它上面写；
 *  - `buildEntryTreeNodes` 是**渲染契约**表达，多了 `trailing`（徽标 / 行数 / 按钮），
 *    而且节点是嵌套的，适合直接喂给 `FileTreeView`。
 *
 * 两者共享同一套压平与排序规则（`buildEntryTree` 内部复用），不会漂移。
 *
 * `renderTrailing` 由调用方提供：模型层不知道「暂存按钮长什么样」，也不该知道。
 */
export function buildEntryTreeNodes(
  entries: readonly GitChangeEntryView[],
  renderTrailing?: (entry: GitChangeEntryView) => React.ReactNode,
): FileTreeNode[] {
  // 先借扁平行拿到「压平后」的结构，再把它折回嵌套节点 —— 压平 / 排序 / 单链合并
  // 的规则只有一份（在 buildEntryTree 里），这里不重复实现。
  const rows = buildEntryTree(entries, new Set());
  const roots: FileTreeNode[] = [];
  /** 每一层的「当前父目录」，按 depth 索引。 */
  const stack: FileTreeNode[] = [];

  for (const row of rows) {
    // depth 回退时截断栈：row.depth 指向它的父目录位置。
    stack.length = row.depth;
    const parent = row.depth === 0 ? undefined : stack[row.depth - 1];
    const siblings = parent?.children ?? roots;

    if (row.kind === 'dir') {
      const node: FileTreeNode = {
        children: [],
        name: `${row.name}/`,
        path: row.path,
        type: 'directory',
      };
      siblings.push(node);
      stack[row.depth] = node;
      continue;
    }

    siblings.push({
      name: row.name,
      path: row.entry.path,
      type: 'file',
      ...(renderTrailing === undefined ? {} : { trailing: renderTrailing(row.entry) }),
    });
  }

  return roots;
}

export function buildEntryTree(
  entries: readonly GitChangeEntryView[],
  collapsed: ReadonlySet<string>,
): SourceControlTreeRow[] {
  const root: TreeNode = { dirs: new Map(), files: [] };

  for (const entry of entries) {
    // 目录条目（未跟踪的 `node_modules/`）本身就是叶子，不当成分隔符处理。
    const isDirEntry = entry.path.endsWith('/') || entry.path.endsWith('\\');
    const segments = entry.path.replace(/\/+$/, '').split('/');
    if (isDirEntry || segments.length === 1) {
      root.files.push(entry);
      continue;
    }
    let node = root;
    for (const segment of segments.slice(0, -1)) {
      let child = node.dirs.get(segment);
      if (child === undefined) {
        child = { dirs: new Map(), files: [] };
        node.dirs.set(segment, child);
      }
      node = child;
    }
    node.files.push(entry);
  }

  const rows: SourceControlTreeRow[] = [];

  /** 递归产出。`prefix` 是当前目录的完整路径（根为空串）。 */
  const emit = (node: TreeNode, prefix: string, depth: number): void => {
    const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
    for (const dirName of dirNames) {
      let child = node.dirs.get(dirName)!;
      let fullPath = prefix.length === 0 ? dirName : `${prefix}/${dirName}`;
      let label = dirName;

      //
      // 单链压平（compact folders）：这条目录只有一个子目录、自己没有文件时，
      // 一路吃下去直到遇到「有文件」或「有多个子目录」的节点。
      //
      // 没有这一步的话，`src/utils/format/date/index.ts` 会渲染成四行只含一个子项的
      // 目录，把真正有信息量的文件名挤出视野（VS Code 的 compact folders 同一行为）。
      //
      // 折叠态用**压平后**的 `fullPath` 判断：用户点的是 `src/utils/format/date`
      // 那一行，记的也该是它，而不是某个中间层。
      //
      while (child.files.length === 0 && child.dirs.size === 1) {
        const [nextName, nextChild] = [...child.dirs.entries()][0]!;
        fullPath = `${fullPath}/${nextName}`;
        label = `${label}/${nextName}`;
        child = nextChild;
      }

      const isCollapsed = collapsed.has(fullPath);
      const summary = summarizeSubtree(child);
      rows.push({
        additions: summary.additions,
        deletions: summary.deletions,
        depth,
        fileCount: summary.fileCount,
        kind: 'dir',
        name: label,
        path: fullPath,
      });
      if (!isCollapsed) {
        emit(child, fullPath, depth + 1);
      }
    }

    const files = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
    for (const entry of files) {
      const base = entry.path.replace(/\/+$/, '').split('/').pop() ?? entry.path;
      rows.push({ depth, entry, kind: 'file', name: base });
    }
  };

  emit(root, '', 0);
  return rows;
}

/**
 * 子树统计。
 *
 * `additions` / `deletions` 用 `null` 表示「有子项算不出来」—— 上层据此**不显示**
 * 汇总行数，而不是显示一个偏小的和（偏小的数字比空更误导）。
 */
function summarizeSubtree(node: TreeNode): {
  additions: number | null;
  deletions: number | null;
  fileCount: number;
} {
  let additions = 0;
  let deletions = 0;
  let fileCount = 0;
  let complete = true;

  const walk = (current: TreeNode): void => {
    for (const entry of current.files) {
      fileCount += 1;
      if (entry.additions === undefined || entry.deletions === undefined) {
        complete = false;
        continue;
      }
      additions += entry.additions;
      deletions += entry.deletions;
    }
    for (const child of current.dirs.values()) walk(child);
  };
  walk(node);

  return {
    additions: complete ? additions : null,
    deletions: complete ? deletions : null,
    fileCount,
  };
}

export function describeStatus(status: GitFileStatusView | null): string {
  switch (status) {
    case 'added':
      return '新增';
    case 'modified':
      return '修改';
    case 'deleted':
      return '删除';
    case 'renamed':
      return '重命名';
    case 'copied':
      return '复制';
    case 'typechanged':
      return '类型变更';
    case 'untracked':
      return '未跟踪';
    case 'conflicted':
      return '冲突';
    case 'submodule':
      return '子模块';
    case 'ignored':
      return '已忽略';
    default:
      return '无变化';
  }
}

/** 行数摘要：`+3 −1`；两侧都没有时不渲染（未跟踪文件没有 numstat）。 */
export function formatLineStats(entry: GitChangeEntryView): string | null {
  const added = entry.additions;
  const deleted = entry.deletions;
  if (added === undefined && deleted === undefined) return null;
  const parts: string[] = [];
  if (added !== undefined) parts.push(`+${added}`);
  if (deleted !== undefined) parts.push(`−${deleted}`);
  return parts.join(' ');
}

/** 分支标签：分离 HEAD 时 `(detached)`，空仓库时 `(无提交)`。 */
export function formatBranchLabel(status: GitStatusView): string | null {
  if (!status.available) return null;
  const { head, oid } = status.branch;
  if (oid === null) return '（无提交）';
  return head ?? '（分离 HEAD）';
}

/** ahead / behind 徽标文案；都为 0 时返回 null（不渲染噪声）。 */
export function formatAheadBehind(status: GitStatusView): string | null {
  if (!status.available) return null;
  const { ahead, behind } = status.branch;
  const parts: string[] = [];
  if (ahead !== undefined && ahead > 0) parts.push(`↑${ahead}`);
  if (behind !== undefined && behind > 0) parts.push(`↓${behind}`);
  return parts.length > 0 ? parts.join(' ') : null;
}

/**
 * 该条目可执行的「丢弃」是否安全。
 *
 * 只有索引侧变化（`M `，工作区干净）没有可丢弃的内容；冲突/子模块需要专门操作。
 * 面板据此禁用按钮，而不是让用户点了再看到一条后端报错。
 */
export function canDiscard(entry: GitChangeEntryView): boolean {
  if (isConflicted(entry)) return false;
  if (entry.submodule !== undefined) return false;
  return entry.worktree !== null && entry.worktree !== 'ignored';
}

/** 该条目可执行的「暂存」：工作区侧有内容，且尚未被完全暂存。 */
export function canStage(entry: GitChangeEntryView): boolean {
  return isUnstaged(entry);
}

/** 该条目可执行的「取消暂存」：索引侧有内容。 */
export function canUnstage(entry: GitChangeEntryView): boolean {
  return isStaged(entry);
}

// ─── 分支 ──────────────────────────────────────────────────────────────────

/**
 * 分支行的副标题：上游 + 领先 / 落后，或「上游已删除」。
 *
 * **没有上游时返回 `null`**，而不是「已同步」——那是两件事。
 * `ahead` / `behind` 缺字段同理视为「不知道」，不补 0。
 */
export function formatBranchUpstream(branch: GitBranchEntryView): string | null {
  if (branch.upstreamGone === true) {
    return branch.upstream === undefined ? '上游已删除' : `${branch.upstream}（已删除）`;
  }
  if (branch.upstream === undefined) return null;
  const parts: string[] = [branch.upstream];
  if (branch.ahead !== undefined && branch.ahead > 0) parts.push(`↑${branch.ahead}`);
  if (branch.behind !== undefined && branch.behind > 0) parts.push(`↓${branch.behind}`);
  return parts.join(' ');
}

/**
 * 分支是否可切换。
 *
 * 当前分支不可切（点了也没意义，且会把「无操作」渲染成一个像坏了的按钮）。
 * 其余一律允许 —— **包括脏工作区**：`git switch` 自己会判断能不能切，
 * 并把「哪个文件挡住了」说清楚。前端预先禁用会让用户完全不知道为什么。
 */
export function canSwitchBranch(branch: GitBranchEntryView): boolean {
  return !branch.current;
}

/**
 * 分支名是否可用（非空、无空白、不以 `-` 开头）。
 *
 * 只是**前端提前提示**，真正的把关在执行层（`assertSafeBranchName`）。
 * 两侧规则刻意不同：前端不复刻 `check-ref-format` 的十几条规则（会漂移），
 * 只挡「明显是笔误」的输入，其余交给 git 给出准确措辞。
 */
export function isValidBranchNameDraft(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith('-')) return false;
  return !/[\s\u0000-\u001f]/.test(trimmed);
}

// ─── 历史 ──────────────────────────────────────────────────────────────────

/** 提交相对时间：`今天 14:32` / `昨天` / `2026-12-01`。解析失败时原样返回。 */
export function formatCommitDate(iso: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const date = new Date(parsed);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const today = new Date(nowMs);
  const sameDay = (left: Date, right: Date): boolean =>
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate();
  if (sameDay(date, today)) return `今天 ${time}`;
  const yesterday = new Date(nowMs - 24 * 60 * 60 * 1000);
  if (sameDay(date, yesterday)) return `昨天 ${time}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 从 `%D` 装饰里取「这是不是某个本地分支的头」。
 *
 * `HEAD -> main` 说明 HEAD 指向 main 且该提交是 main 的尖端；
 * 纯 `main`（无箭头）说明另有分支指向它（如 `origin/main` / 别的本地分支）。
 * 两者都要显示，否则用户在历史里看不出「哪些提交是分支尖」。
 */
export function formatCommitRefs(commit: GitCommitEntryView): string[] {
  return commit.refs.map((ref) => ref.replace(/^tag:\s*/, '#'));
}

/**
 * blame 行的作者缩写：中文取前 2 字、其它取首字母 / 前 8 字符。
 *
 * 侧栏宽度有限，完整作者名放 tooltip。
 */
export function formatBlameAuthor(line: GitBlameLineView): string {
  if (line.uncommitted) return '未提交';
  const name = line.authorName.trim();
  if (name.length === 0) return line.shortCommit;
  // 含 CJK 时按「字」截，否则按「词」截。
  if (/[\u4e00-\u9fff]/.test(name)) return name.slice(0, 2);
  return name.slice(0, 8);
}

// ─── 冲突 ──────────────────────────────────────────────────────────────────

/**
 * 「合并更改」段顶部的操作说明。
 *
 * 三种操作的说法刻意不同：merge 是「合并」、rebase 是「变基」、cherry-pick 是「摘取」。
 * 统一叫「合并」会让 rebase 中的用户以为自己在做 merge —— 而这两者的 `current` /
 * `incoming` 含义正好相反，说错词比说错按钮更危险。
 */
export function describeConflictOperation(operation: GitOperationView): string | null {
  switch (operation) {
    case 'merge':
      return '正在合并，逐个文件选择保留哪一侧。';
    case 'rebase':
      return '正在变基：左侧是本分支正在重放的改动，右侧是被变基到的分支。';
    case 'cherry-pick':
      return '正在摘取提交，逐个文件选择保留哪一侧。';
    case 'revert':
      return '正在回退提交，逐个文件选择保留哪一侧。';
    case 'none':
      return null;
  }
}

/**
 * 冲突文件在某侧是否可点。
 *
 * `hasCurrent` / `hasIncoming` 为 false 表示那一侧**删除了这个文件**——这仍然是合法
 * 选择（等价「接受删除」），所以按钮**不置灰**，只是文案要说清楚。禁用它会让人
 * 以为「这个操作不支持」，而实际上它是最该被支持的一种。
 */
export function canResolveConflictSide(
  conflict: GitConflictStateView | null,
  busy: boolean,
): boolean {
  if (busy) return false;
  if (conflict === null) return false;
  return conflict.operation !== 'none';
}

/**
 * 冲突文件在某一侧的动作文案。
 *
 * 那一侧没有内容时必须说「删除文件」而不是「保留」——否则用户点下去会以为文件还在。
 */
export function formatConflictSideAction(side: GitConflictSideView, hasContent: boolean): string {
  const sideLabel = side === 'current' ? '我的' : '对方的';
  if (!hasContent) return `接受${sideLabel}删除`;
  return `保留${sideLabel}`;
}

/** 冲突文件在状态列表里的条目（面板按它渲染双按钮）。 */
export interface SourceControlConflictRow {
  readonly entry: GitChangeEntryView;
  readonly hasCurrent: boolean;
  readonly hasIncoming: boolean;
}

/**
 * 把冲突段与网关的冲突清单对齐。
 *
 * 两侧来源不同（`status` 的 conflicted 条目 vs `GET /conflict` 的 files），必须按 path
 * 求交集：`status` 可能比冲突清单**新**（刚 add 掉一个文件），此时那一行不该再显示
 * 双按钮 —— 它已经不是冲突了。反过来 `conflict.files` 里多出来的文件（面板还没刷新）
 * 也不显示，等下一次 status 刷新自然出现。
 */
export function mergeConflictRows(
  conflictedEntries: readonly GitChangeEntryView[],
  conflict: GitConflictStateView | null,
): SourceControlConflictRow[] {
  const byPath = new Map<string, { hasCurrent: boolean; hasIncoming: boolean }>();
  for (const file of conflict?.files ?? []) {
    byPath.set(file.path, { hasCurrent: file.hasCurrent, hasIncoming: file.hasIncoming });
  }
  const rows: SourceControlConflictRow[] = [];
  for (const entry of conflictedEntries) {
    const flags = byPath.get(entry.path);
    if (flags === undefined) continue;
    rows.push({ entry, hasCurrent: flags.hasCurrent, hasIncoming: flags.hasIncoming });
  }
  return rows;
}
