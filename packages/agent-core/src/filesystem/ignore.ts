import { promises as fs } from 'fs';
import { join, relative } from 'path';
import { createPlatformAdapter } from '@openAwork/platform-adapter';

const BUILTIN_IGNORE_PATTERNS = [
  '.env',
  '.env.*',
  '**/*.pem',
  '**/*.key',
  '**/id_rsa',
  '**/id_ed25519',
  '**/id_ecdsa',
  '**/id_dsa',
  '**/.aws/credentials',
  '**/.aws/config',
  '**/*.p12',
  '**/*.pfx',
  '**/*.crt',
  '**/*.cer',
  'node_modules/**',
  '**/__pycache__/**',
  '**/*.pyc',
  '**/*.pyo',
  '**/*.lock',
  '**/.git/**',
  '**/*.sqlite',
  '**/*.sqlite3',
  '**/*.db',
];

/**
 * Exact, case-sensitive basenames of committed env templates that the builtin
 * `.env.*` pattern must NOT hard-deny — the repo itself ships `.env.example`
 * (README: `cp .env.example .env`). Exact match only: no globs, no prefix
 * matching, so `.env.example.bak` stays denied.
 */
const SAFE_ENV_TEMPLATE_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.defaults',
]);

const BUILTIN_ENV_TEMPLATE_PATTERN = '.env.*';

/**
 * 工具自身落盘产物的精确豁免前缀（斜杠分隔的相对路径）。
 *
 * bash 超限输出会写到 `<workspace>/.openAwork/tool-output/bash_*.txt`，落盘提示
 * 明确教模型用 Read/Grep 读回全文；但仓库 `.gitignore` 里的 `.openAwork/` 会把
 * 同一路径判成 ignore —— 结果读与 grep 全被 agentignore 拦截，模型唯一能取回
 * 超限输出的通道被自家守卫焊死（2026-10-18 排障）。这些文件是工具刚生成的产物
 * 而非用户敏感数据，在**其它判定之前**整类放行；用户仍可用 `.agentignore` /
 * runtime 规则在路径上做更细的排除（negate 命中即还原为 ignore）。
 */
const TOOL_OUTPUT_DIR_RELATIVE = '.openAwork/tool-output';
const TOOL_OUTPUT_FILE_PATTERN = /^bash_[A-Za-z0-9_-]+\.txt$/;

/**
 * 用户长输入自动落盘目录（各 workspace 根下的 `.openAwork/user-input`）。
 *
 * 网关把超长用户输入写成 `user-input-<hash16>.md` 并在消息 part 上挂文件索引
 * （见 `services/agent-gateway/src/session/user-input-file-offload.ts`）。模型要按
 * 索引里的路径用 read / grep 读回原文，因此与 tool-output 一样必须在
 * **builtin + `.gitignore` 之前**整类放行 —— 否则仓库 `.gitignore` 里的
 * `.openAwork/` 会让索引指向一个 grep/glob 永远搜不到的文件。
 * 文件名按内容哈希严格匹配：同目录下其它文件照常走完整判定。
 */
const USER_INPUT_DIR_RELATIVE = '.openAwork/user-input';
const USER_INPUT_FILE_PATTERN = /^user-input-[0-9a-f]{16}\.md$/;

export interface IgnoreRuleSet {
  gitignorePatterns: string[];
  localExcludePatterns: string[];
  agentignorePatterns: string[];
  userGlobalPatterns: string[];
  builtinPatterns: string[];
}

export interface AgentIgnoreManager {
  loadRules(projectRoot: string): Promise<IgnoreRuleSet>;
  /** 搜索 / 上下文可见性：`.gitignore` 参与判定；显式目录作用域仅跳过 Git 忽略。 */
  shouldIgnore(filePath: string, options?: { scope: 'explicit-directory' }): boolean;
  /**
   * 读取 / 检索 / 展示可见性：`.gitignore` 照常参与（`explicit-directory` 同样跳过
   * Git 忽略），但**不应用** `.agentignore` / 全局 / runtime 等 agent 排除策略。
   *
   * 用于 list / glob / grep / `@` 索引 / 工作台搜索 / 文件树等读取展示路径：
   * 排除策略只约束写入（`shouldProtect`）与内置敏感模式，不应让文件从读取、搜索或
   * 展示中消失（例如被 `.agentignore` 排除出上下文的 `.agentdocs/workflow/` 归档）。
   * 内置敏感模式（`.env` / 私钥 / `.db` / `.git` / `node_modules`）仍拒绝。
   */
  shouldIgnoreForRead(filePath: string, options?: { scope: 'explicit-directory' }): boolean;
  /**
   * 写入 / 编辑等精确访问的安全边界：
   * **跳过 `.gitignore`**，只由内置敏感模式 + `.agentignore` + 全局 + runtime 规则拒绝。
   *
   * 理由：`.gitignore` 表达的是「不进版本库」，不是「禁止 Agent 写」。把它当成写保护
   * 会让「用 write 写临时脚本再单行执行」这条官方补救路径被 `temp/` 规则反向焊死。
   */
  shouldProtect(filePath: string): boolean;
  /**
   * Agent 显式读取（`read` 工具）的安全边界：只保留内置敏感模式
   * （`.env` / 私钥 / `.db` / `.git` / `node_modules` 等），**不应用** `.agentignore`
   * / 全局 / runtime 等排除策略。
   *
   * `.agentignore` 只约束写入（以及可作为用户的排除意图记录），不应连带阻止模型
   * 按已知路径显式读取文件（例如历史 `.agentdocs/workflow/` 归档）。写入仍按
   * `shouldProtect` 判定；内置敏感模式仍硬拒绝，避免读取通道泄露凭据。
   */
  shouldProtectForRead(filePath: string): boolean;
  /**
   * 用户只读预览（工作台文件树 / 聊天路径悬浮预览等 HTTP GET）的安全边界：
   * 只保留内置敏感模式（`.env` / 私钥 / `.db` / `.git` 等），**不应用** `.agentignore`
   * / 全局 / runtime 等 agent 策略。
   *
   * `.agentignore` 只约束写入，不应连带挡住用户本人在工作台里预览自己的文件——
   * 文件树本来就按设计展示这些路径。内置敏感模式仍硬拒绝，避免预览通道泄露凭据。
   */
  shouldProtectForPreview(filePath: string): boolean;
  listIgnored(dir: string): Promise<string[]>;
  addRuntimeRule(pattern: string): void;
}

interface ParsedIgnorePattern {
  regex: RegExp | null;
  negate: boolean;
}

const GLOBSTAR_DIR_PLACEHOLDER = '\u0001';
const GLOBSTAR_ANY_PLACEHOLDER = '\u0002';
const CLASS_START_PLACEHOLDER = '\u0003';
const CLASS_END_PLACEHOLDER = '\u0004';

interface ExtractedCharacterClasses {
  template: string;
  classes: string[];
}

/**
 * POSIX fnmatch allows `]` as the first character of a class, but in
 * JavaScript `[]]` is an empty class plus a literal `]` and `[^]]` is "any
 * character" plus a literal `]`. A leading literal `]` is therefore emitted as
 * `\]` so the class keeps the POSIX meaning.
 */
function compileCharacterClass(raw: string): string {
  let prefix = '';
  let rest = raw;
  if (rest.startsWith('!')) {
    prefix = '^';
    rest = rest.slice(1);
  } else if (rest.startsWith('^')) {
    prefix = '^';
    rest = rest.slice(1);
  }
  if (rest.startsWith(']')) rest = `\\]${rest.slice(1)}`;
  return `[${prefix}${rest}]`;
}

/**
 * Pulls gitignore character classes (`[...]`) out of the pattern so the glob
 * expansion below cannot rewrite their contents: `[!a]` becomes `[^a]` and a
 * `[` without a matching `]` is escaped as a literal.
 */
function extractCharacterClasses(pattern: string): ExtractedCharacterClasses {
  const classes: string[] = [];
  let template = '';
  let i = 0;

  while (i < pattern.length) {
    const current = pattern.charAt(i);
    if (current !== '[') {
      template += current;
      i += 1;
      continue;
    }

    let cursor = i + 1;
    if (pattern.charAt(cursor) === '!' || pattern.charAt(cursor) === '^') cursor += 1;
    // A `]` in first position is part of the class (git/fnmatch behavior).
    if (pattern.charAt(cursor) === ']') cursor += 1;

    const close = pattern.indexOf(']', cursor);
    if (close === -1) {
      classes.push('\\[');
      template += `${CLASS_START_PLACEHOLDER}${classes.length - 1}${CLASS_END_PLACEHOLDER}`;
      i += 1;
      continue;
    }

    const raw = pattern.slice(i + 1, close);
    classes.push(compileCharacterClass(raw));
    template += `${CLASS_START_PLACEHOLDER}${classes.length - 1}${CLASS_END_PLACEHOLDER}`;
    i = close + 1;
  }

  return { template, classes };
}

function parseIgnorePatternUncached(pattern: string): ParsedIgnorePattern {
  let p = pattern.trim();
  if (!p || p.startsWith('#')) return { regex: null, negate: false };

  let negate = false;
  if (p.startsWith('!')) {
    negate = true;
    p = p.slice(1);
  } else if (p.startsWith('\\!')) {
    p = p.slice(1);
  }

  // A `dir/` pattern applies to the directory and every path beneath it; the
  // `($|/)` suffix below already expresses both, so trailing slashes are dropped.
  p = p.replace(/\/+$/, '');
  if (!p) return { regex: null, negate: false };

  const anchored = p.startsWith('/');
  if (anchored) p = p.slice(1);

  const { template, classes } = extractCharacterClasses(p);

  let body = template
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*\*\//g, GLOBSTAR_DIR_PLACEHOLDER)
    .replace(/\*\*/g, GLOBSTAR_ANY_PLACEHOLDER)
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replaceAll(GLOBSTAR_DIR_PLACEHOLDER, '(?:.*/)?')
    .replaceAll(GLOBSTAR_ANY_PLACEHOLDER, '.*');

  for (const [index, charClass] of classes.entries()) {
    body = body.replace(`${CLASS_START_PLACEHOLDER}${index}${CLASS_END_PLACEHOLDER}`, charClass);
  }

  const src = anchored ? `^${body}` : `(^|/)${body}`;
  try {
    return { regex: new RegExp(`${src}($|/)`), negate };
  } catch {
    // Malformed user-controlled patterns (e.g. `[z-a]`) never match instead of
    // throwing; `negate` is preserved so last-match-wins ordering is unchanged.
    return { regex: null, negate };
  }
}

/**
 * 规则原文 → 编译结果的进程内缓存。
 *
 * `shouldIgnore` 的真实调用形态是「每条路径 × 每条规则」：一次 2 万条目的索引
 * 遍历会走到上百万次判定，而规则集合在整个工作区生命周期里几乎不变（只由
 * `.gitignore` / `.agentignore` / 全局 / runtime 规则决定）。旧实现在每次判定时
 * 都从零 `new RegExp`——每个路径都要把上百条规则重新编译一遍。实测这条缓存把
 * 本仓库整树索引的冷构建从 1.34s 降到 0.41s（约 3.3×）。
 *
 * 缓存键就是规则原文——编译结果只由它决定（含 negation 与锚定语义）。值里的
 * `RegExp` 不带 `g` / `y` 标志，因此可以被任意次 `test()` 共享而不留
 * `lastIndex` 状态；共用一个实例不会改变任何判定结果。
 *
 * 达到上限整体清空而不是 LRU：规则条数由 ignore 文件决定，规模小且稳定，
 * 清空后下一次调用会重新编译，代价有界，逻辑也比 LRU 简单得多。
 */
const PARSED_IGNORE_PATTERN_CACHE_MAX_ENTRIES = 2048;
const parsedIgnorePatternCache = new Map<string, ParsedIgnorePattern>();

function parseIgnorePattern(pattern: string): ParsedIgnorePattern {
  const cached = parsedIgnorePatternCache.get(pattern);
  if (cached !== undefined) return cached;

  const parsed = parseIgnorePatternUncached(pattern);
  if (parsedIgnorePatternCache.size >= PARSED_IGNORE_PATTERN_CACHE_MAX_ENTRIES) {
    parsedIgnorePatternCache.clear();
  }
  parsedIgnorePatternCache.set(pattern, parsed);
  return parsed;
}

/** 测试用：清空编译缓存，避免用例之间互相影响。 */
export function __resetIgnorePatternCacheForTest(): void {
  parsedIgnorePatternCache.clear();
}

/** 测试用：读取当前缓存条目数（断言「同一条规则只编译一次」）。 */
export function __getIgnorePatternCacheSizeForTest(): number {
  return parsedIgnorePatternCache.size;
}

function matchesIgnorePattern(regex: RegExp, rel: string, base: string): boolean {
  return regex.test(rel) || regex.test(base);
}

async function readIgnoreFile(filePath: string): Promise<string[]> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return content
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
  } catch {
    return [];
  }
}

export function createAgentIgnoreManager(): AgentIgnoreManager {
  let rules: IgnoreRuleSet = {
    gitignorePatterns: [],
    localExcludePatterns: [],
    agentignorePatterns: [],
    userGlobalPatterns: [],
    builtinPatterns: [...BUILTIN_IGNORE_PATTERNS],
  };
  let runtimePatterns: string[] = [];
  let projectRoot = '';

  const resolvePathParts = (filePath: string): { rel: string; base: string } => {
    const normalized = filePath.replace(/\\/g, '/');
    return {
      rel: projectRoot ? relative(projectRoot, filePath).replace(/\\/g, '/') : normalized,
      base: normalized.split('/').pop() ?? '',
    };
  };

  // 工具落盘产物（见 TOOL_OUTPUT_DIR_RELATIVE / USER_INPUT_DIR_RELATIVE 注释）：
  // bash 超限输出的 `bash_*.txt` 与用户长输入的 `user-input-*.md` 跳过 builtin
  // 与 `.gitignore` 两层（仓库的 `.openAwork/` 规则正是拦掉它们的元凶），只由
  // 显式 agent 策略决定 —— 默认放行，用户仍可在 `.agentignore` / 全局 /
  // runtime 里显式写 ignore 规则覆盖本豁免。
  // 目录下其它文件不豁免，照常走完整判定（内置 `.env` 等硬拒绝不得被绕过）。
  const isExemptToolArtifact = (rel: string, base: string): boolean =>
    (rel.startsWith(`${TOOL_OUTPUT_DIR_RELATIVE}/`) && TOOL_OUTPUT_FILE_PATTERN.test(base)) ||
    (rel.startsWith(`${USER_INPUT_DIR_RELATIVE}/`) && USER_INPUT_FILE_PATTERN.test(base));

  /**
   * 内置敏感模式判定（安全不变量）：除 `.env.*` 外命中即硬拒绝，任何用户规则都
   * 无法反选。`.env.*` 只是基线拒绝（精确安全模板豁免），可由显式 agent 策略
   * 放行，但 `.gitignore` 永远不能改变它。
   */
  const evaluateBuiltin = (
    rel: string,
    base: string,
  ): { hardDenied: boolean; envStarBaseline: boolean } => {
    let envStarBaseline = false;
    for (const pattern of rules.builtinPatterns) {
      const { regex } = parseIgnorePattern(pattern);
      if (!regex || !matchesIgnorePattern(regex, rel, base)) continue;
      if (pattern === BUILTIN_ENV_TEMPLATE_PATTERN) {
        envStarBaseline = !SAFE_ENV_TEMPLATE_BASENAMES.has(base);
        continue;
      }
      return { hardDenied: true, envStarBaseline: false };
    }
    return { hardDenied: false, envStarBaseline };
  };

  /**
   * `includeGitignore` 区分两种语义：
   *
   * - `true`（搜索 / 上下文可见性）：`.gitignore` 参与判定，`dist/` / `temp/` 这类
   *   「不入版本库」的目录不会污染 grep / glob / 文件树。
   * - `false`（精确读写）：`.gitignore` 不参与，只有安全类规则（内置敏感模式 +
   *   `.agentignore` + 全局 + runtime）才拒绝。否则「bash 拒绝多行 → 提示用 write
   *   写脚本 → write 拒绝工作区外 → 退到 temp/ 又被 .gitignore 判成 agentignore」
   *   会形成闭环，模型无路可走（2026-11-18 排障）。
   */
  const evaluate = (
    filePath: string,
    includeGitignore: boolean,
    includeAgentPolicy = true,
  ): boolean => {
    const { rel, base } = resolvePathParts(filePath);

    if (isExemptToolArtifact(rel, base)) {
      if (!includeAgentPolicy) return false;
      let decision = false;
      for (const pattern of [
        ...rules.agentignorePatterns,
        ...rules.userGlobalPatterns,
        ...runtimePatterns,
      ]) {
        const { regex, negate } = parseIgnorePattern(pattern);
        if (regex && matchesIgnorePattern(regex, rel, base)) decision = !negate;
      }
      return decision;
    }

    const builtin = evaluateBuiltin(rel, base);
    if (builtin.hardDenied) return true;
    let decision = builtin.envStarBaseline;

    // While the `.env.*` baseline holds, `.gitignore` matches — positive or
    // negated — must not change the decision, so this layer is skipped whole.
    if (includeGitignore && !builtin.envStarBaseline) {
      // `.git/info/exclude` 只提供本地默认降噪；仓库共享的 `.gitignore`
      // 后应用并覆盖本地例外，之后 `.agentignore` / 全局与 runtime 策略仍可收紧。
      for (const pattern of rules.localExcludePatterns) {
        const { regex, negate } = parseIgnorePattern(pattern);
        if (regex && matchesIgnorePattern(regex, rel, base)) decision = !negate;
      }
      for (const pattern of rules.gitignorePatterns) {
        const { regex, negate } = parseIgnorePattern(pattern);
        if (regex && matchesIgnorePattern(regex, rel, base)) decision = !negate;
      }
    }

    if (!includeAgentPolicy) return decision;

    const agentPolicyPatterns = [
      ...rules.agentignorePatterns,
      ...rules.userGlobalPatterns,
      ...runtimePatterns,
    ];
    for (const pattern of agentPolicyPatterns) {
      const { regex, negate } = parseIgnorePattern(pattern);
      if (regex && matchesIgnorePattern(regex, rel, base)) decision = !negate;
    }
    return decision;
  };

  /**
   * 只跑内置敏感模式，不读取 `.agentignore` / 全局 / runtime 排除策略。
   * `.env.*` 的安全模板例外沿用同一口径；其余 `.env.*` 仍按基线拒绝。
   * 显式 `read` 与只读预览共用该边界。
   */
  const evaluateBuiltinOnlyProtection = (filePath: string): boolean => {
    const { rel, base } = resolvePathParts(filePath);
    if (isExemptToolArtifact(rel, base)) return false;
    const builtin = evaluateBuiltin(rel, base);
    return builtin.hardDenied || builtin.envStarBaseline;
  };

  const evaluateIgnore = (filePath: string): boolean => evaluate(filePath, true);
  const evaluateProtection = (filePath: string): boolean => evaluate(filePath, false);

  return {
    async loadRules(root: string): Promise<IgnoreRuleSet> {
      projectRoot = root;

      const [gitignorePatterns, localExcludePatterns, agentignorePatterns, userGlobalPatterns] =
        await Promise.all([
          readIgnoreFile(join(root, '.gitignore')),
          readIgnoreFile(join(root, '.git', 'info', 'exclude')),
          readIgnoreFile(join(root, '.agentignore')),
          readIgnoreFile(join(createPlatformAdapter().getConfigDir(), '.agentignore')),
        ]);

      rules = {
        gitignorePatterns,
        localExcludePatterns,
        agentignorePatterns,
        userGlobalPatterns,
        builtinPatterns: [...BUILTIN_IGNORE_PATTERNS],
      };

      return rules;
    },

    shouldIgnore(filePath: string, options?: { scope: 'explicit-directory' }): boolean {
      return evaluate(filePath, options === undefined);
    },

    shouldIgnoreForRead(filePath: string, options?: { scope: 'explicit-directory' }): boolean {
      return evaluate(filePath, options === undefined, false);
    },

    shouldProtect(filePath: string): boolean {
      return evaluateProtection(filePath);
    },

    shouldProtectForRead(filePath: string): boolean {
      return evaluateBuiltinOnlyProtection(filePath);
    },

    shouldProtectForPreview(filePath: string): boolean {
      return evaluateBuiltinOnlyProtection(filePath);
    },

    async listIgnored(dir: string): Promise<string[]> {
      const ignored: string[] = [];
      async function walk(d: string) {
        let entries: { name: string; isDirectory(): boolean }[];
        try {
          entries = await fs.readdir(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = join(d, entry.name);
          if (evaluateIgnore(full)) {
            ignored.push(full);
          } else if (entry.isDirectory()) {
            await walk(full);
          }
        }
      }
      await walk(dir);
      return ignored;
    },

    addRuntimeRule(pattern: string): void {
      runtimePatterns.push(pattern);
    },
  };
}

export const defaultIgnoreManager = createAgentIgnoreManager();
