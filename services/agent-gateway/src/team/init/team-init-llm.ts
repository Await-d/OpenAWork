/**
 * team-init-llm · 初始化步骤的辅助 LLM 调用
 *
 * 统一解析用户的辅助 LLM 配置（fast / active / env 优先级链），调用 workflow 非流式
 * 补全；未配置 / 调用失败 / 解析失败一律返回 null，由调用方回落到确定性启发式兜底。
 */

import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { resolveAuxiliaryLlmConfig } from '../../provider/auxiliary-llm-config.js';
import type * as WorkflowLlmModule from '../../routes/workflow-llm.js';

/** 缓存 workflow-llm 的动态导入，避免并发步骤重复解析模块 / 触发重复加载。 */
let workflowLlmModulePromise: Promise<typeof WorkflowLlmModule> | null = null;

function loadWorkflowLlmModule(): Promise<typeof WorkflowLlmModule> {
  if (!workflowLlmModulePromise) {
    workflowLlmModulePromise = import('../../routes/workflow-llm.js').catch((err) => {
      workflowLlmModulePromise = null;
      throw err;
    });
  }
  return workflowLlmModulePromise;
}

/**
 * 初始化步骤的统一 LLM 调用入口。
 *
 * 解析用户的辅助 LLM（fast / active / env 优先级链，见 auxiliary-llm-config），
 * 命中则调 workflow 非流式补全；未配置或调用失败一律返回 null，由调用方回落到
 * 启发式兜底——保证「没配 AI 的用户 / 测试环境」初始化流程依旧能跑通、零异常。
 */
export async function runInitLlm(
  userId: string,
  prompt: string,
  opts?: { temperature?: number; maxOutputTokens?: number },
): Promise<string | null> {
  const llmConfig = await resolveAuxiliaryLlmConfig(userId, undefined);
  if (!llmConfig) return null;
  try {
    const { requestWorkflowLlmCompletion } = await loadWorkflowLlmModule();
    const text = await requestWorkflowLlmCompletion({
      apiBaseUrl: llmConfig.apiBaseUrl,
      apiKey: llmConfig.apiKey,
      model: llmConfig.model,
      ...(llmConfig.providerType ? { providerType: llmConfig.providerType } : {}),
      ...(llmConfig.upstreamProtocol ? { upstreamProtocol: llmConfig.upstreamProtocol } : {}),
      ...(llmConfig.openaiFastMode === true ? { openaiFastMode: true } : {}),
      prompt,
      temperature: opts?.temperature ?? 0.2,
      ...(opts?.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {}),
    });
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch (err) {
    logGatewayWarn(
      `[team-init-runner] init LLM 调用失败，回落启发式：${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** 解析一个 ```json ... ``` 代码块或裸 JSON 文本，失败返回 null（不抛错）。 */
function parseLlmJson<T>(text: string | null): T | null {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : text)?.trim();
  if (!candidate) return null;
  // 容错：从首个 { 到末个 } 截取，规避模型偶发的前后寒暄。
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

/**
 * 调 LLM 并解析为 JSON 对象，失败时自动重试一次（追加「只输出合法 JSON」的强约束）。
 * 两次都拿不到可解析对象时返回 null，由调用方走启发式兜底。
 */
export async function runInitLlmJson<T>(
  userId: string,
  prompt: string,
  opts?: { temperature?: number; maxOutputTokens?: number },
): Promise<T | null> {
  const first = await runInitLlm(userId, prompt, opts);
  const parsedFirst = parseLlmJson<T>(first);
  if (parsedFirst !== null) return parsedFirst;

  // 重试：把上一次（可能带寒暄/截断）的输出回灌，要求只输出严格 JSON。
  const retryPrompt = [
    prompt,
    '',
    '⚠️ 上一次输出无法被解析为 JSON。请只输出一个合法的 JSON 对象，',
    '不要任何解释、标题、代码块标记或多余文字。',
  ].join('\n');
  const second = await runInitLlm(userId, retryPrompt, opts);
  return parseLlmJson<T>(second);
}
