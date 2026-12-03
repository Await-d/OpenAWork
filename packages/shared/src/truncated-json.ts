/**
 * 被截断 JSON 的确定性结构修复（纯函数、零依赖）。
 *
 * ## 解决什么问题
 *
 * 工具输出与 PTC 结论会在两条路径上被**按字符**切断：
 *
 * - **存储层**：`run_code` 的结论超过 `CODE_RUN_RESULT_MAX_CHARS` 后被 `slice` 成
 *   「头部 + 一句提示」，切点几乎不可能落在字段边界上；
 * - **出口层**：`/recovery` 的瘦身会把超长字符串叶子截到 `SLIM_STRING_MAX_CHARS`。
 *
 * 严格 `JSON.parse` 在这种输入上必然失败，于是整块退化成纯文本——用户看到的是一坨
 * 断在中间的 JSON，连「有哪些字段」都读不出来。修复的办法是**补闭合**，不是猜内容。
 *
 * ## 修复顺序（先试保留内容最多的，逐级回退）
 *
 * 1. 结尾停在**值的字符串里** → 补 `"`（保留已收到的正文，比丢掉整个值更诚实）；
 * 2. 结尾停在 `\` 或半个 `\uXXXX` 转义里 → 丢弃该转义序列再补 `"`；
 * 3. 结尾停在键 / 冒号 / 半截 token 上 → 回退到**最后一个完整值**的边界；
 * 4. 未闭合的容器（`{` / `[`）按栈逆序补对应闭合符。
 *
 * ## 能救 / 不能救
 *
 * | 场景 | 结果 |
 * | --- | --- |
 * | 多字段对象，切点在数组或字段中间 | ✅ 救回切点之前的全部字段 |
 * | 切点落在某个长字符串值内部 | ✅ 救回该字符串（已收到的部分）与其之前的字段 |
 * | 单个值就超过上限 | ❌ 没有完整值可截 → 调用方走纯文本兜底 |
 * | 顶层是标量（数字 / 布尔 / 裸字符串） | ❌ 无从补闭合 |
 *
 * **救回来的是「结构」，不是「数据」**：尾部缺失是物理事实，任何修复都变不出来。
 * 因此返回值必须带 `truncated` 标记，调用方**必须**把它呈现成「内容不完整」，
 * 绝不能装作完整——那会让用户与模型基于残缺数据下结论。
 *
 * ## 为什么集中在这里
 *
 * 历史上这份逻辑有两份副本（`apps/web` 一份只按括号栈回退、`packages/shared-ui`
 * 一份带候选机制），能力不同、签名不同（`undefined` vs `null`）。两份实现必然漂移，
 * 而漂移的表现是「同一个工具在两种视图里修复结果不一样」。现在只此一份：
 * `shared-ui` 与 `apps/web` 都从这里 re-export，网关也直接引用。
 */

/**
 * 修复结果的统一形态。
 *
 * `truncated` 为 true 表示「严格解析失败、这份结果由补闭合得到」，尾部可能缺失；
 * 为 false 表示原文本来就是合法 JSON（`parseJsonTolerant` 走直通路径）。
 */
export interface TolerantJson {
  readonly value: unknown;
  readonly truncated: boolean;
}

/**
 * 修复的上限。修复是一次 O(n) 扫描，本身不贵；设上限是为了不把「几百 KB 的垃圾串」
 * 拖进渲染路径——那种体积下即便修好也没人会读，直接给原始文本更快。
 */
const REPAIR_MAX_CHARS = 400_000;

/** 最多尝试的修复候选数：先试最靠后的边界（保留内容最多）。 */
const MAX_REPAIR_ATTEMPTS = 6;

/**
 * 解析（必要时修复）一段 JSON 文本，**顶层允许对象或数组**。
 *
 * 非 `{` / `[` 开头、或修复后仍解析不出容器时返回 null —— 保持既有调用方的兜底
 * 语义（bash / grep 的裸文本、模型 return 的 markdown 都不该进入 JSON 解析）。
 */
export function parseJsonTolerant(raw: string): TolerantJson | null {
  let text = raw.trim();
  // 最多剥一层 JSON 字符串信封（总共两次解码），不递归解码任意正文。
  if (text.startsWith('"')) {
    try {
      const decoded: unknown = JSON.parse(text);
      if (typeof decoded !== 'string') return null;
      text = decoded.trim();
    } catch {
      return null;
    }
  }
  if (!isContainerStart(text)) return null;

  const direct = tryParseContainer(text);
  if (direct !== null) {
    return { value: direct, truncated: false };
  }

  const repaired = repairTruncatedJson(text);
  return repaired === null ? null : { value: repaired, truncated: true };
}

/**
 * 只做修复（不先尝试严格解析）：无法恢复时返回 null。
 *
 * 与 `parseJsonTolerant` 的分工：那个是「先信原文、不行再修」，这个纯做修复，供
 * 已经确定要修的调用方使用（例如出口瘦身：它已经知道这个值被裁过）。
 */
export function repairTruncatedJson(text: string): ContainerValue | null {
  const trimmed = text.trim();
  if (trimmed.length < 2 || trimmed.length > REPAIR_MAX_CHARS) return null;
  if (!isContainerStart(trimmed)) return null;

  for (const candidate of buildRepairCandidates(trimmed)) {
    const parsed = tryParseContainer(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** 顶层只认容器：标量没有「补闭合」这回事。 */
function isContainerStart(text: string): boolean {
  return text.startsWith('{') || text.startsWith('[');
}

/**
 * 容器解析结果。
 *
 * 顶层只可能是对象或数组：`isContainerStart` 已挡掉标量，所以用精确的联合类型而
 * 不是 `unknown | null`（后者里 `unknown` 会把 `null` 吸收掉，既过不了
 * `no-redundant-type-constituents`，也让调用方无法靠类型收窄区分「失败」）。
 */
type ContainerValue = Record<string, unknown> | unknown[];

function tryParseContainer(text: string): ContainerValue | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return null;
    return Array.isArray(parsed) ? parsed : (parsed as Record<string, unknown>);
  } catch {
    return null;
  }
}

/** 扫描出的「值已完整」边界：可从该处截断并补上 `closers`。 */
interface RepairAnchor {
  /** 截断位置（该下标之前的文本原样保留）。 */
  readonly cut: number;
  /** 截断位置需要补上的闭合符（内层在前）。 */
  readonly closers: string;
}

interface JsonScan {
  /** 未闭合容器的闭合符栈（内层在后）。 */
  readonly closers: string[];
  /** 扫描结束时是否停在字符串里。 */
  inString: boolean;
  /** 停在字符串里时，该字符串是对象的键。 */
  stringIsKey: boolean;
  /** 停在字符串里时，是否有未配对的反斜杠。 */
  escaped: boolean;
  /** 依次记录的值边界（越靠后越接近截断点）。 */
  readonly anchors: RepairAnchor[];
}

function buildRepairCandidates(text: string): string[] {
  const scan = scanJson(text);
  const closers = closersFor(scan.closers);
  const candidates: string[] = [];

  // 1. 结尾停在值字符串里：补 `"` 比丢掉整个值更诚实（保留已收到的正文）。
  if (scan.inString && !scan.stringIsKey) {
    const keep = stripIncompleteTrailingEscape(text, scan.escaped);
    candidates.push(`${text.slice(0, keep)}"${closers}`);
  }

  // 2. 结尾停在键 / 冒号 / 半截 token 上：回退到最后一个完整值边界。
  for (let index = scan.anchors.length - 1; index >= 0; index -= 1) {
    const anchor = scan.anchors[index];
    if (!anchor) continue;
    candidates.push(`${text.slice(0, anchor.cut)}${anchor.closers}`);
    if (candidates.length >= MAX_REPAIR_ATTEMPTS) break;
  }

  return candidates;
}

/**
 * 结尾若停在 `\`（转义中）或半个 `\uXXXX` 里，返回应保留的长度。
 *
 * `\u4e2` 这类半截转义必须整段丢弃：补上 `"` 仍是非法 JSON，会让修复白跑一轮。
 */
function stripIncompleteTrailingEscape(text: string, escaped: boolean): number {
  const unicodeTail = /\\(?:u[0-9a-fA-F]{0,3})?$/.exec(text);
  if (unicodeTail && unicodeTail[0].includes('u')) {
    return unicodeTail.index;
  }
  if (escaped) {
    return text.length - 1;
  }
  return text.length;
}

function closersFor(closers: readonly string[]): string {
  // 不用 `toReversed()`：这里要兼容 target 较旧的消费者（mobile 的 Metro 亦会打包
  // 本文件），`slice().reverse()` 在所有目标上都有。
  return closers.slice().reverse().join('');
}

function scanJson(text: string): JsonScan {
  const closers: string[] = [];
  const anchors: RepairAnchor[] = [];
  let inString = false;
  let escaped = false;
  let stringIsKey = false;
  let expectingKey = true;
  let index = 0;

  const noteAnchor = (cut: number): void => {
    anchors.push({ closers: closersFor(closers), cut });
  };

  while (index < text.length) {
    const char = text[index]!;

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
        if (!stringIsKey) {
          noteAnchor(index + 1);
        }
      }
      index += 1;
      continue;
    }

    if (char === '"') {
      inString = true;
      escaped = false;
      stringIsKey = expectingKey && closers[closers.length - 1] === '}';
      index += 1;
      continue;
    }

    if (char === '{') {
      closers.push('}');
      expectingKey = true;
      index += 1;
      continue;
    }

    if (char === '[') {
      closers.push(']');
      expectingKey = false;
      index += 1;
      continue;
    }

    if (char === '}' || char === ']') {
      closers.pop();
      noteAnchor(index + 1);
      index += 1;
      continue;
    }

    if (char === ',') {
      expectingKey = closers[closers.length - 1] === '}';
      index += 1;
      continue;
    }

    if (char === ':') {
      expectingKey = false;
      index += 1;
      continue;
    }

    const literal = readValueToken(text, index);
    if (literal !== null) {
      index = literal.end;
      // 数字 / 字面量只有在后面跟着结构性字符或已到结尾时才算完整：
      // `{"bytes":93` 这种半截数字会被判为完整，但结果带 truncated 标记，
      // 调用方必须如实告知用户，因此可接受。
      const next = text[literal.end];
      if (next === undefined || isStructural(next)) {
        noteAnchor(literal.end);
      }
      continue;
    }

    // 认不出的字符：停止扫描，由候选解析阶段兜底判失败。
    break;
  }

  return { anchors, closers, escaped, inString, stringIsKey };
}

interface ValueToken {
  end: number;
}

function readValueToken(text: string, start: number): ValueToken | null {
  const rest = text.slice(start);
  const number = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
  if (number) {
    return { end: start + number[0].length };
  }
  for (const literal of ['true', 'false', 'null'] as const) {
    if (rest.startsWith(literal)) {
      return { end: start + literal.length };
    }
  }
  return null;
}

function isStructural(char: string): boolean {
  return (
    char === ',' ||
    char === '}' ||
    char === ']' ||
    char === ' ' ||
    char === '\t' ||
    char === '\n' ||
    char === '\r'
  );
}
