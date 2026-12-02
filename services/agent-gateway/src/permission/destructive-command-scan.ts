/**
 * 从 `run_code` 源码里静态识别**破坏性命令**，只用于在审批 `reason` 里点名。
 *
 * ## 为什么需要它
 *
 * `run_code` 的外层批准会通过 `code-run-delegation` 覆盖静态可见的子工具
 * （`bash` / `run_bash_in_background` / `interactive_bash` 的权限类别都是 `bash`），
 * 因此脚本里的 `rm -rf` **不会**再单独弹一次窗 —— 审批人唯一的机会就是外层那一屏。
 * 而 `reason` 原本只写「有副作用：bash」，要看出「要删东西」只能逐行读代码，
 * 而 `codePreview` 还有 4000 字符上限（超长脚本会被截断）。
 *
 * ## 为什么它不参与授权判定
 *
 * 这是**启发式**匹配：`rm` 可能只是变量名，`git clean` 可能出现在注释里。把它接进
 * 权限语义（升 riskLevel、强制 ask、拒绝委派）等于新增一条需要长期维护的安全边界，
 * 而误报的代价是「正常脚本被拦」、漏报的代价只是「文案少一句提醒」—— 两侧不对称，
 * 所以它只写文案。真正的主门仍是权限阶梯（`permission-ladder.ts`）。
 *
 * 与 `bash-dynamic-evaluation-policy` 的分工：那条管「命令替换必须逐次人工确认」，
 * 是硬护栏；本模块管「让人在唯一那一屏里看见关键风险」，是信息增强。
 */

/** `reason` 里最多列出几条（再多会把主文案淹没）。 */
export const DESTRUCTIVE_SCAN_MAX_LABELS = 3;

interface DestructivePattern {
  /** `reason` 里展示的中文标签。 */
  readonly label: string;
  /** 命中即认为代码里出现该类操作。**不要加 `g` 标志**（`test` 会带 lastIndex 状态）。 */
  readonly pattern: RegExp;
}

/**
 * 破坏性操作清单。
 *
 * 准入标准：**不可逆或大面积**地丢数据。像 `chmod 777`（权限放大）、`kill`（进程）
 * 这类虽然危险但不属于「删了找不回来」，刻意不收 —— 清单越长，误报越多，主文案越糊。
 */
const DESTRUCTIVE_PATTERNS: readonly DestructivePattern[] = [
  // POSIX 递归 / 强制删除。`-rf` / `-fr` / `-Rf` / `-r` / `-f` 都命中。
  { label: '删除文件（rm -r / -f）', pattern: /\brm\s+-[A-Za-z]*[rRf]/ },
  // 丢弃未跟踪文件 / 本地改动：两者都会让工作区里没提交的东西直接消失。
  { label: '丢弃未跟踪文件（git clean）', pattern: /\bgit\s+clean\b/ },
  { label: '丢弃本地改动（git reset --hard）', pattern: /\bgit\s+reset\s+--hard\b/ },
  // Windows 侧等价物。
  { label: '递归删除（Remove-Item -Recurse）', pattern: /\bRemove-Item\b[^\n]*-Recurse/i },
  { label: '递归删除目录（rd /s）', pattern: /\brd\s+\/s/i },
  { label: '强制删除（del /f）', pattern: /\bdel\s+\/[fsq]/i },
  // 设备级破坏：不可逆且影响面远超工作区。
  { label: '格式化文件系统（mkfs）', pattern: /\bmkfs(?:\.\w+)?\b/ },
  { label: '裸写块设备（dd if=）', pattern: /\bdd\s+if=/ },
  { label: '直写磁盘设备（> /dev/sd）', pattern: />\s*\/dev\/(?:sd|nvme|disk)/ },
  // 脚本语言自带的删除接口。vm 沙箱只注入 `tools` / `console`，但**它不是安全边界**
  // （Bun 下仍能逃逸拿到宿主对象），所以这类写法同样值得点名。
  {
    label: 'Node fs 删除接口',
    pattern: /\bfs\s*\.\s*(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\s*\(/,
  },
  { label: 'rimraf 删除', pattern: /\brimraf\s*\(/ },
  { label: '清空文件（truncate -s 0）', pattern: /\btruncate\s+-s\s*0\b/ },
  // 强推会改写远端历史，对协作仓库同样不可逆。
  { label: '强推远端（git push --force）', pattern: /\bgit\s+push\b[^\n]*--force\b/ },
];

/**
 * 返回代码里命中的破坏性操作标签（去重、按清单顺序、最多
 * `DESTRUCTIVE_SCAN_MAX_LABELS` 条）。空数组表示未命中。
 */
export function scanDestructiveCommands(code: string): string[] {
  if (code.trim().length === 0) return [];

  const labels: string[] = [];
  for (const entry of DESTRUCTIVE_PATTERNS) {
    if (!entry.pattern.test(code)) continue;
    if (labels.includes(entry.label)) continue;
    labels.push(entry.label);
    if (labels.length >= DESTRUCTIVE_SCAN_MAX_LABELS) break;
  }
  return labels;
}
