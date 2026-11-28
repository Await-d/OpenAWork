import type { ToolParameters } from './tool-parameter-schema.js';

export function buildInteractionAndWebParameters(name: string): ToolParameters | undefined {
  switch (name) {
    case 'websearch':
      return {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          maxResults: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            description: '返回结果数量上限',
          },
          provider: {
            type: 'string',
            enum: [
              'duckduckgo',
              'tavily',
              'exa',
              'serper',
              'searxng',
              'bocha',
              'zhipu',
              'google',
              'bing',
            ],
          },
          apiKey: { type: 'string' },
          baseUrl: { type: 'string' },
        },
        required: ['query'],
        additionalProperties: false,
      };
    case 'webfetch':
      return {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要请求的完整 URL' },
          format: {
            type: 'string',
            enum: ['markdown', 'text', 'html', 'image-preview'],
            description: '返回的响应格式',
          },
          timeout: {
            type: 'integer',
            minimum: 1,
            maximum: 120,
            description: '请求超时（秒）',
          },
        },
        required: ['url'],
        additionalProperties: false,
      };
    case 'Skill':
      return {
        type: 'object',
        properties: {
          skill: { type: 'string', description: '要执行的已安装 skill 名称' },
        },
        required: ['skill'],
        additionalProperties: false,
      };
    case 'AskUserQuestion':
      // 与 `question-tools.ts` 的 `questionItemSchema` / `questionOptionSchema`
      // 逐字段对齐：`nodeId` / `round`（澄清轮次）与 `recommended`（选项推荐徽标）
      // 都是本地 question 工具的正式契约，适配层也已透传，暴露 schema 不能再漏。
      // 顶层的 `annotations` 已移除：它从未被任何代码消费，留着只会诱使模型把
      // 注解内容当成 `questions` 数组元素一起塞进来（2026-11-27 现场）。
      return {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                question: { type: 'string' },
                header: { type: 'string' },
                multiSelect: {
                  type: 'boolean',
                  description:
                    '是否允许多选。用户需要圈定多项（如「选择要清理的项目」「选择要包含的模块」）时必须设为 true；否则题目只会渲染成单选。仅单选题留空或设 false。',
                },
                nodeId: {
                  type: 'string',
                  description: '关联的澄清树节点 id（非澄清场景省略）。',
                },
                round: {
                  type: 'integer',
                  minimum: 0,
                  description: '关联的澄清轮次（非澄清场景省略）。',
                },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      description: { type: 'string' },
                      preview: { type: 'string' },
                      recommended: {
                        type: 'boolean',
                        description: '标记推荐答案；每题最多一个。',
                      },
                    },
                    required: ['label', 'description'],
                    additionalProperties: false,
                  },
                },
              },
              required: ['question', 'header', 'options'],
              additionalProperties: false,
            },
          },
        },
        required: ['questions'],
        additionalProperties: false,
      };
    case 'EnterPlanMode':
      return {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      };
    case 'ExitPlanMode':
      return {
        type: 'object',
        properties: {
          allowedPrompts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                tool: { type: 'string', enum: ['Bash'] },
                prompt: { type: 'string' },
              },
              required: ['tool', 'prompt'],
              additionalProperties: false,
            },
          },
          plan: { type: 'string' },
        },
        required: [],
        additionalProperties: false,
      };
    default:
      return undefined;
  }
}
