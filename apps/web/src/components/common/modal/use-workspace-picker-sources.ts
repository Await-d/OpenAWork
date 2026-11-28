/**
 * 工作区选择弹窗的「本地文件夹 / SSH 远端目录」双来源接线。
 *
 * 侧栏头部 ＋ 与 ChatPage 的绑定入口都需要**同等完整**的选择器：既能浏览本地
 * 目录，也能切到 SSH 远端（连接列表、新建/编辑连接、测试连接、远端建目录）。
 * 这套接线此前只存在于 ChatPage 内联实现里，侧栏只能挂本地弹窗 —— 于是同一个
 * 「选择工作区」在不同入口能力不一致。这里把它收敛成 hook：
 *
 * - 只依赖 `gatewayUrl` + `token`，**不依赖 `useWorkspace`**，因此在侧栏里复用
 *   不会重复触发「解析会话工作区」的请求（那会与 ChatPage 抢同一份状态）；
 * - 「选中之后怎么落地」（改会话绑定 / 只改全局选中值）由调用方通过
 *   `onSelectLocal` / `onSelectSsh` 收口，本hook 只负责弹窗与数据源。
 *
 * ChatPage 目前仍用内联实现（它的落地逻辑还耦合绑定锁与首屏就绪态），后续可
 * 迁移到本 hook；迁移前两者行为以本 hook 为准。
 */

import { useCallback, useMemo, useState } from 'react';
import { createSshClient, createWorkspaceClient } from '@openAwork/web-client';
import { toast } from '../feedback/ToastNotification.js';
import type { SshConnectionDraft } from './SshConnectionCreateForm.js';
import type { FileTreeNode, WorkspacePickerModalProps } from './WorkspacePickerModal.js';
import type {
  SshPickerConnection,
  SshWorkspacePickerModalProps,
  SshWorkspaceSelection,
} from './SshWorkspacePickerModal.js';
import { buildWorkspacePickerDataSource } from './workspace-picker-data-source.js';

/** 弹窗来源：本地文件夹 / SSH 远端目录。 */
export type WorkspacePickerSource = 'local' | 'ssh';

export interface UseWorkspacePickerSourcesOptions {
  readonly gatewayUrl: string;
  readonly token: string | null;
  /** 本地来源的初始目录（通常是当前工作区根）。 */
  readonly initialPath?: string | undefined;
  /** SSH 来源预选中的连接 id（草稿态已选连接）。 */
  readonly initialSshConnectionId?: string | null | undefined;
  /** 打开时默认落在哪个来源；默认本地。 */
  readonly initialSource?: WorkspacePickerSource;
  /** 选中本地目录后的落地收口；抛错时弹窗保持打开以便展示错误。 */
  readonly onSelectLocal: (path: string) => Promise<void> | void;
  /** 选中 SSH 远端目录后的落地收口；抛错时弹窗保持打开。 */
  readonly onSelectSsh: (selection: SshWorkspaceSelection) => Promise<void> | void;
  /**
   * 「新建工作空间」入口（`openLocal('create')`）在本地来源下的落地收口。
   *
   * **必须与 {@link onSelectLocal} 分开**：`onSelectLocal` 的语义是「把当前会话
   * 切到这个工作区」（ChatPage 会 PATCH 会话工作区绑定），而复用它会让「新建一个
   * 工作区」顺手把创建前活跃的会话搬进刚建好的空目录——未绑定工作区的会话不受
   * 服务端「首次绑定后不可变」锁保护，会被直接改写归属。创建动作只应登记工作区 /
   * 更新全局选中值；会话归属由用户显式选择工作区或会话迁移动作改变。
   *
   * 缺省时回退到 {@link onSelectLocal}，供本来就只做「登记 + 选中」的调用方
   * （经典侧栏 / 融合侧栏）沿用原行为。
   */
  readonly onCreateLocal?: (path: string) => Promise<void> | void;
  /**
   * 「新建工作空间」入口在 SSH 来源下的落地收口；语义与 {@link onCreateLocal} 一致。
   * 缺省时回退到 {@link onSelectSsh}。
   */
  readonly onCreateSsh?: (selection: SshWorkspaceSelection) => Promise<void> | void;
  /**
   * 「编辑工作区路径」入口（`openLocal('edit', { initialPath })`）在本地来源下的落地收口。
   *
   * 与 {@link onCreateLocal} 同属「只登记、不进绑定链」的语义，但用途不同：create 是
   * 新建一个工作区，edit 是**给已有工作区改路径**（调用方负责把组内会话迁过去并替换
   * 登记）。缺省时回退到 `onSelectLocal`，调用方未接入该能力时行为与改动前一致。
   */
  readonly onEditLocal?: (path: string) => Promise<void> | void;
  /** 「编辑工作区路径」入口在 SSH 来源下的落地收口；缺省回退 `onSelectSsh`。 */
  readonly onEditSsh?: (selection: SshWorkspaceSelection) => Promise<void> | void;
  /**
   * 弹窗关闭（取消 / 选择完成）时通知调用方。
   *
   * 「编辑工作区路径」用它清理「待选目标」：用户打开选择器后直接取消时，目标若
   * 残留在调用方 state 里，下一次普通选目录会被误判成编辑。注意它在**选择成功之后**
   * 也会触发，因此回调实现只能清「待选目标」，不能把已进入确认弹窗的编辑一并取消。
   */
  readonly onDismiss?: () => void;
  /**
   * 本地来源的数据源覆盖。
   *
   * 默认走 `buildWorkspacePickerDataSource`。ChatPage 已经通过 `useWorkspace`
   * 持有同一套能力（且带会话/SSH 读取身份），注入它可保证迁移前后行为逐字节一致。
   */
  readonly localSource?: {
    readonly fetchTree?: WorkspacePickerModalProps['fetchTree'];
    readonly createDirectory?: WorkspacePickerModalProps['createDirectory'];
    readonly validatePath?: WorkspacePickerModalProps['validatePath'];
    readonly loading?: boolean;
  };
  /** SSH 来源的数据源覆盖；默认直连 SSH 客户端。 */
  readonly sshSource?: {
    readonly fetchTree?: SshWorkspacePickerModalProps['fetchTree'];
    readonly createDirectory?: SshWorkspacePickerModalProps['createDirectory'];
  };
}

export interface UseWorkspacePickerSourcesResult {
  readonly isOpen: boolean;
  readonly source: WorkspacePickerSource;
  /**
   * 打开本地来源。
   *
   * - `browse`：普通选目录；
   * - `create`：直接展开「新建文件夹」表单（新建工作区）；
   * - `edit`：编辑已有工作区路径，`options.initialPath` 指定从哪个目录开始浏览。
   */
  readonly openLocal: (
    mode?: 'browse' | 'create' | 'edit',
    options?: { initialPath?: string },
  ) => void;
  /** 以 SSH 来源打开（并懒加载连接列表）；`edit` 表示编辑远端工作区路径。 */
  readonly openSsh: (mode?: 'browse' | 'edit', options?: { initialPath?: string }) => void;
  readonly close: () => void;
  /** 从本地来源切到 SSH 来源（弹窗内「使用 SSH 远端目录」按钮）。 */
  readonly switchToSsh: () => void;
  /** 从 SSH 来源切回本地来源。 */
  readonly switchToLocal: () => void;
  /** 已加载的 SSH 连接列表（懒加载，未切到 SSH 来源时为空）。 */
  readonly sshConnections: readonly SshPickerConnection[];
  /** 可直接展开给 `<WorkspacePickerModal {...localPickerProps} />`。 */
  readonly localPickerProps: WorkspacePickerModalProps;
  /** 可直接展开给 `<SshWorkspacePickerModal {...sshPickerProps} />`。 */
  readonly sshPickerProps: SshWorkspacePickerModalProps;
}

/**
 * SSH 连接列表加载的统一包装：置 loading → try → catch 交给 `onError` → finally 清 loading。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本 hook 这处 try
 * 会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runSshConnectionsLoadOnce(ctx: {
  setLoading: (loading: boolean) => void;
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setLoading(true);
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.setLoading(false);
  }
}

export function useWorkspacePickerSources({
  gatewayUrl,
  token,
  initialPath,
  initialSshConnectionId,
  initialSource = 'local',
  onSelectLocal,
  onSelectSsh,
  onCreateLocal,
  onCreateSsh,
  onEditLocal,
  onEditSsh,
  onDismiss,
  localSource,
  sshSource,
}: UseWorkspacePickerSourcesOptions): UseWorkspacePickerSourcesResult {
  const [isOpen, setIsOpen] = useState(false);
  const [source, setSource] = useState<WorkspacePickerSource>(initialSource);
  /**
   * 本次打开弹窗的用途。合并成一个枚举而不是两个布尔：create 与 edit 互斥，
   * 两个独立布尔迟早会出现「又 create 又 edit」的非法组合，落到 onSelect 分流就是
   * 一次误迁移。
   */
  const [pickerMode, setPickerMode] = useState<'browse' | 'create' | 'edit'>('browse');
  /**
   * 本次打开时的初始目录覆盖。
   *
   * `initialPath` 是 hook 的静态入参（通常是「当前选中工作区」），而编辑某个**非当前**
   * 分组时需要从该分组自己的路径开始浏览；不覆盖就会让用户在一个不相干的目录里找路径。
   */
  const [openInitialPath, setOpenInitialPath] = useState<string | null>(null);
  const [sshConnections, setSshConnections] = useState<SshPickerConnection[]>([]);
  const [sshConnectionsLoading, setSshConnectionsLoading] = useState(false);

  // 本地数据源与 token 无关地固定在 client 上，token 变化时才重建。
  const defaultLocalDataSource = useMemo(
    () =>
      buildWorkspacePickerDataSource({
        client: createWorkspaceClient(gatewayUrl),
        token,
      }),
    [gatewayUrl, token],
  );

  /** 懒加载 SSH 连接列表：切到 SSH 来源时才拉取，避免每次打开弹窗都打网关。 */
  const loadSshConnections = useCallback(async (): Promise<void> => {
    if (!token) {
      setSshConnections([]);
      return;
    }
    // 置 loading 与 try/catch/finally 一起下沉到模块级
    // `runSshConnectionsLoadOnce`（见其注释）。
    await runSshConnectionsLoadOnce({
      setLoading: setSshConnectionsLoading,
      onError: (error) => {
        toast(error instanceof Error ? error.message : '加载 SSH 连接失败', 'error');
        setSshConnections([]);
      },
      run: async () => {
        setSshConnections(await createSshClient(gatewayUrl).list(token));
      },
    });
  }, [gatewayUrl, token]);

  const openLocal = useCallback(
    (mode: 'browse' | 'create' | 'edit' = 'browse', options?: { initialPath?: string }): void => {
      setPickerMode(mode);
      setOpenInitialPath(options?.initialPath ?? null);
      setSource('local');
      setIsOpen(true);
    },
    [],
  );

  const switchToSsh = useCallback((): void => {
    setSource('ssh');
    void loadSshConnections();
  }, [loadSshConnections]);

  const openSsh = useCallback(
    (mode: 'browse' | 'edit' = 'browse', options?: { initialPath?: string }): void => {
      setPickerMode(mode);
      setOpenInitialPath(options?.initialPath ?? null);
      setSource('ssh');
      setIsOpen(true);
      void loadSshConnections();
    },
    [loadSshConnections],
  );

  const switchToLocal = useCallback((): void => {
    setSource('local');
  }, []);

  /** 统一关闭：模式 / 来源 / 路径覆盖全部复位，避免下次打开沿用上一次的用途。 */
  const close = useCallback((): void => {
    setIsOpen(false);
    setSource(initialSource);
    setPickerMode('browse');
    setOpenInitialPath(null);
    onDismiss?.();
  }, [initialSource, onDismiss]);

  /**
   * 新建 SSH 连接：入库后尽力自动握手一次，让用户立刻能浏览远端目录。
   * 自动连接失败不向上抛错（连接已入库），只提示可在设置里重试。
   */
  const createSshConnection = useCallback(
    async (draft: SshConnectionDraft): Promise<SshPickerConnection> => {
      if (!token) {
        throw new Error('未登录，无法保存 SSH 连接。');
      }

      const client = createSshClient(gatewayUrl);
      const created = await client.create(token, {
        name: draft.name,
        host: draft.host,
        port: draft.port,
        username: draft.username,
        authType: draft.authType,
        ...(draft.password ? { password: draft.password } : {}),
        ...(draft.authType === 'key' || draft.authType === 'key-password'
          ? draft.privateKey
            ? { privateKey: draft.privateKey, privateKeyPath: null }
            : draft.privateKeyPath
              ? { privateKeyPath: draft.privateKeyPath, privateKey: null }
              : {}
          : {}),
        ...(draft.passphrase ? { passphrase: draft.passphrase } : {}),
      });

      let resolved: SshPickerConnection = created;
      try {
        await client.connect(token, created.id);
        // create 返回的是「创建时」的状态；connect 未抛错即握手成功，
        // 不按握手结果推进的话弹窗会误判为未连通而不去读远端目录。
        resolved = { ...created, status: 'connected' };
      } catch (error: unknown) {
        toast(
          `连接已保存，但自动连接失败：${error instanceof Error ? error.message : '未知错误'}`,
          'warning',
        );
      }

      await loadSshConnections();
      return resolved;
    },
    [gatewayUrl, loadSshConnections, token],
  );

  /**
   * 更新已有连接配置（PATCH /ssh/connections/:id）。
   * 未提供的字段按「保留原值」处理，因此编辑表单里留空的密码不会清空已存凭据。
   */
  const updateSshConnection = useCallback(
    async (connectionId: string, draft: SshConnectionDraft): Promise<SshPickerConnection> => {
      if (!token) {
        throw new Error('未登录，无法更新 SSH 连接。');
      }

      const updated = await createSshClient(gatewayUrl).update(token, connectionId, {
        name: draft.name,
        host: draft.host,
        port: draft.port,
        username: draft.username,
        authType: draft.authType,
        ...(draft.password !== undefined ? { password: draft.password } : {}),
        ...(draft.authType === 'key' || draft.authType === 'key-password'
          ? draft.privateKey
            ? { privateKey: draft.privateKey, privateKeyPath: null }
            : draft.privateKeyPath
              ? { privateKeyPath: draft.privateKeyPath, privateKey: null }
              : {}
          : {}),
        ...(draft.passphrase ? { passphrase: draft.passphrase } : {}),
      });

      await loadSshConnections();
      return updated;
    },
    [gatewayUrl, loadSshConnections, token],
  );

  /** 测试连接：让网关实际握手一次远端，随后刷新列表同步状态。 */
  const testSshConnection = useCallback(
    async (connectionId: string): Promise<void> => {
      if (!token) {
        throw new Error('未登录，无法测试 SSH 连接。');
      }
      await createSshClient(gatewayUrl).connect(token, connectionId);
      await loadSshConnections();
    },
    [gatewayUrl, loadSshConnections, token],
  );

  const fetchSshTree = useCallback(
    async (connectionId: string, path: string): Promise<FileTreeNode[]> => {
      if (!token) {
        throw new Error('未登录，无法读取远端目录。');
      }
      const entries = await createSshClient(gatewayUrl).listFiles(token, connectionId, path);
      return entries.map((entry) => ({
        name: entry.name,
        path: entry.path,
        type: entry.kind,
      }));
    },
    [gatewayUrl, token],
  );

  const createSshDirectory = useCallback(
    async (connectionId: string, path: string): Promise<void> => {
      if (!token) {
        throw new Error('未登录，无法创建远端目录。');
      }
      await createSshClient(gatewayUrl).mkdir(token, { connectionId, path });
    },
    [gatewayUrl, token],
  );

  const localPickerProps = useMemo<WorkspacePickerModalProps>(
    () => ({
      isOpen: isOpen && source === 'local',
      onClose: close,
      onSelect: async (path: string) => {
        // 三种用途各走各的收口：create = 新建工作区（只登记），edit = 改已有工作区
        // 路径（调用方负责迁移会话），browse = 选择并绑定到当前会话。
        // 落地收口抛错时不在此关闭：弹窗要保持打开才能把错误展示给用户。
        const selectHandler =
          pickerMode === 'edit' && onEditLocal
            ? onEditLocal
            : pickerMode === 'create' && onCreateLocal
              ? onCreateLocal
              : onSelectLocal;
        await selectHandler(path);
        close();
      },
      fetchRootPath: defaultLocalDataSource.fetchRootPath,
      fetchWorkspaceRoots: defaultLocalDataSource.fetchWorkspaceRoots,
      fetchTree: localSource?.fetchTree ?? defaultLocalDataSource.fetchTree,
      createDirectory: localSource?.createDirectory ?? defaultLocalDataSource.createDirectory,
      validatePath: localSource?.validatePath ?? defaultLocalDataSource.validatePath,
      loading: localSource?.loading,
      initialPath: openInitialPath ?? initialPath,
      initialCreateMode: pickerMode === 'create',
      onSwitchToSshSource: switchToSsh,
    }),
    [
      close,
      openInitialPath,
      pickerMode,
      defaultLocalDataSource,
      initialPath,
      isOpen,
      localSource,
      onCreateLocal,
      onEditLocal,
      onSelectLocal,
      source,
      switchToSsh,
    ],
  );

  const sshPickerProps = useMemo<SshWorkspacePickerModalProps>(
    () => ({
      isOpen: isOpen && source === 'ssh',
      onClose: close,
      connections: sshConnections,
      loadingConnections: sshConnectionsLoading,
      // 从「新建工作空间」入口切到 SSH 来源时，同样直接展开新建远端文件夹表单，
      // 并让确认动作走「只登记、不改会话绑定」的创建收口。
      initialCreateMode: pickerMode === 'create',
      initialPath: openInitialPath ?? undefined,
      onSelect: async (selection: SshWorkspaceSelection) => {
        const selectHandler =
          pickerMode === 'edit' && onEditSsh
            ? onEditSsh
            : pickerMode === 'create' && onCreateSsh
              ? onCreateSsh
              : onSelectSsh;
        await selectHandler(selection);
        close();
      },
      fetchTree: sshSource?.fetchTree ?? fetchSshTree,
      createDirectory: sshSource?.createDirectory ?? createSshDirectory,
      onSwitchToLocalSource: switchToLocal,
      onCreateConnection: createSshConnection,
      onUpdateConnection: updateSshConnection,
      onTestConnection: testSshConnection,
      initialConnectionId: initialSshConnectionId ?? null,
    }),
    [
      close,
      openInitialPath,
      pickerMode,
      createSshConnection,
      createSshDirectory,
      fetchSshTree,
      initialSshConnectionId,
      isOpen,
      // onSelectSsh：编译器把它推断为依赖（"Inferred different dependency than source"，
      // 见 apps/web/AGENTS.md ②）。
      onCreateSsh,
      onEditSsh,
      onSelectSsh,
      source,
      sshConnections,
      sshConnectionsLoading,
      sshSource,
      switchToLocal,
      testSshConnection,
      updateSshConnection,
    ],
  );

  return {
    isOpen,
    source,
    openLocal,
    openSsh,
    close,
    switchToSsh,
    switchToLocal,
    sshConnections,
    localPickerProps,
    sshPickerProps,
  };
}
