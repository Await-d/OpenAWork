import { z } from 'zod';
import { db, sqliteAll, sqliteRun } from '../infra/db.js';

const todoStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'cancelled']);
const todoPrioritySchema = z.enum(['high', 'medium', 'low']);

const TODO_WRITE_DESCRIPTION = `使用该工具创建和维护当前编码会话的结构化任务清单（todo）：跟踪进度、组织多步骤任务，并向用户展现你的周全考虑。使用纪律（何时使用 / 何时不要用 / 语言要求 / 状态管理）见系统提示的「任务清单（todo）使用策略」。`;

const TODO_READ_DESCRIPTION = `使用该工具读取当前会话的主 todo 列表。在动手前需要了解当前计划时主动使用。

何时使用：
- 会话初始或恢复工作时，查看最新的主 todos
- 开新任务前，核实哪些还 pending 或已在 in_progress
- 用户询问当前进度、之前计划或剩余工作时
- 完成/更新某项工作后，确认仍有哪些主道 todo 仍适用
- 不确定接下来该做什么、需要重新锚定到当前已跟踪的工作上时

用法：
- 本工具不接受参数。输入留空即可。
- **不要**传入占位对象、占位字符串，或者诸如 "input" / "empty" 这样的键。
- 返回当前主道 todo 项及其 status、priority、content。
- 要查看临时道而不是主道，请用 subtodoread。
- 主道上还没有 todo 时，返回空列表。`;

const SUBTODO_WRITE_DESCRIPTION = `使用该工具创建和维护当前会话的临时 todo 道。用于记录边角思考、停车区项、后续事项、不应取代主道的临时想法。

何时使用：
- 实现过程中发现有价值但不阻塞主路的后续工作
- 想把某个点子、问题、调查线索先存下来，不打断当前主计划
- 需要跟踪临时笔记，后续可能提升进主 todo 列表

准则：
- 临时道是主 todo 的补充，不应取代。
- 临时 todo 也要简洁、可行动、与当前会话相关。
- 使用与用户最近请求或会话语言一致的语言。
- 每项 todo 必须包含 content、status、priority。
- 临时项一旦转成正式执行工作，请用 todowrite 添加到主 todo 中。`;

const SUBTODO_READ_DESCRIPTION = `使用该工具读取当前会话的临时 todo 道。

何时使用：
- 希望复看暂存的点子、边角调查、后续事项，又不动主 todo
- 需要决定某个临时项是继续存放、更新，还是提升进主道
- 继续推进前想看一眼临时笔记

用法：
- 本工具不接受参数。输入留空即可。
- **不要**传入占位对象、占位字符串，或者诸如 "input" / "empty" 这样的键。
- 仅返回当前临时道上的 todo 项。
- 要查看主道请用 todoread。
- 临时道上还没有 todo 时，返回空列表。`;

const sessionTodoSchema = z
  .object({
    content: z.string().describe('用用户当前语言写的任务简要祈使描述'),
    status: todoStatusSchema.describe('任务当前状态：pending、in_progress、completed、cancelled'),
    priority: todoPrioritySchema.describe('任务优先级：high、medium、low'),
  })
  .strict();

export const todoWriteInputSchema = z
  .object({
    todos: z.array(sessionTodoSchema).describe('当前会话更新后的 todo 列表'),
  })
  .strict();

export const todoReadInputSchema = z.object({}).strict();

export const todoWriteOutputSchema = z.object({
  title: z.string(),
  output: z.string(),
  metadata: z
    .object({
      todos: z.array(sessionTodoSchema),
    })
    .strict(),
});

export const todoWriteTool = {
  name: 'todowrite',
  description: TODO_WRITE_DESCRIPTION,
} as const;

export const todoReadTool = {
  name: 'todoread',
  description: TODO_READ_DESCRIPTION,
} as const;

export const subTodoWriteInputSchema = todoWriteInputSchema;
export const subTodoReadInputSchema = todoReadInputSchema;

export const subTodoWriteTool = {
  name: 'subtodowrite',
  description: SUBTODO_WRITE_DESCRIPTION,
} as const;

export const subTodoReadTool = {
  name: 'subtodoread',
  description: SUBTODO_READ_DESCRIPTION,
} as const;

export type SessionTodo = z.infer<typeof sessionTodoSchema>;
export type TodoLane = 'main' | 'temp';
export type TodoReadInput = z.infer<typeof todoReadInputSchema>;
export type TodoWriteInput = z.infer<typeof todoWriteInputSchema>;
export type TodoWriteOutput = z.infer<typeof todoWriteOutputSchema>;

export interface SessionTodoLanes {
  main: SessionTodo[];
  temp: SessionTodo[];
}

/**
 * `session_todos` 的原始行。
 *
 * `status` / `priority` 必须声明为 `string` 而非枚举：建表时它们只是裸 TEXT
 * （无 CHECK 约束），枚举只存在于应用层 schema。声明成枚举会让类型系统误以为
 * DB 里一定是合法值，脏数据就能一路穿过 TS 检查直到 `.parse()` 才炸 ——
 * 而那正是 `/sessions/:id/recovery` 500 的根因。取值合法性由
 * `listSessionTodos` 内的 `safeParse` 负责收口。
 */
interface SessionTodoRow {
  lane: TodoLane;
  content: string;
  position: number;
  status: string;
  priority: string;
}

const CJK_CONTENT_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

export function replaceSessionTodos(
  sessionId: string,
  todos: SessionTodo[],
  lane: TodoLane = 'main',
): void {
  db.exec('BEGIN');
  try {
    sqliteRun('DELETE FROM session_todos WHERE session_id = ? AND lane = ?', [sessionId, lane]);
    todos.forEach((todo, position) => {
      sqliteRun(
        `INSERT INTO session_todos (session_id, lane, content, status, priority, position)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [sessionId, lane, todo.content, todo.status, todo.priority, position],
      );
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function formatTodoWriteValidationError(rawInput: unknown): string {
  return formatValidationError(todoWriteInputSchema, todoWriteTool.name, rawInput);
}

export function formatTodoReadValidationError(rawInput: unknown): string {
  return formatValidationError(todoReadInputSchema, todoReadTool.name, rawInput);
}

export function formatSubTodoWriteValidationError(rawInput: unknown): string {
  return formatValidationError(subTodoWriteInputSchema, subTodoWriteTool.name, rawInput);
}

export function formatSubTodoReadValidationError(rawInput: unknown): string {
  return formatValidationError(subTodoReadInputSchema, subTodoReadTool.name, rawInput);
}

export function listSessionTodos(sessionId: string, lane: TodoLane = 'main'): SessionTodo[] {
  const rows = sqliteAll<SessionTodoRow>(
    `SELECT lane, content, status, priority
      FROM session_todos
      WHERE session_id = ? AND lane = ?
      ORDER BY position ASC`,
    [sessionId, lane],
  );

  // 脏行容错（§0.89-§0.93 class）：`session_todos` 建表时 status / priority 只是
  // 裸 TEXT，没有 CHECK 约束，schema 枚举只存在于应用层。历史版本、手改库、迁移
  // 或磁盘损坏都可能留下枚举外的取值。此处此前用 `.parse()`，一行脏数据就会抛
  // ZodError；而本函数被 `/sessions/:id/recovery` 单次请求调用 3 次（main +
  // todoLanes 的 main/temp），且 `/sessions`、`/sessions/:id` 也各自依赖它，
  // 于是**一条坏 todo 会让整个会话列表与预览一起 500**。
  // 与 `mapRecoveryQuestionRequestRow` 同策略：跳过坏行 + warn，不牵连整表。
  const todos: SessionTodo[] = [];
  rows.forEach((row) => {
    const parsed = sessionTodoSchema.safeParse({
      content: row.content,
      status: row.status,
      priority: row.priority,
    });
    if (!parsed.success) {
      console.warn(
        `[todo-tools] 会话 ${sessionId} 的 ${lane} 道 todo ${row.position} 记录不合法，已跳过：${parsed.error.message}`,
      );
      return;
    }
    todos.push(parsed.data);
  });
  return todos;
}

export function listSessionTodoLanes(sessionId: string): SessionTodoLanes {
  return {
    main: listSessionTodos(sessionId, 'main'),
    temp: listSessionTodos(sessionId, 'temp'),
  };
}

export function runTodoWriteTool(sessionId: string, input: TodoWriteInput): TodoWriteOutput {
  replaceSessionTodos(sessionId, input.todos);
  return buildTodoOutput(input.todos, 'main');
}

export function runTodoReadTool(sessionId: string): TodoWriteOutput {
  const todos = listSessionTodos(sessionId);
  return buildTodoOutput(todos, 'main');
}

export function runSubTodoWriteTool(sessionId: string, input: TodoWriteInput): TodoWriteOutput {
  replaceSessionTodos(sessionId, input.todos, 'temp');
  return buildTodoOutput(input.todos, 'temp');
}

export function runSubTodoReadTool(sessionId: string): TodoWriteOutput {
  const todos = listSessionTodos(sessionId, 'temp');
  return buildTodoOutput(todos, 'temp');
}

function formatValidationError(
  schema: typeof todoWriteInputSchema | typeof todoReadInputSchema,
  toolName: string,
  rawInput: unknown,
): string {
  const parsed = schema.safeParse(rawInput);
  if (parsed.success) {
    return '';
  }

  return `Validation failed for tool "${toolName}": ${parsed.error.issues
    .map((issue) => issue.message)
    .join(', ')}`;
}

function buildTodoOutput(todos: SessionTodo[], lane: TodoLane): TodoWriteOutput {
  const activeCount = todos.filter(
    (todo) => todo.status !== 'completed' && todo.status !== 'cancelled',
  ).length;
  const language = inferTodoTitleLanguage(todos);
  const noun =
    language === 'cjk'
      ? lane === 'main'
        ? '主待办'
        : '临时待办'
      : lane === 'main'
        ? activeCount === 1
          ? 'main todo'
          : 'main todos'
        : activeCount === 1
          ? 'temporary todo'
          : 'temporary todos';

  return todoWriteOutputSchema.parse({
    title: language === 'cjk' ? `${activeCount} 项${noun}` : `${activeCount} ${noun}`,
    output: JSON.stringify(todos, null, 2),
    metadata: {
      todos,
    },
  });
}

function inferTodoTitleLanguage(todos: SessionTodo[]): 'cjk' | 'latin' {
  const sample = todos.find((todo) => todo.content.trim().length > 0)?.content ?? '';
  return CJK_CONTENT_PATTERN.test(sample) ? 'cjk' : 'latin';
}
