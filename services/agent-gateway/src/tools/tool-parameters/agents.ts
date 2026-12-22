import type { ToolParameters } from './tool-parameter-schema.js';
import { FROZEN_CATEGORY_DESCRIPTIONS } from '../../reference-frozen/category-snapshot.js';
import { SESSION_CHECKPOINT_PHASES } from '../../session/session-checkpoint-types.js';

export function buildAgentParameters(name: string): ToolParameters | undefined {
  switch (name) {
    case 'task_create':
      return {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '任务标题。title 与 subject 任选其一（二者等价）。',
          },
          subject: {
            type: 'string',
            description: 'title 的旧别名。请任选其一。',
          },
          kind: {
            type: 'string',
            description: '任务类型标签，默认 "task"。',
          },
          description: { type: 'string' },
          blockedBy: { type: 'array', items: { type: 'string' } },
          blocks: { type: 'array', items: { type: 'string' } },
          parentTaskId: {
            type: 'string',
            description: '嵌套任务的父任务 id。',
          },
          parentID: { type: 'string', description: 'parentTaskId 的旧别名。' },
          assignedAgent: { type: 'string' },
          owner: { type: 'string', description: 'assignedAgent 的旧别名。' },
          priority: {
            type: 'string',
            enum: ['low', 'medium', 'high'],
          },
          tags: { type: 'array', items: { type: 'string' } },
          idempotencyKey: { type: 'string' },
          causationId: { type: 'string' },
          metadata: { type: 'object' },
        },
        required: [],
        additionalProperties: false,
      };
    case 'task_get':
      return {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
        required: ['id'],
        additionalProperties: false,
      };
    case 'task_list':
      return {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      };
    case 'task_update':
      return {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          subject: { type: 'string', description: 'title 的旧别名。' },
          kind: { type: 'string' },
          description: { type: 'string' },
          status: {
            type: 'string',
            enum: [
              'pending',
              'running',
              'blocked',
              'completed',
              'failed',
              'cancelled',
              'in_progress',
              'deleted',
            ],
            description:
              '任务图状态；改为 cancelled 只更新图记录，不会中止子会话。停止子代理请调用 background_cancel。',
          },
          parentTaskId: { type: 'string' },
          parentID: { type: 'string', description: 'parentTaskId 的旧别名。' },
          addBlocks: { type: 'array', items: { type: 'string' } },
          addBlockedBy: { type: 'array', items: { type: 'string' } },
          assignedAgent: { type: 'string' },
          owner: { type: 'string', description: 'assignedAgent 的旧别名。' },
          metadata: { type: 'object' },
          expectedRevision: {
            type: 'integer',
            minimum: 0,
            description: '乐观并发：更新前期望的 revision。',
          },
          conflictPolicy: {
            type: 'string',
            enum: ['reject', 'merge', 'overwrite'],
            description: '当 expectedRevision 与当前任务 revision 不匹配时的处理策略。',
          },
          idempotencyKey: { type: 'string' },
          causationId: { type: 'string' },
        },
        required: ['id'],
        additionalProperties: false,
      };
    // `subagent` 是子代理工具的**模型可见规范名**(派发名亦为 `subagent`,
    // `task` 为历史别名)。两者共用同一份 schema,否则模型拿到的是
    // `buildParameters` 的宽松空 schema,看不到 `subagent_type` / `category`
    // 的取值指引(历史现象:模型臆造 `general`)。
    case 'task':
    case 'subagent':
      return {
        type: 'object',
        properties: {
          description: {
            type: 'string',
            description: '任务简要描述（3-5 个词）',
          },
          prompt: {
            type: 'string',
            description:
              '传给 agent 的完整详细 prompt。Prompt **必须是英文**。续跑 / 注入时也是追加消息的正文。',
          },
          subagent_type: {
            type: 'string',
            description:
              '新建时必填（与 category 二选一，不能同时传）；传 session_id / task_id 续跑时可省略，自动沿用已有子代理类型。常用选型：explore（代码库内搜索定位）/ librarian（代码库与官方文档检索、实现示例）/ scout（外部依赖源码、上游仓库与第三方文档的只读研究）/ web-researcher（联网新闻、资讯与公开网页检索；多来源交叉比对，只读）/ oracle·metis·momus（只读顾问与计划审查）。**联网资讯/新闻检索派 web-researcher，不要派 scout**。其他内置或自定义 agent 也可直接传 id;若只想按任务性质选执行风格,请改用 category。',
          },
          category: {
            type: 'string',
            description: `新建时必填（与 subagent_type 二选一）；传 session_id / task_id 续跑时可省略，自动沿用已有子代理类型。**不要**同时传 category 和 subagent_type。可选：${Object.keys(FROZEN_CATEGORY_DESCRIPTIONS).join(' / ')}。`,
          },
          load_skills: {
            type: 'array',
            description:
              '要注入的 skill 名称列表。必填——不需要时传 [] 。续跑时可省略，默认沿用已有子会话的 requestedSkills。',
            items: { type: 'string' },
          },
          run_in_background: {
            type: 'boolean',
            description:
              '必填。true=异步（返回 task_id），false=同步（会等待）。任务委派用 false，仅并行探索时才用 true。',
          },
          session_id: {
            type: 'string',
            description:
              '要继续 / 复活 / 注入的已有子会话 ID（传此字段时可省略 subagent_type / category；若子代理正在运行，prompt 会作为追加消息注入其对话队列，可多次调用注入多条）。',
          },
          task_id: {
            type: 'string',
            description: '要续跑 / 注入的已有任务 ID（与 session_id 等效，传其一即可）。',
          },
          command: {
            type: 'string',
            description: '触发本任务的命令',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      };
    case 'session_list':
      return {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          from_date: { type: 'string' },
          to_date: { type: 'string' },
          project_path: { type: 'string' },
        },
        required: [],
        additionalProperties: false,
      };
    case 'session_read':
      return {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          message_id: {
            type: 'string',
            minLength: 1,
            description: '仅按 ID 读取指定会话内的一条消息，忽略会话分页、待办和审计选项。',
          },
          offset: {
            type: 'integer',
            minimum: 0,
            description:
              '仅用于 message_id + full: true。消息过长时，照抄续读提示给出的正文偏移量。',
          },
          include_todos: { type: 'boolean' },
          include_transcript: { type: 'boolean' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 500,
            description: '单页返回多少条消息，默认 20；上限 500。',
          },
          full: {
            type: 'boolean',
            description: 'true 时返回消息完整文本；默认折叠长消息（每条约 600 字符）。',
          },
          before: {
            type: 'integer',
            minimum: 0,
            description:
              '分页：只返回序号小于它的消息（往前翻）。值是输出里 [Message N/M] 的 N，通常传本页第一条的 N；输出头部 Pagination 行会直接给出该值。',
          },
          after: {
            type: 'integer',
            minimum: 0,
            description:
              '分页：只返回序号大于它的消息（往后翻）。值是输出里 [Message N/M] 的 N，通常传本页最后一条的 N；传 0 表示从最早一条开始读。',
          },
        },
        required: ['session_id'],
        additionalProperties: false,
      };
    case 'session_search':
      return {
        type: 'object',
        properties: {
          query: { type: 'string' },
          session_id: { type: 'string' },
          case_sensitive: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['query'],
        additionalProperties: false,
      };
    case 'session_info':
      return {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
        },
        required: ['session_id'],
        additionalProperties: false,
      };
    case 'Agent':
      return {
        type: 'object',
        properties: {
          description: {
            type: 'string',
            description: '任务简要描述（3-5 个词），用于列表与完成通知展示。',
          },
          prompt: {
            type: 'string',
            description:
              '传给子代理的完整任务指令：目标、边界与期望产出写清楚，子代理只拿到这一条指令。',
          },
          subagent_type: {
            type: 'string',
            description:
              '子代理类型。常用：explore（代码库内搜索定位）/ librarian（代码库与官方文档检索、实现示例）/ scout（外部依赖源码、上游仓库与第三方文档的只读研究）/ web-researcher（联网新闻、资讯与公开网页检索；多来源交叉比对，只读）/ oracle·metis·momus（只读顾问与计划审查）/ hephaestus（自主深度实施）/ multimodal-looker（多模态媒体解读）。**联网资讯/新闻检索派 web-researcher，不要派 scout**（也可由主会话直接用 websearch / webfetch）。',
          },
          run_in_background: {
            type: 'boolean',
            description:
              'true=异步执行（立即返回 task_id，完成时自动回流通知，需要并行多任务时才用）；false=同步等待结果。省略时为 false。',
          },
          session_id: {
            type: 'string',
            description: '要继续的已有子代理会话 id（可选）。',
          },
        },
        required: ['prompt', 'subagent_type'],
        additionalProperties: false,
      };
    case 'skill_mcp':
      return {
        type: 'object',
        properties: {
          mcp_name: { type: 'string' },
          tool_name: { type: 'string' },
          resource_name: { type: 'string' },
          prompt_name: { type: 'string' },
          arguments: {
            anyOf: [{ type: 'string' }, { type: 'object' }],
          },
          grep: { type: 'string' },
        },
        required: ['mcp_name'],
        additionalProperties: false,
      };
    case 'session_rename':
      return {
        type: 'object',
        properties: {
          sessionID: {
            type: 'string',
            description: '要重命名的会话 ID；省略时重命名当前会话。',
          },
          title: {
            type: 'string',
            description: '新的会话标题（1–200 字符，去除首尾空白后不能为空）。',
          },
        },
        required: ['title'],
        additionalProperties: false,
      };
    case 'session_move':
      return {
        type: 'object',
        properties: {
          directory: {
            type: ['string', 'null'],
            description: '会话新的工作目录；传 null 表示解绑当前工作区。',
          },
          force: {
            type: 'boolean',
            description: 'true 时强制切换已绑定工作区，并写入 workspaceWarpHistory 审计。',
          },
        },
        required: ['directory'],
        additionalProperties: false,
      };
    case 'session_checkpoint':
      return {
        type: 'object',
        properties: {
          phase: {
            type: 'string',
            enum: [...SESSION_CHECKPOINT_PHASES],
            description: '当前阶段：todo / in-progress / in-review / completed / blocked。',
          },
          note: {
            type: 'string',
            minLength: 1,
            maxLength: 2000,
            description: '当前进展（一句话：做了什么、在哪）。',
          },
          nextStep: {
            type: 'string',
            maxLength: 500,
            description: '下一步（可选）。',
          },
          blockedReason: {
            type: 'string',
            maxLength: 500,
            description: '阻塞原因（phase=blocked 时建议填写）。',
          },
        },
        required: ['phase', 'note'],
        additionalProperties: false,
      };
    case 'bot_ask':
      return {
        type: 'object',
        properties: {
          toBot: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            description: '目标 Bot 的 id 或名称（同账号内精确匹配）。',
          },
          kind: {
            type: 'string',
            enum: ['question', 'handoff', 'status'],
            description: '请求类型：question / handoff / status。',
          },
          subject: {
            type: 'string',
            maxLength: 500,
            description: '请求主题。',
          },
          body: {
            type: 'string',
            minLength: 1,
            maxLength: 20_000,
            description: '请求正文。',
          },
          parentRequestId: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            description: '父请求 id（可选，请求链最多 4 层）。',
          },
        },
        required: ['toBot', 'kind', 'subject', 'body'],
        additionalProperties: false,
      };
    case 'bot_reply':
      return {
        type: 'object',
        properties: {
          requestId: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            description: '要回复的请求 id。',
          },
          body: {
            type: 'string',
            minLength: 1,
            maxLength: 20_000,
            description: '回复正文。',
          },
        },
        required: ['requestId', 'body'],
        additionalProperties: false,
      };
    case 'bot_inbox':
      return {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['pending', 'answered', 'expired', 'denied'],
            description: '按状态过滤（可选）。',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            description: '最多返回条数（1–100）。',
          },
        },
        required: [],
        additionalProperties: false,
      };
    case 'bot_memory_replace':
      return {
        type: 'object',
        properties: {
          memory: {
            type: 'string',
            minLength: 1,
            maxLength: 100_000,
            description: '新的 MEMORY.md 全文。',
          },
          reason: {
            type: 'string',
            maxLength: 500,
            description: '变更原因（可选）。',
          },
        },
        required: ['memory'],
        additionalProperties: false,
      };
    default:
      return undefined;
  }
}
