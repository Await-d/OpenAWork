/**
 * blame 栏 — 数据与 Monaco 集成
 * ─────────────────────────────
 *
 * 一个 hook 收口三件事：**什么时候要 blame**（可见区间变化）、**去哪拿**（网关
 * `/workspace/git/blame`）、**拿到了怎么画**（一个覆盖可见区的 content widget）。
 *
 * 为什么用 content widget 而不是逐行 decoration：
 *  - decoration 只能往行首塞**行内文本**，那会把代码往右推（Monaco 的 `after` 装饰
 *    在行尾，`before` 在行首但同样占正文宽度），而 blame 栏必须挂在行号 gutter 与
 *    正文之间且不改变正文位置。
 *  - 每行一个 widget 在 400 行区间上就是 400 个 DOM 节点 + 400 次 layout。
 *  - 一个覆盖可见区的 widget，内部用绝对定位逐行摆放，成本是 O(可见行数)。
 *
 * 三条刻意的取舍：
 *
 *  1. **`enabled === false` 时彻底不请求**。blame 是「看一眼作者」的能力，绝大多数
 *     编辑时刻都不需要它；默认关闭，用户点开才拉。
 *  2. **请求按「已覆盖区间」去重**。滚动会高频触发 `onDidScrollChange`，不去重等于
 *     每次滚动都打一次网关。
 *  3. **失败不重试、不弹窗**。blame 是辅助信息，失败就静默关掉（并在工具条上标出），
 *     不能因为它挡住编辑。文件未提交 / 不在 git 仓库里都是**正常情况**，不是错误。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { editor as MonacoEditorNs } from 'monaco-editor';
import type { GitBlameLineView, GitClient } from '@openAwork/web-client';
import {
  buildBlameAnnotations,
  computeBlameRequestRange,
  indexAnnotationsByLine,
  isRangeCovered,
  mergeCoverage,
  type BlameAnnotation,
  type BlameCoverage,
} from './blame-model.js';
import { getRelativePath, isAbsolutePath } from '../../../utils/workspace-path.js';

export interface UseFileBlameOptions {
  readonly client: GitClient;
  readonly token: string | null;
  /** 工作区根；为 null 时不请求（面板还没绑定工作区）。 */
  readonly workspacePath: string | null;
  /** 当前文件的工作区相对路径；为 null 时不请求。 */
  readonly filePath: string | null;
  readonly enabled: boolean;
}

export interface FileBlameState {
  /** 按行号索引的注解；未覆盖的行查不到。 */
  readonly annotations: ReadonlyMap<number, BlameAnnotation>;
  readonly loading: boolean;
  /** 可展示的失败原因（`null` 表示没有失败）。 */
  readonly error: string | null;
  /** 文件不在 git 跟踪内（未跟踪 / 被忽略）——正常情况，不当作错误。 */
  readonly untracked: boolean;
}

/** 正在飞的请求区间键（`start-end`）；同一区间不重复请求。 */
type BlameVisibleRangeKey = string;

// ─── Monaco 枚举的字面量 ─────────────────────────────────────────────────
//
// **刻意不 import 运行时的 `monaco-editor`**：它一被求值就会初始化整个编辑器运行时
// （注册全部语言、`document.queryCommandSupported` 探测等），在 jsdom / SSR / 任何
// 非浏览器环境直接抛错（实测：`document.queryCommandSupported is not a function`），
// 连 import 这个 hook 的测试都跑不起来。这两个值在 monaco 的公开 API 里是稳定契约：
//   EditorOption.lineHeight = 66
//   ContentWidgetPositionPreference.EXACT = 0
// 类型仍然来自 `monaco-editor` 的类型声明（`import type` 不产生运行时求值）。
const EDITOR_OPTION_LINE_HEIGHT = 66;
const CONTENT_WIDGET_POSITION_EXACT = 0;

/**
 * 归一下发给网关的 `filePath`。
 *
 * `/workspace/git/blame` **只接受工作区相对路径**：`routes/git.ts:2471` 的
 * `sanitizeWorkspaceRelativePath` 对绝对路径一律返回 `null`，路由随即 400。
 * 而 `OpenFile.path` 完全可能是绝对路径——聊天里点开一个绝对路径文件时
 * `resolve-bare-filename.ts:158`（`if (isAbsolutePath(rawPath)) return rawPath;`）
 * 会把它原样留在 `OpenFile.path` 上，`FileEditorPanel` 再原样传给本 hook。
 *
 * 不归一的后果不是「blame 不显示」而是「打开 blame 之后每个可见区都打一次必被
 * 拒绝的请求」——开发日志里 23 条 `/workspace/git/blame` 400（其中 18 条挤在
 * 同一秒）就是它。
 *
 * 折不出相对路径（跨工作区 / `~/` 家目录 / `.` 目录本身）时返回 `null`，调用方
 * 据此**不请求**：宁可不显示 blame，也不发一条注定被拒的请求。
 */
function resolveBlameFilePath(filePath: string, workspacePath: string): string | null {
  const trimmed = filePath.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (!isAbsolutePath(trimmed)) {
    return trimmed;
  }
  const relative = getRelativePath(trimmed, workspacePath);
  if (relative === null || relative.length === 0 || relative === '.') {
    return null;
  }
  return relative;
}

const IDLE: FileBlameState = {
  annotations: new Map(),
  error: null,
  loading: false,
  untracked: false,
};

/**
 * 把一个「覆盖可见区」的 content widget 挂到编辑器上，并在滚动时重排。
 *
 * 返回一个更新函数：数据变化时调用它重画；返回的清理函数会摘掉 widget 与监听。
 */
function attachBlameWidget(
  editor: MonacoEditorNs.IStandaloneCodeEditor,
  readRows: () => ReadonlyMap<number, BlameAnnotation>,
): { refresh: () => void; dispose: () => void } {
  const domNode = document.createElement('div');
  domNode.className = 'fe-blame-layer';
  // 不接收指针事件：它盖在正文上方，吃掉鼠标会让选区失效。
  domNode.style.pointerEvents = 'none';

  let visibleStart = 1;
  let visibleEnd = 1;

  const render = (): void => {
    const annotations = readRows();
    const lineHeight = editor.getOption(EDITOR_OPTION_LINE_HEIGHT);
    const fragments: string[] = [];
    for (let line = visibleStart; line <= visibleEnd; line += 1) {
      const annotation = annotations.get(line);
      if (annotation === undefined) continue;
      const top = editor.getTopForLineNumber(line);
      // 非块首行只画一条竖线（视觉上把同一提交连成一段），不重复文字。
      const text = annotation.isBlockStart
        ? `${annotation.author}${annotation.when.length > 0 ? ` · ${annotation.when}` : ''}`
        : '';
      fragments.push(
        `<div class="fe-blame-row${annotation.uncommitted ? ' fe-blame-row--dirty' : ''}"` +
          ` style="top:${top}px;height:${lineHeight}px"` +
          ` title="${escapeAttr(annotation.title)}">${escapeHtml(text)}</div>`,
      );
    }
    domNode.innerHTML = fragments.join('');
    editor.layoutContentWidget(widget);
  };

  const widget: MonacoEditorNs.IContentWidget = {
    getId: () => 'openAwork.file-blame',
    getDomNode: () => domNode,
    // 固定在可见区第一行的位置，靠内部绝对定位把各行摆到对应 top。
    getPosition: () => ({
      position: { column: 1, lineNumber: visibleStart },
      preference: [CONTENT_WIDGET_POSITION_EXACT],
    }),
  };

  const syncVisible = (): void => {
    const ranges = editor.getVisibleRanges();
    const first = ranges[0];
    const last = ranges[ranges.length - 1];
    visibleStart = first?.startLineNumber ?? 1;
    visibleEnd = last?.endLineNumber ?? visibleStart;
    render();
  };

  editor.addContentWidget(widget);
  syncVisible();

  const scrollSub = editor.onDidScrollChange(() => syncVisible());
  const layoutSub = editor.onDidLayoutChange(() => syncVisible());
  const modelSub = editor.onDidChangeModel(() => syncVisible());

  return {
    dispose: () => {
      scrollSub.dispose();
      layoutSub.dispose();
      modelSub.dispose();
      editor.removeContentWidget(widget);
      domNode.remove();
    },
    refresh: () => syncVisible(),
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/\n/g, '&#10;');
}

/**
 * 当前编辑器可见区间的**行号**（1 基，含）。
 *
 * 导出是为了让 hook 外部（例如「跳到某行」后主动刷新）能拿到同一口径。
 */
export function readVisibleLineRange(
  editor: MonacoEditorNs.IStandaloneCodeEditor,
): { start: number; end: number } | null {
  const ranges = editor.getVisibleRanges();
  if (ranges.length === 0) return null;
  const first = ranges[0];
  const last = ranges[ranges.length - 1];
  if (first === undefined || last === undefined) return null;
  return { end: last.endLineNumber, start: first.startLineNumber };
}

export function useFileBlame({
  client,
  enabled,
  filePath,
  token,
  workspacePath,
}: UseFileBlameOptions): FileBlameState & {
  attach: (editor: MonacoEditorNs.IStandaloneCodeEditor) => () => void;
} {
  const [state, setState] = useState<FileBlameState>(IDLE);

  /** 已拿到的原始行，按行号索引（用于重算注解，避免重复请求）。 */
  const linesRef = useRef<Map<number, GitBlameLineView>>(new Map());
  /** 已覆盖的区间。 */
  const coverageRef = useRef<BlameCoverage>([]);
  /** 正在飞的请求的区间，避免同一区间并发重复请求。 */
  const inflightRef = useRef<BlameVisibleRangeKey | null>(null);
  /** 编辑器实例与重画函数；数据更新后靠它把新行画上去。 */
  const widgetRef = useRef<{ refresh: () => void } | null>(null);
  /** 请求序号：切文件 / 关开关后，旧响应必须作废。 */
  const requestSeqRef = useRef(0);
  /**
   * 失败锁：本文件在本次开关周期内已经失败过，不再发任何请求。
   *
   * 文件头「3. 失败不重试」原本只有 `inflightRef`（单槽位、只在**完全相同的**
   * 区间并发时生效）挡着，失败后区间既没进 `coverageRef`、也没留下「试过了」的
   * 痕迹，于是下一次 `onDidScrollChange` 只要算出不同区间就再打一次——滚动不停，
   * 请求不停。用户重新拨一次「行级归属」开关会走到下面的 reset effect，锁随之
   * 解开，所以「失败后想再看一眼」仍然可行。
   */
  const failedRef = useRef(false);

  // 换文件 / 换工作区 / 关开关 → 全部清空。留着上一个文件的作者名比空白糟得多。
  useEffect(() => {
    requestSeqRef.current += 1;
    linesRef.current = new Map();
    coverageRef.current = [];
    inflightRef.current = null;
    failedRef.current = false;
    setState(IDLE);
  }, [enabled, filePath, workspacePath]);

  const ensureRange = useCallback(
    (range: { start: number; end: number }): void => {
      if (!enabled || !token || !workspacePath || !filePath) return;
      if (failedRef.current) return;
      const resolvedFilePath = resolveBlameFilePath(filePath, workspacePath);
      if (resolvedFilePath === null) return;
      if (isRangeCovered(coverageRef.current, range)) return;
      const key = `${range.start}-${range.end}`;
      if (inflightRef.current === key) return;
      inflightRef.current = key;
      const seq = requestSeqRef.current;
      setState((previous) => ({ ...previous, error: null, loading: true }));

      void (async () => {
        try {
          const result = await client.blame(
            token,
            workspacePath,
            resolvedFilePath,
            range.start,
            range.end,
          );
          if (seq !== requestSeqRef.current) return;
          for (const line of result.lines) linesRef.current.set(line.line, line);
          coverageRef.current = mergeCoverage(coverageRef.current, range);
          const annotations = indexAnnotationsByLine(
            buildBlameAnnotations([...linesRef.current.values()].sort((a, b) => a.line - b.line)),
          );
          setState({ annotations, error: null, loading: false, untracked: false });
          widgetRef.current?.refresh();
        } catch (error) {
          if (seq !== requestSeqRef.current) return;
          // 失败即锁定本文件（含「未提交」这类正常 4xx：整个文件都拿不到归属，
          // 换个区间重试同样拿不到）。解绑见 reset effect。
          failedRef.current = true;
          // 「文件还没提交」在网关侧是一个正常的 4xx，不是故障。这类文案有三种真实形态，
          // 都按「未跟踪」处理，避免把正常状态渲染成红色错误：
          //   - `fatal: no such ref: HEAD`（空仓库，git 原文）
          //   - 网关自己的 `... has no commits yet` / `not committed`
          //   - `untracked` / `not tracked`
          // 注意 `no\s+head` 匹配不到 `no such ref: HEAD`（中间还有两个词），
          // 所以这里用「no … HEAD」的宽松跨词匹配，而不是紧邻匹配。
          const message = error instanceof Error ? error.message : String(error);
          const untracked =
            /no\s+(?:such\s+(?:ref|object)\s*:?\s*)?head/i.test(message) ||
            /not\s+commit|untracked|not\s+tracked|has\s+no\s+commits?/i.test(message);
          setState({
            annotations: new Map(),
            error: untracked ? null : message,
            loading: false,
            untracked,
          });
        } finally {
          if (inflightRef.current === key) inflightRef.current = null;
        }
      })();
    },
    [client, enabled, filePath, token, workspacePath],
  );

  /**
   * 挂到编辑器上：首次挂载立刻算一次区间，之后由 widget 的滚动监听驱动。
   *
   * 这里刻意**不**在每次滚动都读区间：widget 内部已经维护 `visibleStart/End`，
   * 但「要不要请求新数据」的判断在 hook 里——所以 widget 每次滚动后回调一次
   * `onVisibleChanged`，由它决定是否 `ensureRange`。
   */
  const attach = useCallback(
    (editor: MonacoEditorNs.IStandaloneCodeEditor): (() => void) => {
      if (!enabled) return () => {};
      const handle = attachBlameWidget(editor, () => {
        return indexAnnotationsByLine(
          buildBlameAnnotations([...linesRef.current.values()].sort((a, b) => a.line - b.line)),
        );
      });
      widgetRef.current = handle;

      // 一屏行数 = 可视高度 / 行高；模型未就绪（行高为 0）时退回 30 行。
      // `getOption` 是按 option 重载的泛型，传字面量 66 会被推断成 boolean 分支，
      // 所以显式收窄成 number（lineHeight 这个 option 的真实类型）。
      // `getOption` 是重载泛型：传字面量 66 时 TS 匹配不到具体选项，退化成 boolean
      // 分支。这里是「拿运行时值、类型由 monaco 的 option 定义保证」，所以双重断言
      // 而不是 `as number`（后者会被 TS2352 拒绝）。
      const lineHeight = editor.getOption(EDITOR_OPTION_LINE_HEIGHT) as unknown as number;
      const visibleHeight = editor.getLayoutInfo().height;
      const lineCount =
        lineHeight > 0 && visibleHeight > 0
          ? Math.max(1, Math.floor(visibleHeight / lineHeight))
          : 30;

      const maybeFetch = (): void => {
        const visible = readVisibleLineRange(editor);
        if (visible === null) return;
        const model = editor.getModel();
        const totalLines = model?.getLineCount() ?? 0;
        const range = computeBlameRequestRange(visible, totalLines, lineCount);
        if (range !== null) ensureRange(range);
      };

      maybeFetch();
      const sub = editor.onDidScrollChange(() => maybeFetch());

      return () => {
        sub.dispose();
        handle.dispose();
        widgetRef.current = null;
      };
    },
    [enabled, ensureRange],
  );

  return { ...state, attach };
}
