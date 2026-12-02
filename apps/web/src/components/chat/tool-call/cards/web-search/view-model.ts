/**
 * `websearch` 结果视图模型（纯函数，零 UI 依赖）。
 *
 * ## 为什么需要它
 *
 * `websearch` 的 `outputSchema` 是 `z.string()`——网关把结果拍平成
 *
 *   1. 标题
 *      摘要
 *      https://…
 *
 *   2. 标题
 *      …
 *
 * 而 `webfetch` 命中 JSON 接口时走的是 `WebResultCards`（每条是 `<a>`，能点开）。
 * 同一个「网页」能力族因此出现两套观感：抓取的结果可点，搜索的结果是一段不可点的
 * 文本。搜索是**发现链接**的场景，链接不可点等于把复制粘贴留给用户。
 *
 * 这里把两路输入（原生工具的纯文本、MCP 归一路径剥壳后的结果信封）统一收成一份
 * 可渲染的条目列表，让卡片只关心呈现。
 *
 * ## 不复用 `web-helpers.ts` 的 `extractSearchResults` 的理由
 *
 * 那条路径先过 `cleanWebContent`，而它会把 `   ` 缩进压成单空格、把 `{…}` 整段删掉、
 * 把空行抹平——对搜索结果恰好无害（解析只依赖 `^\d+\.` 与独立 URL 行），但对
 * 「保留原文」是致命的：卡片要同时把模型看到的那份正文原样提供出来。而且它要求
 * `results.length >= 2`，单条结果会掉回纯文本，这是「只搜到一条就等于没搜到卡片」的
 * 直接来源。这里改成直接按 `formatResults` 的格式扫描，单条也成立。
 *
 * ## 判定保守
 *
 * 认不出形态时返回 `empty`（而不是硬拆），由卡片把原始正文铺开兜底——宁可少一层
 * 装饰，也不要把日志片段误读成一串搜索结果。
 */

/** 单条搜索结果。字段全部来自上游，缺失即不渲染对应行。 */
export interface WebSearchItem {
  title: string;
  /** 只接受 http / https——上游完全由外部控制，`javascript:` 不能进 `<a href>`。 */
  url?: string;
  /** 由 `url` 解析出的域名（去掉 `www.`），结果卡的次要信息行。 */
  host?: string;
  snippet?: string;
}

export type WebSearchState =
  /** 还没跑完（等待 / 流式中）。 */
  | { kind: 'running' }
  /**
   * 跑完了但没有结果。`reason` 决定文案：
   * - `no-results`：上游明确说「没搜到」（`No results found for: …`）；
   * - `no-content`：既没有结果也没有可读正文——通常是输出被截断，或回来的不是预期形状。
   */
  | { kind: 'empty'; reason: 'no-results' | 'no-content' }
  /** 失败。`message` 是给人看的一句结论，完整错误在 `rawText` 里。 */
  | { kind: 'failed'; message: string }
  | { kind: 'results'; items: WebSearchItem[]; totalCount?: number };

export interface WebSearchView {
  state: WebSearchState;
  /** 搜索词。优先取入参（模型真正发出去的），信封里的只作兜底。 */
  query?: string;
  /** 模型实际看到的那份正文，原样保留（复制 / 原始输出折叠区）。 */
  rawText: string;
  /** 超出渲染上限而被省略的条数；0 表示没有省略。 */
  hiddenCount: number;
  /** 折叠行上的结果量文案；`undefined` 表示这一档不渲染。 */
  resultLabel: string | undefined;
}

/**
 * 单次最多渲染多少条。
 *
 * `websearch` 默认 `maxResults = 5`，正常到不了这个数；设上限只是为了兜住异常数据
 * （某些 provider 会把整页塞进返回），避免一条消息把视口铺满。被省略的部分由
 * 「另有 N 条」交代，不静默丢弃。
 */
const MAX_RENDERED_ITEMS = 12;

/** 条目起始行：`1. 标题`。 */
const ITEM_START = /^\s*\d+\.\s+(.*)$/;
/** 独立成行的链接。 */
const URL_ONLY_LINE = /^\s*(https?:\/\/\S+)\s*$/i;
/** `URL: …` / `Link: …` / `Source: …` 前缀形态。 */
const URL_PREFIXED_LINE = /^\s*(?:URL|Link|Source)\s*[:：]\s*(https?:\/\/\S+)\s*$/i;
/** 上游明确表示没有结果。 */
const NO_RESULTS = /^\s*No results found\b/i;

/**
 * 构造视图。
 *
 * `failed` / `running` 由调用方按 `resolveToolVisualStatus` 的结果传入——视图模型
 * 不依赖 UI 包的类型，纯字符串输入即可测。
 */
export function buildWebSearchView(params: {
  input: Record<string, unknown>;
  output: unknown;
  failed: boolean;
  running: boolean;
}): WebSearchView {
  const rawText = toRawText(params.output);
  const inputQuery = readString(params.input['query']) ?? readString(params.input['q']);

  if (params.running) {
    return {
      state: { kind: 'running' },
      query: inputQuery,
      rawText,
      hiddenCount: 0,
      resultLabel: undefined,
    };
  }

  if (params.failed) {
    return {
      state: { kind: 'failed', message: resolveFailureHeadline(rawText) },
      query: inputQuery,
      rawText,
      hiddenCount: 0,
      resultLabel: '搜索失败',
    };
  }

  const parsed = resolvePayload(params.output, rawText);
  const query = inputQuery ?? parsed.query;
  if (parsed.items.length === 0) {
    return {
      state: { kind: 'empty', reason: parsed.explicitEmpty ? 'no-results' : 'no-content' },
      query,
      rawText,
      hiddenCount: 0,
      resultLabel: parsed.explicitEmpty ? '没有结果' : undefined,
    };
  }

  const items = parsed.items.slice(0, MAX_RENDERED_ITEMS);
  const hiddenCount = parsed.items.length - items.length;
  return {
    state: {
      kind: 'results',
      items,
      ...(parsed.totalCount === undefined ? {} : { totalCount: parsed.totalCount }),
    },
    query,
    rawText,
    hiddenCount,
    resultLabel: formatResultLabel(items.length, parsed.totalCount),
  };
}

/**
 * 折叠行 / 收起态的结果量文案。
 *
 * 有总数时报总数（搜索接口的真实命中量比「本页 5 条」有信息量），否则报本页条数。
 * 两者相同时只报一次，避免「共 5 条结果 · 5 条结果」这种重复。
 */
export function formatResultLabel(shown: number, totalCount: number | undefined): string {
  if (totalCount === undefined) return `${shown} 条结果`;
  if (totalCount <= shown) return `${shown} 条结果`;
  return `共 ${totalCount} 条 · 显示 ${shown} 条`;
}

interface ParsedPayload {
  query?: string;
  items: WebSearchItem[];
  totalCount?: number;
  /** 上游明确说了「没搜到」。与「认不出形态」必须区分——两者的空态文案不同。 */
  explicitEmpty: boolean;
}

/**
 * 两路输入的分派。
 *
 * 字符串先尝试 JSON（MCP 外壳被 `JSON.stringify` 进来时是字符串形态），再回落
 * 文本扫描；对象直接读结果数组。任何一步解析失败都不抛错——`rawText` 已经保住了
 * 原文，卡片会把它铺开。
 */
function resolvePayload(output: unknown, rawText: string): ParsedPayload {
  const fromEnvelope = readEnvelope(output) ?? readEnvelopeFromText(rawText);
  if (fromEnvelope) return fromEnvelope;
  return readPlainText(rawText);
}

/**
 * 结果信封：`{ query, results | items: [...] }`、以及顶层数组。
 *
 * `totalResults` / `total_count` 都认——前者是内置 `open_websearch` 与 Exa 的字段，
 * 后者是 GitHub 风格接口的字段，两路都会走到这里。
 */
function readEnvelope(value: unknown): ParsedPayload | null {
  if (Array.isArray(value)) {
    const items = readItemArray(value);
    return items.length > 0 ? { items, explicitEmpty: false } : null;
  }
  if (typeof value !== 'object' || value === null) return null;

  const record = value as Record<string, unknown>;
  const rawItems = Array.isArray(record['results'])
    ? record['results']
    : Array.isArray(record['items'])
      ? record['items']
      : null;
  if (!rawItems) return null;

  const items = readItemArray(rawItems);
  if (items.length === 0) return null;

  const totalCount = readCount(record['totalResults']) ?? readCount(record['total_count']);
  const query = readString(record['query']);
  return {
    items,
    explicitEmpty: false,
    ...(totalCount === undefined ? {} : { totalCount }),
    ...(query === undefined ? {} : { query }),
  };
}

/** 字符串形态的信封：只有以 `{` / `[` 开头才值得付一次 `JSON.parse`。 */
function readEnvelopeFromText(rawText: string): ParsedPayload | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return readEnvelope(JSON.parse(trimmed) as unknown);
  } catch {
    // 被截断 / 非法 JSON：交给文本扫描，至少还能捞回编号条目。
    return null;
  }
}

/**
 * 按 `formatResults` 的格式扫描纯文本。
 *
 * 逐行扫描而不是按空行分块：`snippet` 里带空行时（上游偶尔会返回多段摘要），
 * 分块会把一条结果拆成两条。编号行是唯一可靠的条目边界。
 */
function readPlainText(rawText: string): ParsedPayload {
  if (NO_RESULTS.test(rawText)) return { items: [], explicitEmpty: true };

  const items: WebSearchItem[] = [];
  let current: WebSearchItem | null = null;

  const flush = (): void => {
    if (current && current.title.length > 0) items.push(current);
    current = null;
  };

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;

    const start = ITEM_START.exec(line);
    if (start) {
      flush();
      current = { title: (start[1] ?? '').trim() };
      continue;
    }

    // 编号行之前的内容（上游的前言 / 报错残留）不属于任何条目，跳过。
    if (!current) continue;

    const url = URL_ONLY_LINE.exec(line)?.[1] ?? URL_PREFIXED_LINE.exec(line)?.[1];
    if (url) {
      // 一条结果只认第一个链接：正文里再出现的 URL 属于摘要的一部分。
      if (!current.url) {
        current.url = assertHttpUrl(url);
        current.host = resolveHost(current.url);
      }
      continue;
    }

    current.snippet = current.snippet === undefined ? trimmed : `${current.snippet} ${trimmed}`;
  }
  flush();

  return { items, explicitEmpty: false };
}

/** 结果数组 → 条目。认不出的元素整条跳过（不因为一条脏数据丢掉整页结果）。 */
function readItemArray(values: unknown[]): WebSearchItem[] {
  const items: WebSearchItem[] = [];
  for (const value of values) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    const title = readString(record['title']) ?? readString(record['name']);
    if (!title) continue;
    const url = assertHttpUrl(
      readString(record['url']) ?? readString(record['link']) ?? readString(record['href']),
    );
    const snippet =
      readString(record['snippet']) ??
      readString(record['description']) ??
      readString(record['summary']) ??
      readString(record['content']);
    items.push({
      title,
      ...(url === undefined ? {} : { url }),
      ...(url === undefined ? {} : { host: resolveHost(url) }),
      ...(snippet === undefined ? {} : { snippet }),
    });
  }
  return items;
}

/** 域名：去掉 `www.` 前缀，让 `www.example.com` 与 `example.com` 看起来是同一站。 */
export function resolveHost(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const host = new URL(url).host.toLowerCase();
    return host.startsWith('www.') ? host.slice(4) : host;
  } catch {
    return undefined;
  }
}

/** 失败结论：首个非空行，压成一行并限长——完整错误在展开体的原始输出里。 */
function resolveFailureHeadline(rawText: string): string {
  const line = rawText
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value.length > 0);
  if (!line) return '搜索失败';
  const flat = line.replace(/\s+/g, ' ');
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
}

/** 原文：字符串原样返回；其余形态序列化后返回（不改写，供复制与兜底渲染）。 */
function toRawText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output === null || output === undefined) return '';
  try {
    return JSON.stringify(output, null, 2) ?? String(output);
  } catch (error) {
    console.warn('[web-search-view] 输出无法序列化，改用 String()', error);
    return String(output);
  }
}

/** 只放行 http / https：`javascript:` 之类的协议一旦进 `href` 就是可点击的注入点。 */
function assertHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const protocol = new URL(trimmed).protocol;
    return protocol === 'http:' || protocol === 'https:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function readString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
