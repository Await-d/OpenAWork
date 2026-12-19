import type {
  CreateManagedAgentInput,
  ManagedAgentOrigin,
  ManagedAgentRecord,
  UpdateManagedAgentInput,
} from '@openAwork/shared';

export interface MobileAgentFormValues {
  description: string;
  enabled: boolean;
  label: string;
  model: string;
  systemPrompt: string;
}

export type AgentEditableRecord = Pick<
  ManagedAgentRecord,
  'description' | 'enabled' | 'label' | 'model' | 'promptMetadata' | 'systemPrompt'
>;

export function agentFormValuesFromRecord(record: AgentEditableRecord): MobileAgentFormValues {
  return {
    description: record.description ?? '',
    enabled: record.enabled,
    label: record.label ?? '',
    model: record.model ?? '',
    systemPrompt: record.systemPrompt ?? record.promptMetadata?.defaultText ?? '',
  };
}

export function validateAgentForm(values: MobileAgentFormValues): string | null {
  const label = values.label.trim();
  if (label.length === 0) return '请输入 Agent 名称';
  if (label.length > 80) return 'Agent 名称不能超过 80 个字符';
  if (values.description.trim().length > 400) return '描述不能超过 400 个字符';
  if (values.model.trim().length > 200) return '模型不能超过 200 个字符';
  if (values.systemPrompt.trim().length === 0) return '请输入系统提示词';
  return null;
}

export function buildCreateAgentInput(values: MobileAgentFormValues): CreateManagedAgentInput {
  const label = values.label.trim();
  const description = values.description.trim();
  const model = values.model.trim();
  const systemPrompt = values.systemPrompt.trim();
  return {
    aliases: [],
    description,
    enabled: values.enabled,
    label,
    systemPrompt,
    ...(model.length > 0 ? { model } : {}),
  };
}

export function validateAgentUpdateForm(
  values: MobileAgentFormValues,
  origin: ManagedAgentOrigin,
): string | null {
  if (origin === 'custom') return validateAgentForm(values);
  if (values.model.trim().length > 200) return '模型不能超过 200 个字符';
  return null;
}

export function buildUpdateAgentInput(
  values: MobileAgentFormValues,
  origin: ManagedAgentOrigin,
): UpdateManagedAgentInput {
  const model = values.model.trim();
  const systemPrompt = values.systemPrompt.trim();
  if (origin === 'builtin') {
    return {
      ...(model.length > 0 ? { model } : {}),
      systemPrompt: systemPrompt.length > 0 ? systemPrompt : null,
    };
  }
  return {
    description: values.description.trim(),
    enabled: values.enabled,
    label: values.label.trim(),
    systemPrompt,
    ...(model.length > 0 ? { model } : {}),
  };
}
