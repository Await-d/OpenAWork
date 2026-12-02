/**
 * `run_code`（PTC）结论的**形状识别**。
 *
 * ## 为什么需要这一层
 *
 * 结论是模型 `return` 的**任意值**，没有固定 schema，因此无法像 `glob` / `grep` 那样
 * 按工具名挑预览组件。但它最常见的几种形态是稳定的：
 *
 * - `[{ file, status, additions }, …]` —— 同构对象数组，本质是**一张表**；
 * - `{ 'src/a.ts': { status, additions }, … }` —— 以路径为键的映射，本质是**行卡列表**；
 * - `{ files: ['src/a.ts', …] }` —— 路径数组，本质是**文件清单**；
 * - `{ total, passed, failed }` —— 标量指标，本质是**一组计数**；
 * - 一段 unified diff 文本。
 *
 * 直接铺成键值树不会丢信息，但「列对齐、计数放大、路径公共前缀折叠」这些
 * 「一眼看出结论」的能力全都没有了 —— 用户得自己在脑子里做表格。
 *
 * ## 判据必须保守
 *
 * 形状识别是启发式的，猜错会让用户看到一份**看起来像结论、其实结构被误解**的视图，
 * 比键值树更难发现问题。因此每条判据都取「严」的一侧：
 *
 * - 表格要求**键集合完全一致**：异构数组做表格会有一半单元格是空的；
 * - 行卡要求**所有值都是对象**：混进一个标量就整份降级；
 * - 路径要求**每一项都像路径**：混进一句说明文字就整份降级；
 * - 指标要求**全部是标量且至少有一个数**：纯字符串对象做成指标条没有视觉收益；
 * - 全都不满足就退回键值树 —— 那是无损的，而「猜」不是。
 *
 * 调用方必须同时提供「原始 JSON」切换（见 `json-view.tsx`）：识别错了要有退路。
 */

import type {
  ResultBadge,
  ResultCell,
  ResultRow,
  ResultTable,
  ResultView,
} from '../../shared/result-view.js';
import { resultAvatarText } from '../../shared/result-view.js';
import { buildResultFieldShape, type RunCodeResultField } from './result-fields.js';

/* ── 预算 ── */

/** 表格最多渲染多少行；超出部分截断并在 note 里说明。 */
export const MAX_TABLE_ROWS = 50;

/** 表格最多多少列：375px 下再宽就只能横向拖动，收益低于键值树。 */
export const MAX_TABLE_COLUMNS = 8;

/** 行卡列表最多渲染多少行。 */
export const MAX_ROW_CARDS = 50;

/** 指标条最多多少项。 */
export const MAX_METRIC_FIELDS = 12;

/** 单元格文本上限：一行里塞 2000 字符会把整张表撑成一条竖线。 */
export const MAX_CELL_CHARS = 200;

/** 键名 / 标题上限。 */
export const MAX_KEY_CHARS = 40;

/** 单个路径上限：超过这个长度多半是一段正文而不是路径。 */
export const MAX_PATH_CHARS = 500;

/* ── 类型 ── */

/** 指标条里的一项。 */
export interface RunCodeMetric {
  /** 键名（已截断）。 */
  key: string;
  /** 展示文本（布尔转「是/否」，null 转「—」）。 */
  value: string;
  kind: 'number' | 'boolean' | 'string' | 'null';
  /** 语义色档；只有能确定语义时才给（见 `resolveMetricTone`）。 */
  tone?: ResultBadge['tone'];
}

/**
 * 结论的形状。
 *
 * `json` 是**兜底**，表示「认不出更具体的形态」——调用方据此渲染原有的键值树。
 * 其余四种都携带已经构造好的视图数据，渲染层只负责画。
 */
export type RunCodeResultShape =
  | { kind: 'table'; table: ResultTable; rowCount: number; truncated: number }
  | { kind: 'rows'; view: ResultView; rowCount: number; truncated: number }
  | { kind: 'paths'; paths: readonly string[]; label: string }
  | { kind: 'metrics'; metrics: readonly RunCodeMetric[] }
  | { kind: 'fields'; fields: readonly RunCodeResultField[] }
  | { kind: 'json' };

/* ── 基础判定 ── */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

/** 截断并加省略号。导出给 `result-fields.ts`：两处必须用同一个截断口径。 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/**
 * 键集合的指纹。
 *
 * 用 `\u0000` 作分隔符而不是 `,`：键名里完全可能出现逗号（`{ 'a,b': 1 }`），
 * 而 NUL 在 JSON 键里不可见，不会制造「键集合不同却指纹相同」的假相等。
 */
function keySignature(keys: readonly string[]): string {
  return [...keys].sort().join('\u0000');
}

/* ── 路径 ── */

/**
 * 一段文本是否像文件路径。
 *
 * 刻意保守：**必须含路径分隔符**，且不能是 URL、不能是多行、不能以中文标点收尾
 * （后者是「一句话」的强信号）。含空格是允许的（`My Documents/a.ts`），但句号收尾
 * 的英文句子会同时缺分隔符，因此不会误判。
 */
export function looksLikePath(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PATH_CHARS) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (/[。；！？，、]$/.test(trimmed)) return false;
  return trimmed.includes('/') || trimmed.includes('\\');
}

/* ── 指标色档 ── */

/** 键名按驼峰 / 下划线 / 连字符切词（`okCount` → `['ok','count']`）。 */
function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.toLowerCase())
    .filter((word) => word.length > 0);
}

const ERROR_WORDS = new Set(['error', 'errors', 'fail', 'failed', 'failure', 'failures']);
const WARN_WORDS = new Set(['warn', 'warning', 'warnings', 'skipped']);
const OK_WORDS = new Set(['ok', 'success', 'succeeded', 'passed', 'passing']);

/**
 * 指标的语义色档。
 *
 * 三条边界不可放宽：
 *
 * 1. **按词判定而不是正则子串**：`/(ok|success)/` 会把 `token: 5` 涂成成功色；
 * 2. **只有「大于 0」的计数才着色**：`failed: 0` 涂成红色会让人以为这次跑挂了 ——
 *    而这恰恰是最需要一眼确认「没挂」的场景；
 * 3. **布尔只看真假**：`verified: true` 绿、`verified: false` 灰（不是红 —— 它是
 *    「未验证」而不是「验证失败」）。
 */
export function resolveMetricTone(key: string, value: unknown): ResultBadge['tone'] | undefined {
  if (typeof value === 'boolean') return value ? 'ok' : 'off';
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const words = splitKeyWords(key);
  if (words.some((word) => ERROR_WORDS.has(word))) return 'error';
  if (words.some((word) => WARN_WORDS.has(word))) return 'warn';
  if (words.some((word) => OK_WORDS.has(word))) return 'ok';
  return undefined;
}

/** 状态类字段名：它们的字符串值做成徽章比塞进 meta 更醒目。 */
const STATUS_FIELDS = new Set(['status', 'state', 'result', 'outcome']);

const STATUS_OK = new Set(['ok', 'success', 'succeeded', 'passed', 'completed', 'done', 'added']);
const STATUS_ERROR = new Set(['error', 'failed', 'failure', 'rejected']);
const STATUS_WARN = new Set(['warning', 'skipped', 'pending', 'partial']);
const STATUS_OFF = new Set(['deleted', 'removed', 'disabled', 'off', 'ignored']);

function resolveStatusTone(value: string): ResultBadge['tone'] {
  const normalized = value.trim().toLowerCase();
  if (STATUS_OK.has(normalized)) return 'ok';
  if (STATUS_ERROR.has(normalized)) return 'error';
  if (STATUS_WARN.has(normalized)) return 'warn';
  if (STATUS_OFF.has(normalized)) return 'off';
  // 认不出语义时用中性档：涂成成功色比不涂更有害。
  return 'soft';
}

/* ── 标量 → 展示文本 ── */

function formatScalar(value: unknown): string {
  if (value === null) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value;
  return '';
}

function toResultCell(value: unknown): ResultCell {
  if (typeof value === 'boolean') {
    return {
      text: value ? '是' : '否',
      badge: { label: value ? '是' : '否', tone: value ? 'ok' : 'off' },
    };
  }
  if (typeof value === 'number') {
    return { text: String(value), mono: true };
  }
  if (value === null) {
    return { text: '—' };
  }
  const text = clip(String(value), MAX_CELL_CHARS);
  // 路径用等宽：列里出现一串文件名时，等宽才能对齐到「哪个是目录」。
  return looksLikePath(text) ? { text, mono: true } : { text };
}

/* ── 形状 1：同构对象数组 → 表格 ── */

/**
 * 同构对象数组 → 表格。
 *
 * 判据（全部必须成立）：数组、至少 2 项、每项都是纯对象、**键集合完全一致**、
 * 列数 2..8、所有单元格是标量。
 *
 * 为什么要求「键集合完全一致」：PTC 结论里常见 `[{path}, {path, error}]` 这种
 * 「失败项多一个字段」的数组，做成表格会有一整列空着，读起来像数据丢了；
 * 降级成键值树反而每一项都完整。
 */
export function buildTableShape(value: unknown): RunCodeResultShape | null {
  if (!Array.isArray(value) || value.length < 2) return null;

  const records: Record<string, unknown>[] = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) return null;
    records.push(entry);
  }

  const first = records[0];
  if (first === undefined) return null;
  const columns = Object.keys(first);
  if (columns.length < 2 || columns.length > MAX_TABLE_COLUMNS) return null;

  const signature = keySignature(columns);
  for (const record of records) {
    if (keySignature(Object.keys(record)) !== signature) return null;
    for (const column of columns) {
      if (!isScalar(record[column])) return null;
    }
  }

  const visible = records.slice(0, MAX_TABLE_ROWS);
  return {
    kind: 'table',
    table: {
      columns: columns.map((column) => clip(column, MAX_KEY_CHARS)),
      rows: visible.map((record) => columns.map((column) => toResultCell(record[column]))),
    },
    rowCount: records.length,
    truncated: records.length - visible.length,
  };
}

/* ── 形状 2：以键为标识的映射对象 → 行卡列表 ── */

function buildRowCard(
  title: string,
  record: Record<string, unknown>,
  /** 已经被取作标题的键：再在 meta 里列一遍就是同一份信息出现两次。 */
  omitField?: string,
): ResultRow {
  const badges: ResultBadge[] = [];
  const meta: string[] = [];

  for (const [field, item] of Object.entries(record)) {
    if (field === omitField) continue;
    if (typeof item === 'boolean') {
      badges.push({ label: field, tone: item ? 'ok' : 'off' });
      continue;
    }
    if (typeof item === 'string' && STATUS_FIELDS.has(field.toLowerCase())) {
      badges.push({ label: `${field} ${clip(item, 16)}`, tone: resolveStatusTone(item) });
      continue;
    }
    if (isScalar(item)) {
      meta.push(`${field}: ${clip(formatScalar(item), MAX_CELL_CHARS)}`);
      continue;
    }
    if (Array.isArray(item)) {
      meta.push(`${field}: ${item.length} 项`);
      continue;
    }
    if (isPlainObject(item)) {
      meta.push(`${field}: ${Object.keys(item).length} 个字段`);
    }
  }

  return {
    avatar: resultAvatarText(title),
    title: clip(title, MAX_KEY_CHARS),
    ...(badges.length > 0 ? { badges } : {}),
    ...(meta.length > 0 ? { meta } : {}),
  };
}

/**
 * 行卡列表。两种输入形态，服务于同一件事：**一屏之内能横向比较的实体清单**。
 *
 * 1. **对象数组**（`[{ path, size, meta: {…} }, …]`）——PTC 里最常见的形态
 *    （`files.map(f => ({…}))`）。表格判据要求「所有值都是标量」，只要某项带嵌套
 *    字段就会落空；而把嵌套值序列化进单元格等于把结构糊成字符串。行卡把它折成
 *    「字段: N 个字段」，既保留结构感又不撑破列宽。
 * 2. **以键为标识的映射对象**（`{ 'src/a.ts': { status, additions }, … }`）——
 *    键是实体名，值是该实体的字段。
 *
 * 判据刻意要求「每项都是对象」：`{ total: 12, files: {…} }` 这种混合对象做行卡会让
 * 标量项没有落点，降级成键值树更完整。
 */
export function buildRowCardsShape(value: unknown): RunCodeResultShape | null {
  if (Array.isArray(value)) {
    if (value.length < 2) return null;
    if (!value.every((item) => isPlainObject(item))) return null;

    const visible = value.slice(0, MAX_ROW_CARDS);
    const rows = visible.map((item, index) => {
      const record = item as Record<string, unknown>;
      const titleField = pickRowTitleField(record);
      const title = titleField ? String(record[titleField]) : `#${index + 1}`;
      return buildRowCard(title, record, titleField ?? undefined);
    });

    return {
      kind: 'rows',
      rowCount: value.length,
      truncated: value.length - visible.length,
      view: { groups: [{ count: value.length, rows }] },
    };
  }

  if (!isPlainObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length < 2) return null;
  if (!entries.every(([, item]) => isPlainObject(item))) return null;

  const visible = entries.slice(0, MAX_ROW_CARDS);
  const rows = visible.map(([key, item]) => buildRowCard(key, item as Record<string, unknown>));

  return {
    kind: 'rows',
    rowCount: entries.length,
    truncated: entries.length - visible.length,
    view: { groups: [{ count: entries.length, rows }] },
  };
}

/**
 * 数组形态下「用哪个字段当标题」。
 *
 * 优先取语义上就是标识的字段（`name` / `path` / `file` …）；都没有时用序号兜底——
 * 让首列空着会把行卡读成「一堆没有名字的卡片」。取中的字段不再进 meta。
 */
const ROW_TITLE_FIELDS = ['name', 'title', 'path', 'file', 'id', 'label', 'key'] as const;

function pickRowTitleField(record: Record<string, unknown>): string | null {
  for (const field of ROW_TITLE_FIELDS) {
    const candidate = record[field];
    if (typeof candidate === 'string' && candidate.trim().length > 0) return field;
  }
  return null;
}

/* ── 形状 3：路径数组 → 文件清单 ── */

function toPathList(input: unknown, label: string): RunCodeResultShape | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const paths: string[] = [];
  for (const entry of input) {
    if (typeof entry !== 'string' || !looksLikePath(entry)) return null;
    paths.push(entry.trim());
  }
  return { kind: 'paths', paths, label };
}

/**
 * 路径数组 → 文件清单。
 *
 * 两种输入形态：顶层 `string[]`，以及**恰好一个键**且值为 `string[]` 的对象
 * （`{ files: […] }` / `{ matches: […] }` / `{ changed: […] }`）。
 *
 * 单键限制是刻意的：`{ files: […], total: 3 }` 走清单会丢掉 `total`，
 * 而键值树里两者都在。
 */
export function buildPathListShape(value: unknown): RunCodeResultShape | null {
  const direct = toPathList(value, '路径');
  if (direct) return direct;

  if (!isPlainObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length !== 1) return null;
  const only = entries[0];
  if (!only) return null;
  return toPathList(only[1], clip(only[0], MAX_KEY_CHARS));
}

/* ── 形状 4：标量对象 → 指标条 ── */

/**
 * 一个字符串是否「大段内容」（多行或超长）。
 *
 * 与 `result-fields.ts` 的折叠判据同口径（换行或超长即视为内容），但两个模块
 * 各有自己的阈值常量——这里只用来**拒绝**指标条，不需要共享折叠细节。判据
 * 不一致只会让某个边界值在两个形状间摇摆，而两者的判据是互补的（都命中时
 * metrics 先赢），不会让数据落空。
 */
function isContentLike(text: string): boolean {
  return text.includes('\n') || text.length > 80;
}

/**
 * 标量对象 → 指标条。
 *
 * 判据：纯对象、2..12 个键、**所有值都是标量**，且至少有一个 **number**。
 *
 * 「至少一个数」这条排除两类：
 *
 * - `{ note: '…', hint: '…' }` 这类纯说明对象 —— 没有数字可放大，还把两句话塞进
 *   等宽小字里，比键值树更难读；
 * - `{ ok1: true, ok2: true }` 这类纯布尔对象 —— 布尔没有量可放大，渲染成两个巨大
 *   的「是 是」占掉一整块版面，信息量与一行「ok1 是」相同。
 */
export function buildMetricsShape(value: unknown): RunCodeResultShape | null {
  if (!isPlainObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length < 2 || entries.length > MAX_METRIC_FIELDS) return null;
  if (!entries.every(([, item]) => isScalar(item))) return null;
  // **必须有一个真正的数字**，布尔不算。
  //
  // 指标条的视觉是「值放大、键缩小」，前提是值里有个值得放大的量（`12` / `0.83`）。
  // 布尔值没有量可放大：`{ ok1: true, ok2: true }` 会被渲染成两个巨大的「是 是」，
  // 占掉一整块版面却读不出比一行「ok1 是」更多的东西。这类交给 `fields`。
  if (!entries.some(([, item]) => typeof item === 'number')) return null;
  // 含大段文本（多行 / 超长）的对象不进指标条：指标条的视觉前提是「值短到能放大」，
  // 而 `{ before: '整份文件', applied: true }` 会把几百行内容塞进一个等宽小方块，
  // 换行还会被压平。这类交给 `fields`（一行一个字段 + 内容折叠）。
  if (entries.some(([, item]) => typeof item === 'string' && isContentLike(item))) return null;

  return {
    kind: 'metrics',
    metrics: entries.map(([key, item]) => {
      const tone = resolveMetricTone(key, item);
      const kind: RunCodeMetric['kind'] =
        item === null
          ? 'null'
          : typeof item === 'number'
            ? 'number'
            : typeof item === 'boolean'
              ? 'boolean'
              : 'string';
      return {
        key: clip(key, MAX_KEY_CHARS),
        value: clip(formatScalar(item), MAX_CELL_CHARS),
        kind,
        ...(tone === undefined ? {} : { tone }),
      };
    }),
  };
}

/* ── 形状 5：diff 文本 ── */

const DIFF_HUNK_PATTERN = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

/**
 * 一段文本是不是 unified diff。
 *
 * 判据只有两条（满足其一）：有 `--- ` + `+++ ` 文件头，或有 `@@ -a,b +c,d @@` 块头。
 *
 * **不接受「几个 `+`/`-` 开头的行」**：一段普通的加号列表（变更清单、待办）会被
 * 误判成 diff，而 diff 视图会给每一行加颜色 —— 那是在给不存在的语义上色。
 */
export function looksLikeDiff(text: string): boolean {
  const lines = text.split('\n');
  if (lines.length < 3) return false;
  const hasFileHeader =
    lines.some((line) => line.startsWith('--- ')) && lines.some((line) => line.startsWith('+++ '));
  if (hasFileHeader) return true;
  return lines.some((line) => DIFF_HUNK_PATTERN.test(line));
}

/* ── 入口 ── */

/**
 * 形状识别入口。
 *
 * **顺序不可调换**（每个判据都可能同时命中，先命中的赢）：
 *
 * 1. 表格 —— 最严（同构数组 + 键集合一致 + 全标量）；
 * 2. 行卡 —— 次严（全部值是对象）；
 * 3. 路径 —— 单键对象或顶层数组，且每项都像路径；
 * 4. 指标 —— 最宽（全标量对象），所以放最后；
 * 5. 键值树兜底。
 *
 * 反例说明顺序的必要性：`{ files: ['a.ts'] }` 同时满足「路径」（单键 + 路径数组）与
 * 「指标」的宽松版本（若允许容器值）；表格/行卡都不命中，路径先赢，正确。
 */
export function detectRunCodeResultShape(value: unknown): RunCodeResultShape {
  return (
    buildTableShape(value) ??
    buildRowCardsShape(value) ??
    buildPathListShape(value) ??
    buildMetricsShape(value) ??
    // 字段列表排在指标之后：两者判据部分重叠（全标量小对象都满足），而指标条的
    // 视觉更强（放大数字、色档），先让它赢。fields 接住的是「混了内容字段的对象」
    // —— 那类对象 metrics 拒收，此前只能落到 JSON 树。
    toFieldsShape(value) ?? { kind: 'json' }
  );
}

function toFieldsShape(value: unknown): RunCodeResultShape | null {
  const fields = buildResultFieldShape(value);
  return fields === null ? null : { kind: 'fields', fields };
}

/** 形状的中文标签（toolbar 左侧的形态说明）。 */
export function describeRunCodeResultShape(shape: RunCodeResultShape): string {
  switch (shape.kind) {
    case 'table':
      return shape.truncated > 0
        ? `表格 · ${shape.rowCount} 行（显示前 ${shape.rowCount - shape.truncated} 行）`
        : `表格 · ${shape.rowCount} 行 × ${shape.table.columns.length} 列`;
    case 'rows':
      return shape.truncated > 0
        ? `行卡 · ${shape.rowCount} 项（显示前 ${shape.rowCount - shape.truncated} 项）`
        : `行卡 · ${shape.rowCount} 项`;
    case 'paths':
      return `${shape.label} · ${shape.paths.length} 个路径`;
    case 'metrics':
      return `指标 · ${shape.metrics.length} 项`;
    case 'fields':
      return `字段 · ${shape.fields.length} 项`;
    case 'json':
      return '';
  }
}
