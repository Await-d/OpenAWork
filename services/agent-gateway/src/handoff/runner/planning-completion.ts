import {
  requestWorkflowLlmCompletion,
  WorkflowOutputError,
  type WorkflowLlmRequestConfig,
} from '../../routes/workflow-llm.js';
import { PlanningFailure } from '../capability/planning-failure.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';

/** One budget adjustment, shared by initial generation and document repair. */
export async function requestPlanningCompletion(input: WorkflowLlmRequestConfig): Promise<string> {
  const budgets = [8192, 16384, 32768] as const;
  for (let index = 0; index < budgets.length; index += 1) {
    const maxOutputTokens = budgets[index]!;
    input.signal?.throwIfAborted();
    try {
      return await requestWorkflowLlmCompletion({
        ...input,
        maxOutputTokens,
        requireCompleteOutput: true,
      });
    } catch (error) {
      if (!(error instanceof WorkflowOutputError)) throw error;
      if (index === budgets.length - 1) {
        throw new PlanningFailure(`${error.message}；模型未交付完整正文`, 'recoverable');
      }
      const nextBudget = budgets[index + 1]!;
      logGatewayWarn(`[planning] ${error.message}；将输出预算提高到 ${nextBudget} 后重试一次`);
    }
  }
  throw new PlanningFailure('规划输出预算耗尽');
}
