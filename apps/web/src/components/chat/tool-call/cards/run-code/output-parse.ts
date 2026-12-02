/**
 * `run_code` 的 output 解析层（纯函数、零 React）。
 *
 * ## 为什么单独一层
 *
 * 网关的 `output` 有两种落库形态：结构化对象，或**序列化后的 JSON 字符串**
 * （`normalizeToolResultOutputForStorage` 在体积超限时改写成字符串）。而后者还可能
 * 被存储上限**截断**——`JSON.parse` 直接抛错，整张卡就只剩一坨「原始输出」。
 *
 * 这正是「很多 PTC 内容直接是原始报文格式」的来源：解析失败后没有第二道兜底，
 * 用户看到的就是被切断的 JSON 片段。因此这里把「怎么从任意形态拿到可用的结构化
 * 结果」收口成三层：
 *
 * 1. **直接解析**——完整对象 / 完整 JSON 字符串（绝大多数情况）；
 * 2. **截断修复**——扫描出括号栈与最后一个完整值的边界，丢弃尾部半截字段后补闭合。
 *    救回来的是**部分**结果，所以必须带 `recovered` 标记，由展示层明确提示
 *    「内容不完整」，绝不能装作完整；
 * 3. **彻底失败**——只在这种情况下才把原始文本交给卡片（`rawText`）。
 *
 * ## 一条必须守住的边界
 *
 * `rawText` **只表示解析失败**。旧实现用「`result` 为空 + output 是字符串」判断是否
 * 显示原始输出，于是「脚本跑完但没 return」也会把整份 output JSON 铺出来——那是
 * 一个正常结果，不是解析失败。
 */

/** 网关 `codeRunToolOutputSchema` 的前端镜像（逐字段 optional：可能来自旧数据）。 */
export interface RunCodeOutputLike {
  ok?: unknown;
  result?: unknown;
  logs?: unknown;
  logsTruncated?: unknown;
  calls?: unknown;
  totalCalls?: unknown;
  callsTruncated?: unknown;
  degradedCalls?: unknown;
  failure?: unknown;
}

export interface ParsedRunCodeOutput {
  /** 解析出的结构化结果（截断修复时是**不完整**的，见 `recovered`）。 */
  data: RunCodeOutputLike;
  /** output 原始形态是字符串（说明经过了序列化落库）。 */
  fromString: boolean;
  /** 靠截断修复救回来的：字段可能缺失，展示层必须提示。 */
  recovered: boolean;
  /** 彻底解析失败时的原始文本；空串表示解析成功。 */
  rawText: string;
}

/**
 * 截断修复的输入上限。
 *
 * 修复是一次 O(n) 扫描，本身不贵；设上限是为了不把「几百 KB 的垃圾串」也拖进
 * 渲染路径（那种体积下即便修好也没人会读，直接给原始输出更快）。
 */
const REPAIR_MAX_CHARS = 400_000;

interface JsonScan {
  /** 未闭合的容器（栈顶在最内层）。 */
  stack: Array<'}' | ']'>;
  /** 「一个完整值结束」的下标（不含）；-1 表示还没出现。 */
  lastValueEnd: number;
}

/**
 * 扫描 JSON 前缀，记录括号栈与最后一个完整值的结束位置。
 *
 * `lastValueEnd` 的更新点只有三处：逗号（截到逗号**之前**）、容器闭合（截到闭合
 * 之后）、以及顶层值结束。字符串内部一律不动——半截字符串不是安全切点。
 */
function scanJsonPrefix(text: string): JsonScan {
  const stack: Array<'}' | ']'> = [];
  let lastValueEnd = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      stack.push('}');
      continue;
    }
    if (char === '[') {
      stack.push(']');
      continue;
    }
    if (char === '}' || char === ']') {
      if (stack.length > 0) stack.pop();
      lastValueEnd = index + 1;
      continue;
    }
    // 逗号意味着「前一个元素已经完整」：截到逗号之前，丢掉这个逗号及其后内容。
    if (char === ',') lastValueEnd = index;
  }

  return { stack, lastValueEnd };
}

/**
 * 修复被截断的 JSON 对象。
 *
 * 只在顶层是 `{` 时尝试：`[` 开头的结论本来就少见，且数组截断后剩下的「前 N 项」
 * 往往也没有阅读价值。修不出来就返回 `undefined`，交给原始输出兜底。
 */
export function repairTruncatedJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (trimmed.length < 2 || trimmed.length > REPAIR_MAX_CHARS) return undefined;
  if (!trimmed.startsWith('{')) return undefined;

  const { stack, lastValueEnd } = scanJsonPrefix(trimmed);
  if (lastValueEnd <= 1 || stack.length === 0) return undefined;

  // 逆序补闭合：最内层先闭合。
  const closed = `${trimmed.slice(0, lastValueEnd)}${stack.slice().reverse().join('')}`;
  try {
    const parsed: unknown = JSON.parse(closed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 解析 `run_code` 的 output。
 *
 * 返回 `undefined` 仅表示「完全没有 output」（执行中 / 旧数据缺失）。解析失败会返回
 * 带 `rawText` 的对象——那是展示层唯一允许铺原始文本的依据。
 */
export function parseRunCodeOutput(output: unknown): ParsedRunCodeOutput | undefined {
  if (output === undefined || output === null) return undefined;

  if (typeof output === 'object') {
    if (Array.isArray(output)) {
      return { data: { result: output }, fromString: false, recovered: false, rawText: '' };
    }
    return {
      data: output as RunCodeOutputLike,
      fromString: false,
      recovered: false,
      rawText: '',
    };
  }

  if (typeof output !== 'string') return undefined;

  const text = output.trim();
  if (text.length === 0) return undefined;

  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        data: parsed as RunCodeOutputLike,
        fromString: true,
        recovered: false,
        rawText: '',
      };
    }
    // 合法 JSON 但不是对象（例如 `"done"`）：当作结论本身，避免整卡降级。
    return { data: { result: parsed }, fromString: true, recovered: false, rawText: '' };
  } catch {
    const repaired = repairTruncatedJsonObject(text);
    if (repaired) {
      return { data: repaired, fromString: true, recovered: true, rawText: '' };
    }
    return { data: {}, fromString: true, recovered: false, rawText: text };
  }
}

/**
 * 剥掉「被 JSON.stringify 了两次」的字符串外壳。
 *
 * 模型常写 `return JSON.stringify(obj)`，而落库路径又序列化一次，于是 `result` 变成
 * `"\"{\\\"a\\\":1}\""` 这种形态。展示时直接铺出来就是一串带转义引号的原始报文——
 * 用户读不出任何结构。这里只剥**一层**：再往里剥属于数据本身的问题，不该由展示层
 * 继续猜。
 */
export function unwrapJsonStringLiteral(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('"')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}
