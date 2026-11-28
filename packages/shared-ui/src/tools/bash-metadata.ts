/**
 * `<bash_metadata>` 的展示层拆分。
 *
 * 网关会在 bash 结果末尾追加一坨模型可见的元信息：
 *
 * ```
 * <bash_metadata>
 * [ssh] executed on root@192.168.123.3:22 (cwd: /)
 * </bash_metadata>
 * ```
 *
 * 它是**写给模型**的（模型要知道自己跑在远端、超时了该重试更长的 timeout、grep 的退出码 1
 * 是正常的），但前端原先把它当 stdout 原样铺进终端卡 —— 用户看到的是一段 XML 标签加英文
 * 机器格式，还会误以为是命令的真实输出。
 *
 * 这里负责把两件事分开：
 *   1. `body` —— 真正的命令输出，交给终端卡渲染；
 *   2. `notes` —— 块里的提示，逐条中文化后作为卡片底部提示（这些提示对用户同样有用，
 *      超时 / 被中止 / 输出被截断都不该静默消失）。
 *
 * SSH 那一行不进 notes：它的信息由结构化字段 `remote` 承担（见 `BashTerminalView.remoteLabel`）。
 * 结构字段缺失时（历史会话里存下来的旧结果没有该字段）从这一行回退解析，保证老数据也能显示出
 * 「这条命令跑在哪台机器上」。
 */

/** 拆分结果。 */
export interface BashMetadataSplit {
  /** 去掉 metadata 块后的展示内容。 */
  body: string;
  /** 需要展示给用户的提示（已中文化）；顺序与 metadata 内一致。 */
  notes: string[];
  /** 从 `<bash_metadata>` 回退解析出的远端标签（结构化字段缺失时使用）。 */
  remoteLabel?: string;
}

/**
 * metadata 块固定在输出末尾（网关用 `finalOutput += ...` 追加）。
 *
 * 刻意锚定结尾：命令输出里本身也可能出现 `<bash_metadata>` 字样（比如 grep 一个仓库），
 * 不锚定会把用户内容里的这段当成元信息吃掉。
 */
const METADATA_BLOCK_PATTERN = /\n*<bash_metadata>\r?\n([\s\S]*?)\r?\n<\/bash_metadata>\s*$/;

/** `[ssh] executed on <label> (cwd: <dir>)` —— 网关 `formatRemoteTargetLabel` 的输出。 */
const SSH_TARGET_PATTERN = /^\[ssh\] executed on (\S+) \(cwd:\s*(.+)\)$/;

/**
 * 已知的英文模板 → 中文提示。
 *
 * 这几条是网关里的固定模板（见 `bash-tools.ts` 与 `ssh-remote-execution.ts` 的 metadata 拼装），
 * 所以按模板匹配是安全的；匹配不上的一律原文保留 —— 网关还有一批提示本来就是中文
 * （PowerShell 兼容性、包管理器建议、良性退出码解释），它们不需要翻译，也不能因为
 * 匹配失败被丢掉。
 */
const ENGLISH_NOTE_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  render: (match: RegExpExecArray) => string;
}> = [
  {
    // bash tool terminated command after exceeding timeout 120000 ms. If this command...
    pattern: /^bash tool terminated command after exceeding timeout (\d+)\s*ms\./i,
    render: (match) => `命令执行超过 ${Number(match[1])} ms 超时上限，已终止`,
  },
  {
    pattern: /^User aborted the command$/i,
    render: () => '用户中止了命令',
  },
  {
    pattern: /^bash tool failed to spawn the command:\s*(.+)$/i,
    render: (match) => `命令启动失败：${match[1] ?? ''}`.trim(),
  },
  {
    // Process terminated by signal SIGTERM (exit code 143).
    pattern: /^Process terminated by signal (\S+)\s*\(exit code (-?\d+)\)\.?$/i,
    render: (match) => `进程被信号 ${match[1] ?? ''} 终止（退出码 ${match[2] ?? ''}）`,
  },
  {
    pattern: /^Remote output exceeded the per-stream cap and was truncated before transmission\.$/i,
    render: () => '远端输出超过单流上限，传输前已截断',
  },
];

/** 把单行 metadata 译成中文；返回 null 表示这行不该进 notes（例如 SSH 目标行）。 */
function localizeMetadataLine(line: string, sink: { remoteLabel?: string }): string | null {
  const sshMatch = SSH_TARGET_PATTERN.exec(line);
  if (sshMatch) {
    sink.remoteLabel = sshMatch[1];
    return null;
  }

  for (const { pattern, render } of ENGLISH_NOTE_PATTERNS) {
    const match = pattern.exec(line);
    if (match) return render(match);
  }

  return line;
}

/**
 * 拆分 `output` 里的 `<bash_metadata>` 块。
 *
 * 没有该块时原样返回（绝大多数本地成功命令），调用方不必额外判断。
 */
export function splitBashMetadata(raw: string | undefined): BashMetadataSplit {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { body: raw ?? '', notes: [] };
  }

  const match = METADATA_BLOCK_PATTERN.exec(raw);
  if (!match) {
    return { body: raw, notes: [] };
  }

  const body = raw.slice(0, match.index);
  const sink: { remoteLabel?: string } = {};
  const notes: string[] = [];
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const localized = localizeMetadataLine(trimmed, sink);
    if (localized !== null && localized.length > 0) {
      notes.push(localized);
    }
  }

  return {
    body,
    notes,
    ...(sink.remoteLabel !== undefined ? { remoteLabel: sink.remoteLabel } : {}),
  };
}
