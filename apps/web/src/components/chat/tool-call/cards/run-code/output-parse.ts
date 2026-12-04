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

import { repairTruncatedJson } from '@openAwork/shared';

export { repairTruncatedJson };

/** 网关 `codeRunToolOutputSchema` 的前端镜像（逐字段 optional：可能来自旧数据）。 */
export interface RunCodeOutputLike {
  ok?: unknown;
  result?: unknown;
  /**
   * 结论被网关裁剪时的原始字符数（缺席 = 未裁剪）。
   *
   * 有它才给「查看完整结论」入口 —— 全文由网关落盘，
   * 见 `GET /sessions/:id/sub-call-results/:toolCallId`。
   */
  resultTruncated?: unknown;
  /**
   * 出口层已把被截断的 `result` 补闭合成了合法容器（`slimRunCodeResult` 写）。
   *
   * 为 true 时必须提示「尾部可能缺失」——结构与正常结论一模一样，不提示就等于
   * 让用户把残缺数据当完整结论。
   */
  resultRecovered?: unknown;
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
 * 修复被截断的 JSON —— 实现在 `@openAwork/shared`（**唯一一份**）。
 *
 * 这里 re-export 是为了让既有调用方与测试保持原导入路径。**不要**在本文件重新实现：
 * 这段逻辑同时被 `shared-ui` 的文件变更卡与网关的 `/recovery` 瘦身使用，三处各写
 * 一份必然漂移 —— 历史上前两份的能力就不同（一份在字符串中间截断时会补上收尾引号、
 * 保住已收到的正文；另一份直接丢弃那个字段）。
 *
 * 与旧实现的差异：现在**顶层支持数组**（`[1,2,3…` 也能救回前缀），返回类型从
 * `Record<string, unknown> | undefined` 放宽成 `unknown | null`。
 */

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
    // 出口层（`/recovery` 瘦身）已经会尝试修复并把合法对象放进 `result`，但**老数据**
    // 与任何绕过出口的读取路径（直接读 `part_v2`）拿到的仍是断串 —— 这里必须再修一次。
    // 修复只保证「结构」：切点之后的字段是物理丢失的，所以 `recovered` 必须为 true。
    const repaired = repairTruncatedJson(text);
    if (repaired !== null && typeof repaired === 'object' && !Array.isArray(repaired)) {
      return {
        data: repaired as RunCodeOutputLike,
        fromString: true,
        recovered: true,
        rawText: '',
      };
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
