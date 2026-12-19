export interface ChannelDescriptorFieldView {
  description?: string;
  key: string;
  label: string;
  placeholder?: string;
  required: boolean;
  secret: boolean;
}

export interface ChannelDescriptorToolView {
  defaultEnabled: boolean;
  key: string;
}

export interface ChannelDescriptorView {
  category: string;
  configSchema: ChannelDescriptorFieldView[];
  description: string;
  displayName: string;
  tools: ChannelDescriptorToolView[];
  type: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

export function parseChannelDescriptors(raw: unknown): ChannelDescriptorView[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: ChannelDescriptorView[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const type = asString(rec['type']);
    if (!type) continue;
    const fieldsRaw = Array.isArray(rec['configSchema']) ? rec['configSchema'] : [];
    const configSchema: ChannelDescriptorFieldView[] = [];
    for (const fieldItem of fieldsRaw) {
      const field = asRecord(fieldItem);
      if (!field) continue;
      const key = asString(field['key']);
      if (!key) continue;
      const description = asString(field['description']);
      const placeholder = asString(field['placeholder']);
      configSchema.push({
        key,
        label: asString(field['label']) ?? key,
        required: field['required'] === true,
        secret: field['type'] === 'secret',
        ...(placeholder ? { placeholder } : {}),
        ...(description ? { description } : {}),
      });
    }
    const toolsRaw = Array.isArray(rec['tools']) ? rec['tools'] : [];
    const tools: ChannelDescriptorToolView[] = [];
    for (const toolItem of toolsRaw) {
      const tool = asRecord(toolItem);
      if (!tool) continue;
      const key = asString(tool['key']);
      if (!key) continue;
      tools.push({ key, defaultEnabled: tool['defaultEnabled'] !== false });
    }
    result.push({
      type,
      displayName: asString(rec['displayName']) ?? type,
      description: asString(rec['description']) ?? '',
      category: asString(rec['category']) ?? 'custom',
      configSchema,
      tools,
    });
  }
  return result;
}

export function buildChannelCreatePayload(input: {
  config: Record<string, string>;
  descriptor: ChannelDescriptorView;
  name: string;
}): Record<string, unknown> {
  const tools: Record<string, boolean> = {};
  for (const tool of input.descriptor.tools) {
    if (tool.defaultEnabled) {
      tools[tool.key] = true;
    }
  }
  const config: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.config)) {
    if (typeof value === 'string') {
      config[key] = value;
    }
  }
  return {
    type: input.descriptor.type,
    name: input.name.trim(),
    enabled: true,
    config,
    replyLanguage: 'zh-CN',
    subscriptions: [],
    features: {
      autoReply: true,
      streamingReply: true,
      autoStart: true,
    },
    channelLlmToolsEnabled: false,
    channelExtensionManagementEnabled: false,
    providerId: null,
    model: null,
    tools,
    permissions: {
      allowReadHome: false,
      readablePathPrefixes: [],
      allowWriteOutside: false,
      allowShell: false,
      allowSubAgents: true,
    },
  };
}
