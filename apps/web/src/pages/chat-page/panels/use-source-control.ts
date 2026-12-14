/**
 * 源代码管理面板 — 数据与动作
 * ────────────────────────────
 *
 * 一个 hook 收口面板需要的全部副作用：读状态、按需读 diff、暂存/取消暂存/丢弃/提交、
 * 以及**刷新节奏**（可见时轮询 + 窗口聚焦 + 动作后立即刷新）。
 *
 * 三条设计约束：
 *
 *  1. **刷新不是体验优化，是数据安全**：列表陈旧时用户点「丢弃」会连带丢掉 agent
 *     刚写的改动。因此只要面板可见就轮询（8s），窗口重新聚焦时立即刷新。
 *  2. **动作返回的状态直接覆盖本地**：网关的 `stage/unstage/discard` 都回传操作后的
 *     完整 status，省掉一次额外往返，也避免「动作成功但列表还是旧的」这种中间态。
 *  3. **不在渲染期抛错**：所有失败都落成 `feedback` / `statusError` 文案；hook 里
 *     不写 try/catch（React Compiler 对 hook 内 try 块有已知限制），统一走模块级
 *     `runAction` 包装。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  HttpError,
  createGitClient,
  type GitBranchListView,
  type GitCommitEntryView,
  type GitCommitFileView,
  type GitCommitFilesView,
  type GitConflictSideView,
  type GitConflictStateView,
  type GitDiffView,
  type GitOperationView,
  type GitPreflightView,
  type GitRemoteListView,
  type GitStatusView,
} from '@openAwork/web-client';
import { subscribeNotificationEvents } from '../../../stores/notification-events.js';
import { SOURCE_CONTROL_DIFF_SCOPE, isConflicted } from './source-control-model.js';

/**
 * 面板可见时的轮询间隔。
 *
 * 它现在是**兜底**而不是主路径：`workspace.files.changed` 广播（git 写操作 + agent 写盘）
 * 会把延迟压到毫秒级。轮询只负责覆盖「广播没到达」的情况（WS 断线窗口、网关重启、
 * 老网关不发该帧），所以不必再压到 2s。
 */
const REFRESH_INTERVAL_MS = 8_000;

/**
 * 脏标记的合并窗口。
 *
 * 一个 agent 回合可能连着写十几个文件，每个写工具都会推一帧；逐帧读 status 等于把
 * 轮询退化成「每次工具调用都读一次」。300ms 足以把同一批写盘合并成一次读取，又短到
 * 用户看不出延迟。
 */
const DIRTY_SIGNAL_DEBOUNCE_MS = 300;

/**
 * 操作类型的中文名。
 *
 * merge / rebase / cherry-pick 必须分开叫：它们的 `current` / `incoming` 含义正好相反，
 * 统一说「合并」会让变基中的用户按错误的直觉点按钮。
 */
const OPERATION_LABELS: Record<GitOperationView, string> = {
  merge: '合并',
  rebase: '变基',
  'cherry-pick': '摘取提交',
  revert: '回退提交',
  none: '操作',
};

export type SourceControlBusyAction =
  | 'stage'
  | 'unstage'
  | 'discard'
  | 'undo'
  | 'commit'
  | 'branch'
  | 'conflict'
  | 'ignore'
  | 'fetch'
  | null;

/**
 * 一次可撤销的丢弃。
 *
 * `expiresAtMs` 由网关下发的 ISO 时刻换算而来（**不是**前端自己加 60s）：
 * 两边时钟不同步时，以网关为准才不会出现「前端还能点、服务端已过期」。
 */
export interface SourceControlDiscardUndo {
  readonly token: string;
  readonly expiresAtMs: number;
  readonly fileCount: number;
}

export interface SourceControlFeedback {
  readonly tone: 'success' | 'error';
  readonly text: string;
  /**
   * 这条提示自带的撤销入口（只有「刚丢弃」的提示才有）。
   *
   * 刻意挂在 feedback 上而不是独立 state：撤销按钮必须跟着这条提示走 ——
   * 提示被关掉、或下一条提示（暂存 / 提交成功）顶上来时，按钮必须一起消失，
   * 否则会出现「已暂存 2 个文件」旁边挂着「撤销」的错位。
   */
  readonly undo?: SourceControlDiscardUndo;
}

export interface SourceControlDiffState {
  readonly kind: 'idle' | 'loading' | 'ready' | 'error';
  readonly path: string | null;
  readonly patch: string;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly message: string | null;
}

export interface UseSourceControlOptions {
  readonly gatewayUrl: string;
  readonly token: string | null;
  readonly workspacePath: string | null;
  /** 面板是否可见：不可见时停掉轮询（后台标签页不该持续打网关）。 */
  readonly enabled: boolean;
}

export interface SourceControlController {
  readonly status: GitStatusView | null;
  readonly statusLoading: boolean;
  readonly statusError: string | null;
  readonly selectedPath: string | null;
  readonly diff: SourceControlDiffState;
  readonly busyAction: SourceControlBusyAction;
  readonly feedback: SourceControlFeedback | null;
  /** 仍在撤销窗口内的丢弃；`null` 表示当前没有可撤销的丢弃。 */
  readonly discardUndo: SourceControlDiscardUndo | null;
  /** 分支抽屉的数据；未加载过时为 `null`。 */
  readonly branches: GitBranchListView | null;
  readonly branchesLoading: boolean;
  /** 历史子视图的已加载提交（第一页 + 翻页累积）。 */
  readonly commits: readonly GitCommitEntryView[];
  readonly historyLoading: boolean;
  /** 还有更多历史可翻。 */
  readonly hasMoreHistory: boolean;
  /** 冲突上下文；`null` 表示还没读到（或读取失败）。 */
  readonly conflict: GitConflictStateView | null;
  /** 历史视图里选中的提交；`null` 表示没选。 */
  readonly selectedCommit: GitCommitEntryView | null;
  /** 选中提交改动的文件清单；`null` 表示还没读到。 */
  readonly commitFiles: GitCommitFilesView | null;
  readonly commitFilesLoading: boolean;
  /** 历史视图里被点开的那个文件；`null` 表示还停在文件清单。 */
  readonly selectedCommitFile: GitCommitFileView | null;
  /** 选中文件的 diff（与工作区 diff 分开存，互不覆盖）。 */
  readonly commitFileDiff: SourceControlDiffState;
  /** 点开/收起某个提交里的文件。 */
  readonly selectCommitFile: (file: GitCommitFileView | null) => void;
  readonly commitMessage: string;
  readonly preflight: GitPreflightView | null;
  readonly refresh: () => void;
  readonly selectFile: (path: string | null) => void;
  readonly stage: (paths: readonly string[]) => void;
  readonly unstage: (paths: readonly string[]) => void;
  readonly discard: (paths: readonly string[]) => void;
  /** 撤销上一次丢弃（窗口过期 / 已撤销时是无操作）。 */
  readonly undoDiscard: () => void;
  readonly commit: (options: { readonly amend: boolean }) => void;
  readonly setCommitMessage: (message: string) => void;
  readonly dismissFeedback: () => void;
  /** 拉取分支列表（打开抽屉时调用）。 */
  readonly loadBranches: () => void;
  /** 切换 / 创建分支；成功后覆盖 status 并给提示。 */
  readonly switchBranch: (branch: string) => void;
  readonly createBranch: (branch: string) => void;
  /** 拉取历史首页（打开历史视图时调用）；`filePath` 可选（单文件历史）。 */
  readonly loadHistory: (filePath?: string) => void;
  /** 翻下一页（用上一页返回的游标）。 */
  readonly loadMoreHistory: () => void;
  /** 按选定的一侧解决单个冲突文件。 */
  readonly resolveConflict: (filePath: string, side: GitConflictSideView) => void;
  /** 中止进行中的 merge / rebase / cherry-pick / revert（幂等）。 */
  readonly abortConflict: () => void;
  /** 把未跟踪文件加入 `.gitignore`。 */
  readonly ignoreFiles: (paths: readonly string[]) => void;
  /** 选中/取消选中一条提交（再点同一条会取消）。 */
  readonly selectCommit: (commit: GitCommitEntryView) => void;
  /** 仓库配置的远端；`null` 表示还没读到。 */
  readonly remotes: GitRemoteListView | null;
  /** 从远端获取（只动远端跟踪引用，不碰工作区）。 */
  readonly fetchRemote: () => void;
}

const IDLE_DIFF: SourceControlDiffState = {
  kind: 'idle',
  path: null,
  patch: '',
  binary: false,
  truncated: false,
  message: null,
};

type ActionResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/**
 * 动作包装：把 `try/catch` 挪出 hook（React Compiler 对 hook 内 try 块有限制）。
 * 不吞异常语义 —— 失败原样交给调用方决定文案。
 */
async function runAction<T>(run: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

function toMessage(error: unknown, fallback: string): string {
  if (error instanceof HttpError) {
    return error.message.trim().length > 0 ? error.message : fallback;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

export function useSourceControl(options: UseSourceControlOptions): SourceControlController {
  const { gatewayUrl, token, workspacePath, enabled } = options;
  const client = useMemo(() => createGitClient(gatewayUrl), [gatewayUrl]);

  const [status, setStatus] = useState<GitStatusView | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [diff, setDiff] = useState<SourceControlDiffState>(IDLE_DIFF);
  const [busyAction, setBusyAction] = useState<SourceControlBusyAction>(null);
  const [feedback, setFeedback] = useState<SourceControlFeedback | null>(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [preflight, setPreflight] = useState<GitPreflightView | null>(null);
  const [conflict, setConflict] = useState<GitConflictStateView | null>(null);
  const [remotes, setRemotes] = useState<GitRemoteListView | null>(null);
  /**
   * 「远端列表已读过」的标记。
   *
   * **不能用 `remotes` 本身当判据**：它既在 `loadStatus` 的依赖里、又会被 `loadStatus`
   * 内部的 `loadRemotes` 写，于是「读到 → 状态变 → callback 重建 → effect 重跑 → 再读」
   * 构成自激循环（实测：status 被连调 372 次）。ref 不触发重渲染，切断这条环。
   */
  const remotesLoadedRef = useRef(false);
  const [selectedCommit, setSelectedCommit] = useState<GitCommitEntryView | null>(null);
  const [commitFiles, setCommitFiles] = useState<GitCommitFilesView | null>(null);
  const [selectedCommitFile, setSelectedCommitFile] = useState<GitCommitFileView | null>(null);
  const [commitFileDiff, setCommitFileDiff] = useState<SourceControlDiffState>(IDLE_DIFF);
  const [commitFilesLoading, setCommitFilesLoading] = useState(false);
  const [branches, setBranches] = useState<GitBranchListView | null>(null);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [commits, setCommits] = useState<readonly GitCommitEntryView[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  /** 历史的下一页游标；`null` 且 `commits` 非空表示到底了。 */
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  /** 当前历史视图是否只看某个文件（翻页要沿用同一个 filePath）。 */
  const historyFilePathRef = useRef<string | undefined>(undefined);
  /** 撤销入口是 feedback 的一部分（见 SourceControlFeedback.undo），不另存 state。 */
  const discardUndo = feedback?.undo ?? null;
  /**
   * diff 重取信号。
   *
   * 动作（暂存/取消暂存/丢弃）成功后，选中文件的 diff 内容会变，但 `selectedPath`
   * 没变 —— 只靠它做依赖会继续显示旧 patch。用一个自增序号显式触发重取。
   */
  const [diffRevision, setDiffRevision] = useState(0);

  /**
   * 当前是否还能安全写回状态。
   *
   * 轮询与动作可能交错返回（动作比轮询慢时，旧轮询结果会覆盖新状态）。用「最近一次
   * 请求序号」判定：只有最新一次请求的响应才允许写回。
   */
  const requestSeq = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /**
   * 读远端列表。
   *
   * 读不到就当作没有：这个列表只决定「获取」按钮出不出现，不该因为一次读失败
   * 挡住整个面板。
   */
  const loadRemotes = useCallback(async (): Promise<void> => {
    if (!token || !workspacePath) {
      setRemotes(null);
      return;
    }
    const result = await runAction(() => client.remotes(token, workspacePath));
    if (!mountedRef.current) return;
    setRemotes(result.ok ? result.value : { remotes: [] });
  }, [client, token, workspacePath]);

  /**
   * 读冲突上下文。
   *
   * **只在 status 里确实有冲突条目时才调**（见 `loadStatus` 的成功分支）：绝大多数
   * 时刻仓库没有冲突，无条件多打一次请求等于把轮询成本翻倍。
   */
  const loadConflict = useCallback(async (): Promise<void> => {
    if (!token || !workspacePath) {
      setConflict(null);
      return;
    }
    const result = await runAction(() => client.conflict(token, workspacePath));
    if (!mountedRef.current) return;
    if (!result.ok) {
      // 冲突上下文是辅助信息：读不到就当作没有，不覆盖 status 的错误提示。
      setConflict(null);
      return;
    }
    setConflict(result.value);
  }, [client, token, workspacePath]);
  const loadStatus = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      if (!token || !workspacePath) {
        setStatus(null);
        setStatusError(null);
        return;
      }
      requestSeq.current += 1;
      const seq = requestSeq.current;
      setStatusLoading(true);
      const result = await runAction(() => client.status(token, workspacePath, { signal }));
      if (!mountedRef.current || seq !== requestSeq.current) return;
      setStatusLoading(false);
      if (!result.ok) {
        // 主动 abort 不是错误：切会话 / 关面板时不该在界面上留一条红字。
        if (result.error instanceof DOMException && result.error.name === 'AbortError') return;
        setStatusError(toMessage(result.error, '读取仓库状态失败'));
        return;
      }
      setStatusError(null);
      setStatus(result.value);
      // 只有确实有冲突条目时才拉冲突上下文：没有冲突时那是一次纯浪费的往返。
      const hasConflict =
        result.value.available && result.value.entries.some((entry) => isConflicted(entry));
      if (hasConflict) {
        void loadConflict();
      } else {
        setConflict(null);
      }
      // 远端配置几乎不变：读到一次就够，不必每轮轮询都问。
      if (!remotesLoadedRef.current) {
        remotesLoadedRef.current = true;
        void loadRemotes();
      }
    },
    [client, loadConflict, loadRemotes, token, workspacePath],
  );

  const refresh = useCallback(() => {
    void loadStatus();
  }, [loadStatus]);

  /**
   * 按选定的一侧解决单个冲突文件。
   *
   * 成功后三件事：覆盖 status（网关回传解决后的真相）、重读冲突上下文（可能还有别的
   * 文件未解决，也可能整个操作已可收尾）、清掉选中的 diff（它的内容已经被替换）。
   */
  const resolveConflict = useCallback(
    (filePath: string, side: GitConflictSideView): void => {
      if (!token || !workspacePath) return;
      setBusyAction('conflict');
      setFeedback(null);
      const run = async (): Promise<void> => {
        const result = await runAction(() =>
          client.resolveConflict(token, workspacePath, filePath, side),
        );
        if (!mountedRef.current) return;
        setBusyAction(null);
        if (!result.ok) {
          setFeedback({ tone: 'error', text: toMessage(result.error, '解决冲突失败') });
          return;
        }
        setStatus(result.value);
        setSelectedPath(null);
        setDiff(IDLE_DIFF);
        setFeedback({
          tone: 'success',
          text: `已按「${side === 'current' ? '我的' : '对方的'}」解决 ${filePath}`,
        });
        void loadConflict();
      };
      void run();
    },
    [client, loadConflict, token, workspacePath],
  );

  /**
   * 中止进行中的多步操作。
   *
   * 走应用内确认：它会把仓库恢复到操作前，未提交的解决结果全部丢失。干净仓库上
   * 网关返回 `operation: "none"`，这里也给一条中性提示而不是错误。
   */
  /**
   * 选中一条提交，拉它改动的文件清单。
   *
   * **再点同一条会取消**：历史视图右列是「该提交改了什么」，看完要能收回 —— 否则
   * 用户只能靠切换视图来清空它。
   */
  const selectCommit = useCallback(
    (commit: GitCommitEntryView): void => {
      if (!token || !workspacePath) return;
      if (selectedCommit?.hash === commit.hash) {
        setSelectedCommit(null);
        setCommitFiles(null);
        setSelectedCommitFile(null);
        setCommitFileDiff(IDLE_DIFF);
        return;
      }
      setSelectedCommit(commit);
      setCommitFiles(null);
      // 换提交必然换文件清单：上一个提交里选中的文件已经不存在了。
      setSelectedCommitFile(null);
      setCommitFileDiff(IDLE_DIFF);
      setCommitFilesLoading(true);
      const run = async (): Promise<void> => {
        const result = await runAction(() => client.commitFiles(token, workspacePath, commit.hash));
        if (!mountedRef.current) return;
        setCommitFilesLoading(false);
        if (!result.ok) {
          setFeedback({ tone: 'error', text: toMessage(result.error, '读取提交内容失败') });
          return;
        }
        setCommitFiles(result.value);
      };
      void run();
    },
    [client, selectedCommit, token, workspacePath],
  );

  /**
   * 点开提交里的某个文件，读「这个提交对它做了什么」。
   *
   * 左端用网关下发的 `diffBase` 而不是自己拼 `<hash>^`：root commit 没有父提交，
   * 那个写法会直接 `ambiguous argument` 失败；网关已经把它换成空树对象。
   * 传 `null` 表示收起、回到文件清单。
   */
  const selectCommitFile = useCallback(
    (file: GitCommitFileView | null): void => {
      if (!token || !workspacePath) return;
      if (file === null) {
        setSelectedCommitFile(null);
        setCommitFileDiff(IDLE_DIFF);
        return;
      }
      const commit = selectedCommit;
      const files = commitFiles;
      if (commit === null || files === null) return;
      if (selectedCommitFile?.path === file.path) {
        setSelectedCommitFile(null);
        setCommitFileDiff(IDLE_DIFF);
        return;
      }
      setSelectedCommitFile(file);
      setCommitFileDiff({ ...IDLE_DIFF, kind: 'loading', path: file.path });
      const run = async (): Promise<void> => {
        const result = await runAction(() =>
          client.diff(token, workspacePath, file.path, 'ref-vs-ref', {
            fromRef: files.diffBase,
            toRef: commit.hash,
          }),
        );
        if (!mountedRef.current) return;
        if (!result.ok) {
          setCommitFileDiff({
            ...IDLE_DIFF,
            kind: 'error',
            path: file.path,
            message: toMessage(result.error, '读取该文件在这个提交里的差异失败'),
          });
          return;
        }
        setCommitFileDiff({
          kind: 'ready',
          path: file.path,
          patch: result.value.patch,
          binary: result.value.binary === true,
          truncated: result.value.truncated === true,
          message: null,
        });
      };
      void run();
    },
    [client, commitFiles, selectedCommit, selectedCommitFile, token, workspacePath],
  );

  /**
   * 从远端获取。
   *
   * 只动 `refs/remotes/*`：工作区与索引一个字节都不变，所以不需要确认弹窗。
   * 成功后用网关回传的 status 覆盖本地 —— ahead / behind 就在里面。
   */
  const fetchRemote = useCallback((): void => {
    if (!token || !workspacePath) return;
    const available = remotes?.remotes ?? [];
    if (available.length === 0) return;
    setBusyAction('fetch');
    setFeedback(null);
    const run = async (): Promise<void> => {
      const result = await runAction(() =>
        // 只有一个远端时不必传名字；多个时传第一个会猜错，交给执行层报错更诚实。
        client.fetchRemote(
          token,
          workspacePath,
          available.length === 1 ? available[0]!.name : undefined,
        ),
      );
      if (!mountedRef.current) return;
      setBusyAction(null);
      if (!result.ok) {
        setFeedback({ tone: 'error', text: toMessage(result.error, '从远端获取失败') });
        return;
      }
      setStatus(result.value.status);
      setFeedback({ tone: 'success', text: `已从 ${result.value.remote} 获取` });
    };
    void run();
  }, [client, remotes, token, workspacePath]);

  /**
   * 把文件加入 `.gitignore`。
   *
   * `ineffective` 非空时提示用 `error` 色调：那是「规则写进去了但 git 不认」，
   * 静默当成成功会让用户以为文件已经被忽略，而它还会继续出现在列表里。
   */
  const ignoreFiles = useCallback(
    (paths: readonly string[]): void => {
      if (!token || !workspacePath || paths.length === 0) return;
      setBusyAction('ignore');
      setFeedback(null);
      const run = async (): Promise<void> => {
        const result = await runAction(() => client.ignore(token, workspacePath, paths));
        if (!mountedRef.current) return;
        setBusyAction(null);
        if (!result.ok) {
          setFeedback({ tone: 'error', text: toMessage(result.error, '写入 .gitignore 失败') });
          return;
        }
        setStatus(result.value.status);
        setSelectedPath(null);
        setDiff(IDLE_DIFF);
        const { added, ineffective, skipped } = result.value;
        if (ineffective.length > 0) {
          setFeedback({
            tone: 'error',
            text: `已写入 ${added.length} 条规则，但 git 不认这几条：${ineffective.join('、')}`,
          });
          return;
        }
        if (added.length === 0) {
          setFeedback({
            tone: 'success',
            text: `已经在 .gitignore 里了：${skipped.join('、')}`,
          });
          return;
        }
        setFeedback({ tone: 'success', text: `已忽略 ${added.length} 个路径` });
      };
      void run();
    },
    [client, token, workspacePath],
  );

  const abortConflict = useCallback((): void => {
    if (!token || !workspacePath) return;
    setBusyAction('conflict');
    setFeedback(null);
    const run = async (): Promise<void> => {
      const result = await runAction(() => client.abortConflict(token, workspacePath));
      if (!mountedRef.current) return;
      setBusyAction(null);
      if (!result.ok) {
        setFeedback({ tone: 'error', text: toMessage(result.error, '中止操作失败') });
        return;
      }
      setStatus(result.value.status);
      setSelectedPath(null);
      setDiff(IDLE_DIFF);
      const label = OPERATION_LABELS[result.value.operation];
      setFeedback({
        tone: 'success',
        text: result.value.operation === 'none' ? '没有进行中的合并操作。' : `已中止${label}。`,
      });
      void loadConflict();
    };
    void run();
  }, [client, loadConflict, token, workspacePath]);

  // 首次加载 / 会话或工作区切换：换上下文时必须丢掉上一份状态，避免串号。
  useEffect(() => {
    setSelectedPath(null);
    setDiff(IDLE_DIFF);
    setFeedback(null);
    setPreflight(null);
    // 分支与历史属于「这个仓库」，换工作区必须整体丢弃 —— 否则会展示上一个
    // 仓库的分支名与提交（串号比空白更糟）。
    setBranches(null);
    setConflict(null);
    setRemotes(null);
    remotesLoadedRef.current = false;
    setSelectedCommit(null);
    setCommitFiles(null);
    setCommits([]);
    setHistoryCursor(null);
    historyFilePathRef.current = undefined;
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => controller.abort();
  }, [loadStatus]);

  // 可见时轮询 + 聚焦刷新。
  useEffect(() => {
    if (!enabled || !token || !workspacePath) return;
    const timer = window.setInterval(() => {
      void loadStatus();
    }, REFRESH_INTERVAL_MS);
    const onFocus = () => {
      void loadStatus();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, loadStatus, token, workspacePath]);

  /**
   * 工作区文件脏标记 → 重读 status。
   *
   * 三条判定缺一不可：① `enabled`（面板不可见时不该有网络请求）；② 工作区必须**逐字
   * 相等**（这条通道是 user 级的，别的会话的工作区写盘与本面板无关）；③ 300ms 合并。
   *
   * 为什么这条路径比轮询重要：agent 直接写盘不经过任何 git 路由，轮询要等 8s 才知道。
   * 而「列表陈旧 → 用户点丢弃 → 连带丢掉 agent 刚写的改动」正是这段窗口造成的。
   */
  useEffect(() => {
    if (!enabled || !token || !workspacePath) return;
    let timer: number | null = null;
    const unsubscribe = subscribeNotificationEvents({
      onWorkspaceFilesChanged: (event) => {
        if (event.workspaceRoot !== workspacePath) return;
        if (timer !== null) return;
        timer = window.setTimeout(() => {
          timer = null;
          void loadStatus();
        }, DIRTY_SIGNAL_DEBOUNCE_MS);
      },
    });
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [enabled, loadStatus, token, workspacePath]);

  /**
   * 仓库身份键：轮询每 8s 都会换一个新的 `status` 对象，直接依赖它会每次重取
   * preflight（身份 / 签名不会频繁变，重取只是噪声）。只依赖仓库位置。
   */
  const repoKey = status !== null && status.available ? status.repo.gitDir : null;

  // 提交前置条件：只在拿到可用仓库后取一次（身份/签名/HEAD 都不会频繁变）。
  useEffect(() => {
    if (!token || !workspacePath || repoKey === null) {
      setPreflight(null);
      return;
    }
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      const result = await runAction(() =>
        client.preflight(token, workspacePath, { signal: controller.signal }),
      );
      if (!mountedRef.current || !result.ok) return;
      setPreflight(result.value);
    };
    void load();
    return () => controller.abort();
  }, [client, repoKey, token, workspacePath]);

  // 选中文件变化 → 读 diff。
  useEffect(() => {
    if (!token || !workspacePath || selectedPath === null) {
      setDiff(IDLE_DIFF);
      return;
    }
    const controller = new AbortController();
    setDiff({ ...IDLE_DIFF, kind: 'loading', path: selectedPath });
    const load = async (): Promise<void> => {
      const result = await runAction(() =>
        client.diff(token, workspacePath, selectedPath, SOURCE_CONTROL_DIFF_SCOPE, {
          signal: controller.signal,
        }),
      );
      if (!mountedRef.current) return;
      if (!result.ok) {
        if (result.error instanceof DOMException && result.error.name === 'AbortError') return;
        setDiff({
          ...IDLE_DIFF,
          kind: 'error',
          path: selectedPath,
          message: toMessage(result.error, '读取文件差异失败'),
        });
        return;
      }
      const view: GitDiffView = result.value;
      setDiff({
        kind: 'ready',
        path: selectedPath,
        patch: view.patch,
        binary: view.binary === true,
        truncated: view.truncated === true,
        message: null,
      });
    };
    void load();
    return () => controller.abort();
  }, [client, diffRevision, selectedPath, token, workspacePath]);

  /**
   * 动作公共骨架：置 busy → 调网关 → 用回传状态覆盖本地 → 清 busy。
   *
   * 失败时保留旧状态（不乐观清空），只给一条错误反馈 —— 半清空的列表比报错更让人
   * 怀疑「是不是改动被吞了」。
   */
  const runStatusAction = useCallback(
    (
      action: Exclude<SourceControlBusyAction, 'commit' | 'discard' | 'undo' | null>,
      paths: readonly string[],
    ): void => {
      if (!token || !workspacePath || paths.length === 0) return;
      setBusyAction(action);
      setFeedback(null);
      const run = async (): Promise<void> => {
        const call =
          action === 'stage'
            ? client.stage(token, workspacePath, paths)
            : client.unstage(token, workspacePath, paths);
        const result = await runAction(() => call);
        if (!mountedRef.current) return;
        setBusyAction(null);
        if (!result.ok) {
          setFeedback({ tone: 'error', text: toMessage(result.error, '操作失败') });
          return;
        }
        setStatus(result.value);
        setFeedback({
          tone: 'success',
          text:
            action === 'stage'
              ? `已暂存 ${paths.length} 个文件`
              : `已取消暂存 ${paths.length} 个文件`,
        });
        // 动作成功后 diff 内容已变（例如暂存后工作区侧归零），显式触发重取。
        setDiffRevision((revision) => revision + 1);
      };
      void run();
    },
    [client, token, workspacePath],
  );

  const stage = useCallback(
    (paths: readonly string[]) => runStatusAction('stage', paths),
    [runStatusAction],
  );
  const unstage = useCallback(
    (paths: readonly string[]) => runStatusAction('unstage', paths),
    [runStatusAction],
  );
  /**
   * 丢弃。与 stage / unstage 分开实现，因为响应多一个 `undo` 凭据。
   *
   * 反馈文案要带上「可撤销」，否则用户会以为已经不可挽回 —— 而实际上 60s 内
   * 还能点撤销。`undo === null`（快照失败）时不承诺撤销。
   */
  const discard = useCallback(
    (paths: readonly string[]): void => {
      if (!token || !workspacePath || paths.length === 0) return;
      setBusyAction('discard');
      setFeedback(null);
      const run = async (): Promise<void> => {
        const result = await runAction(() => client.discard(token, workspacePath, paths));
        if (!mountedRef.current) return;
        setBusyAction(null);
        if (!result.ok) {
          setFeedback({ tone: 'error', text: toMessage(result.error, '丢弃失败') });
          return;
        }
        setStatus(result.value.status);
        const undo = result.value.undo;
        setFeedback({
          tone: 'success',
          text:
            undo === null
              ? `已丢弃 ${paths.length} 个文件的改动（无法撤销）`
              : `已丢弃 ${paths.length} 个文件的改动，60 秒内可撤销`,
          ...(undo === null
            ? {}
            : {
                undo: {
                  token: undo.token,
                  expiresAtMs: Date.parse(undo.expiresAt),
                  fileCount: paths.length,
                },
              }),
        });
        setDiffRevision((revision) => revision + 1);
      };
      void run();
    },
    [client, token, workspacePath],
  );

  const undoDiscard = useCallback((): void => {
    const pending = discardUndo;
    if (!token || !workspacePath || pending === null) return;
    setBusyAction('undo');
    setFeedback(null);
    const run = async (): Promise<void> => {
      const result = await runAction(() => client.undoDiscard(token, workspacePath, pending.token));
      if (!mountedRef.current) return;
      setBusyAction(null);
      // 无论成败都清掉撤销入口：网关侧是一次性消费，留着只会让按钮点了没反应。
      // 只剥掉 undo 字段、保留提示正文（用户还要看到「已恢复 N 个文件」或失败原因）。
      setFeedback((previous) =>
        previous === null || previous.undo === undefined
          ? previous
          : { tone: previous.tone, text: previous.text },
      );
      if (!result.ok) {
        setFeedback({ tone: 'error', text: toMessage(result.error, '撤销失败') });
        return;
      }
      setStatus(result.value);
      setFeedback({ tone: 'success', text: `已恢复 ${pending.fileCount} 个文件` });
      setDiffRevision((revision) => revision + 1);
    };
    void run();
  }, [client, discardUndo, token, workspacePath]);

  const commit = useCallback(
    ({ amend }: { readonly amend: boolean }): void => {
      if (!token || !workspacePath) return;
      const message = commitMessage.trim();
      if (message.length === 0) {
        setFeedback({ tone: 'error', text: '请先填写提交信息。' });
        return;
      }
      setBusyAction('commit');
      setFeedback(null);
      const run = async (): Promise<void> => {
        const result = await runAction(() =>
          client.commit(token, workspacePath, amend ? { message, amend: true } : { message }),
        );
        if (!mountedRef.current) return;
        setBusyAction(null);
        if (!result.ok) {
          // hook 失败（husky / commitlint）与配置缺失都从这里透出原文：用户需要看到
          // 具体哪条校验没过，而不是「提交失败」四个字。
          setFeedback({ tone: 'error', text: toMessage(result.error, '提交失败') });
          return;
        }
        setCommitMessage('');
        setFeedback({
          tone: 'success',
          text: `已提交 ${result.value.commitHash.slice(0, 8)}${result.value.branch === null ? '' : ` · ${result.value.branch}`}`,
        });
        await loadStatus();
      };
      void run();
    },
    [client, commitMessage, loadStatus, token, workspacePath],
  );

  /**
   * 撤销窗口到点自动收起。
   *
   * 不依赖用户点一下才发现「已过期」：到点后按钮直接消失，避免点了才报错。
   * 时刻来自网关，`Date.parse` 失败（NaN）时立刻收起 —— 宁可少给一次撤销，
   * 也不要留一个永远不消失的按钮。
   */
  useEffect(() => {
    if (discardUndo === null) return;
    const remainingMs = discardUndo.expiresAtMs - Date.now();
    const expire = (): void => {
      setFeedback((previous) =>
        previous === null || previous.undo === undefined
          ? previous
          : { tone: previous.tone, text: previous.text },
      );
    };
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      expire();
      return;
    }
    const timer = window.setTimeout(expire, remainingMs);
    return () => window.clearTimeout(timer);
  }, [discardUndo]);

  // ─── 分支 ────────────────────────────────────────────────────────────────

  /**
   * 拉分支列表。
   *
   * 只在**用户打开分支抽屉时**调用，不参与 status 轮询：分支列表远比 status 稳定，
   * 每次轮询都拉一遍是纯浪费（`for-each-ref` 在几千分支的仓库上要几十毫秒）。
   */
  const loadBranches = useCallback((): void => {
    if (!token || !workspacePath) return;
    setBranchesLoading(true);
    const run = async (): Promise<void> => {
      const result = await runAction(() => client.branches(token, workspacePath));
      if (!mountedRef.current) return;
      setBranchesLoading(false);
      if (!result.ok) {
        setFeedback({ tone: 'error', text: toMessage(result.error, '读取分支失败') });
        return;
      }
      setBranches(result.value);
    };
    void run();
  }, [client, token, workspacePath]);

  /**
   * 切换 / 创建分支的公共骨架。
   *
   * 成功后三件事：覆盖 status（网关回传的是切换后的真相）、刷新分支列表（current 变了）、
   * 清空选中的 diff（切换分支后旧文件的 diff 已无意义 —— 留着会显示「另一个分支的内容」）。
   */
  const runBranchAction = useCallback(
    (mode: 'switch' | 'create', branch: string): void => {
      if (!token || !workspacePath) return;
      const target = branch.trim();
      if (target.length === 0) return;
      setBusyAction('branch');
      setFeedback(null);
      const run = async (): Promise<void> => {
        const result = await runAction(() =>
          mode === 'switch'
            ? client.switchBranch(token, workspacePath, target)
            : client.createBranch(token, workspacePath, target),
        );
        if (!mountedRef.current) return;
        setBusyAction(null);
        if (!result.ok) {
          // 脏工作区挡住切换时，网关的文案里带着「哪个文件」——原样透出，别改写。
          setFeedback({ tone: 'error', text: toMessage(result.error, '切换分支失败') });
          return;
        }
        setStatus(result.value.status);
        setSelectedPath(null);
        setDiff(IDLE_DIFF);
        setFeedback({
          tone: 'success',
          text:
            mode === 'switch'
              ? result.value.previous === null
                ? `已切换到 ${result.value.branch}`
                : `已从 ${result.value.previous} 切换到 ${result.value.branch}`
              : `已创建并切换到 ${result.value.branch}`,
        });
        // 分支列表的 `current` 已经变了，重拉一次（抽屉可能是开着的）。
        void (async () => {
          const listed = await runAction(() => client.branches(token, workspacePath));
          if (mountedRef.current && listed.ok) setBranches(listed.value);
        })();
      };
      void run();
    },
    [client, token, workspacePath],
  );

  const switchBranch = useCallback(
    (branch: string) => runBranchAction('switch', branch),
    [runBranchAction],
  );
  const createBranch = useCallback(
    (branch: string) => runBranchAction('create', branch),
    [runBranchAction],
  );

  // ─── 历史 ────────────────────────────────────────────────────────────────

  /**
   * 拉历史首页（或切到某个文件的历史）。
   *
   * `filePath` 记在 ref 里而不是 state：翻页回调要沿用它，但它的变化不该触发重渲染
   * （UI 上「单文件历史」的标识由面板自己传参决定）。
   */
  const loadHistory = useCallback(
    (filePath?: string): void => {
      if (!token || !workspacePath) return;
      historyFilePathRef.current = filePath;
      setHistoryLoading(true);
      const run = async (): Promise<void> => {
        const result = await runAction(() => client.log(token, workspacePath, { filePath }));
        if (!mountedRef.current) return;
        setHistoryLoading(false);
        if (!result.ok) {
          setFeedback({ tone: 'error', text: toMessage(result.error, '读取历史失败') });
          return;
        }
        setCommits(result.value.commits);
        setHistoryCursor(result.value.nextCursor);
      };
      void run();
    },
    [client, token, workspacePath],
  );

  /**
   * 翻下一页。
   *
   * 用上一页返回的 `nextCursor`（网关用 `^@` 排除父提交实现），**不是** `--skip`：
   * 翻页途中若有新提交插入，`--skip` 会漏一条或重复一条。
   */
  const loadMoreHistory = useCallback((): void => {
    if (!token || !workspacePath || historyCursor === null) return;
    setHistoryLoading(true);
    const run = async (): Promise<void> => {
      const result = await runAction(() =>
        client.log(token, workspacePath, {
          cursor: historyCursor,
          filePath: historyFilePathRef.current,
        }),
      );
      if (!mountedRef.current) return;
      setHistoryLoading(false);
      if (!result.ok) {
        setFeedback({ tone: 'error', text: toMessage(result.error, '加载更多历史失败') });
        return;
      }
      // 追加而不是替换：这是分页视图，用户已经滚到下面了。
      setCommits((previous) => [...previous, ...result.value.commits]);
      setHistoryCursor(result.value.nextCursor);
    };
    void run();
  }, [client, historyCursor, token, workspacePath]);

  const selectFile = useCallback((path: string | null) => {
    setSelectedPath(path);
  }, []);

  const dismissFeedback = useCallback(() => {
    setFeedback(null);
  }, []);

  return {
    status,
    statusLoading,
    statusError,
    selectedPath,
    diff,
    busyAction,
    feedback,
    discardUndo,
    branches,
    branchesLoading,
    commitFileDiff,
    commitFiles,
    commitFilesLoading,
    conflict,
    selectCommitFile,
    selectedCommitFile,
    fetchRemote,
    remotes,
    commits,
    historyLoading,
    hasMoreHistory: historyCursor !== null,
    commitMessage,
    preflight,
    refresh,
    selectFile,
    stage,
    unstage,
    discard,
    undoDiscard,
    commit,
    setCommitMessage,
    dismissFeedback,
    loadBranches,
    switchBranch,
    createBranch,
    loadHistory,
    loadMoreHistory,
    resolveConflict,
    abortConflict,
    ignoreFiles,
    selectCommit,
    selectedCommit,
  };
}
