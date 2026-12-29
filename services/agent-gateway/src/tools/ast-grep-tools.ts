import { isAbsolute, resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import type { ToolDefinition } from '@openAwork/agent-core';
import { assertNotPolicyFilePath, defaultIgnoreManager } from '@openAwork/agent-core';
import { z } from 'zod';
import { execFileWithEscalation } from '../infra/exec-file-escalation.js';
import { formatAgentIgnoreDenial } from '../workspace/agentignore-denial.js';
import {
  assertFileWriteBaseline,
  recordFileBaseline,
} from '../session/session-file-conflict-guard.js';
import { assertExecutorWriteAllowed } from '../session/executor-write-scope-guard.js';
import { isPathWithinRoot } from '../workspace/workspace-paths.js';

export const AST_GREP_LANGUAGES = [
  'bash',
  'c',
  'cpp',
  'csharp',
  'css',
  'elixir',
  'go',
  'haskell',
  'html',
  'java',
  'javascript',
  'json',
  'kotlin',
  'lua',
  'nix',
  'php',
  'python',
  'ruby',
  'rust',
  'scala',
  'solidity',
  'swift',
  'typescript',
  'tsx',
  'yaml',
] as const;

type AstGrepLanguage = (typeof AST_GREP_LANGUAGES)[number];

/**
 * 语言简写 → 规范名。
 *
 * 模型经常写 `ts` / `js` / `py`，而 `z.enum(AST_GREP_LANGUAGES)` 会直接抛一条列出全部
 * 25 个值的 Zod 错误，白丢一轮。这里只做**输入归一**：枚举本身仍是唯一事实来源 ——
 * 把简写塞进枚举会让 schema 对「规范集合」撒谎，还会让 `--lang` 收到 ast-grep 不认识
 * 的值。
 *
 * 刻意只收「无歧义的常见简写」：`md` / `markdown` 不在表内 —— ast-grep 0.44 没有
 * markdown 语言，映射不出规范名，宁可不收也不臆造一个。
 */
const AST_GREP_LANGUAGE_ALIASES: Readonly<Record<string, AstGrepLanguage>> = {
  ts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  py: 'python',
  rs: 'rust',
  sh: 'bash',
  yml: 'yaml',
  cs: 'csharp',
  kt: 'kotlin',
  'c++': 'cpp',
  'c#': 'csharp',
};

/**
 * 把语言简写归一到规范名。非字符串原样透传（让 Zod 自己报「类型不对」），
 * 未知取值也原样透传（让 Zod 报出真正的非法值，而不是把它改写成别的东西）。
 */
export function normalizeAstGrepLanguage(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  const normalized = value.trim().toLowerCase();
  return AST_GREP_LANGUAGE_ALIASES[normalized] ?? normalized;
}

/**
 * `lang` 字段的**模型可见**说明。
 *
 * 必须由 `AST_GREP_LANGUAGE_ALIASES` **生成**，不要手写一份简写清单：手写的那份在
 * 新增别名时必然漂移，而漂移的方向恰好是「模型按描述写了实际不支持的简写」——
 * 那正是这条描述要解决的问题。
 *
 * 描述里说明的是**输入侧的宽容**（enum 仍是规范集合，见上一条注释），两者不矛盾：
 * enum 告诉模型最终会用哪个值，description 告诉模型可以偷懒写简写。
 */
export const AST_GREP_LANGUAGE_DESCRIPTION = (() => {
  const aliases = Object.entries(AST_GREP_LANGUAGE_ALIASES)
    .map(([alias, canonical]) => `${alias}→${canonical}`)
    .join('、');
  return `目标语言。规范值见 enum；下列常见简写会自动归一，可直接使用：${aliases}。`;
})();

const astGrepLanguageSchema = z.preprocess(normalizeAstGrepLanguage, z.enum(AST_GREP_LANGUAGES));

const astGrepSearchInputSchema = z.object({
  pattern: z.string().min(1),
  lang: astGrepLanguageSchema,
  paths: z.array(z.string().min(1)).optional().default(['.']),
  globs: z.array(z.string().min(1)).optional().default([]),
  context: z.number().int().min(0).max(20).optional().default(0),
});

const astGrepReplaceInputSchema = z.object({
  pattern: z.string().min(1),
  rewrite: z.string().min(1),
  lang: astGrepLanguageSchema,
  paths: z.array(z.string().min(1)).optional().default(['.']),
  globs: z.array(z.string().min(1)).optional().default([]),
  dryRun: z.boolean().optional().default(true),
});

interface AstGrepResultItem {
  file?: string;
  range?: {
    start?: { line?: number; column?: number };
  };
  lines?: string;
  replacement?: string;
}

function getAstGrepBinary(): string | null {
  return process.env['AST_GREP_BIN']?.trim() || null;
}

async function resolveAstGrepBinary(): Promise<string | null> {
  const configured = getAstGrepBinary();
  const candidates = configured
    ? [configured, 'ast-grep', 'ast-grep.exe']
    : ['ast-grep', 'ast-grep.exe'];
  for (const candidate of candidates) {
    try {
      const { stdout, stderr } = await execFileWithEscalation(candidate, ['--version'], {
        timeoutMs: 3_000,
      });
      const output = `${stdout}\n${stderr}`.toLowerCase();
      if (output.includes('ast-grep')) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function buildCommonArgs(
  pattern: string,
  lang: AstGrepLanguage,
  paths: string[],
  globs: string[],
): string[] {
  // 必须使用 run 子命令，不能用 scan：ast-grep 0.44 实测 `scan --pattern ...` 直接以退出码 2
  // 报 "unexpected argument '--pattern' found"（scan 只接受 `--json[=<STYLE>] --after <NUM> [PATHS]...`），
  // 只有 run（主命令，版本间稳定）接受 --pattern/--rewrite。
  // 公共参数刻意不含 --json：写盘路径带了它会静默丢弃 --update-all（原因见 executeAstGrepReplace）。
  const args = ['run', '--pattern', pattern, '--lang', lang];
  globs.forEach((glob) => {
    args.push('--globs', glob);
  });
  args.push(...paths);
  return args;
}

function parseAstGrepStdout(stdout: string): AstGrepResultItem[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as AstGrepResultItem];
      } catch {
        return [];
      }
    });
}

function formatAstGrepSearchResults(results: AstGrepResultItem[], context: number): string {
  if (results.length === 0) {
    return '未找到匹配。';
  }
  const header =
    context > 0
      ? `找到 ${results.length} 处匹配（上下文=${context}）：`
      : `找到 ${results.length} 处匹配：`;
  return [
    header,
    ...results.map((result) => {
      const line = (result.range?.start?.line ?? 0) + 1;
      const column = (result.range?.start?.column ?? 0) + 1;
      return `${result.file ?? 'unknown'}:${line}:${column}\n${(result.lines ?? '').trim()}`;
    }),
  ].join('\n\n');
}

function formatAstGrepAppliedOutput(stdout: string): string {
  const summary = stdout.trim();
  if (summary.length === 0) {
    return '无任何替换被应用。';
  }
  return `已应用替换：${summary}`;
}

function formatAstGrepReplaceResults(results: AstGrepResultItem[], dryRun: boolean): string {
  if (results.length === 0) {
    return dryRun ? '试运行：无可应用的改动。' : '无任何替换被应用。';
  }
  const prefix = dryRun ? '试运行预览：' : '已应用替换：';
  return [
    prefix,
    ...results.map((result) => {
      const line = (result.range?.start?.line ?? 0) + 1;
      const column = (result.range?.start?.column ?? 0) + 1;
      return `${result.file ?? 'unknown'}:${line}:${column}\n${(result.lines ?? '').trim()}`;
    }),
    ...(dryRun ? ['\n如需真正写入改动，请传 dryRun=false。'] : []),
  ].join('\n\n');
}

function isAstGrepNoMatchFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = 'code' in error ? error.code : undefined;
  if (code !== 1) {
    return false;
  }
  const stdout = 'stdout' in error && typeof error.stdout === 'string' ? error.stdout : '';
  const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  // ast-grep 在“无任何匹配”时以退出码 1 且 stdout/stderr 均为空结束（0.44 实测）；
  // 缺文件等真实错误会往 stderr 写内容，必须继续抛出，不能一并吞掉。
  return stdout.trim() === '' && stderr.trim() === '';
}

async function runAstGrepRaw(args: string[], options?: { cwd?: string }): Promise<string> {
  const binary = await resolveAstGrepBinary();
  if (!binary) {
    throw new Error(
      'ast-grep binary not found. Set AST_GREP_BIN or install ast-grep in PATH as "ast-grep".',
    );
  }
  try {
    const { stdout } = await execFileWithEscalation(binary, args, {
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      timeoutMs: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    if (isAstGrepNoMatchFailure(error)) {
      return '';
    }
    throw error;
  }
}

async function runAstGrep(
  args: string[],
  options?: { cwd?: string },
): Promise<AstGrepResultItem[]> {
  return parseAstGrepStdout(await runAstGrepRaw(args, options));
}

function normalizeAstGrepPaths(paths: string[], workspaceRoot?: string): string[] {
  if (!workspaceRoot) {
    return paths;
  }
  const normalizedRoot = resolve(workspaceRoot);
  return paths.map((entry) => {
    const resolvedPath = isAbsolute(entry) ? resolve(entry) : resolve(normalizedRoot, entry);
    if (!isPathWithinRoot(resolvedPath, normalizedRoot)) {
      throw new Error(`Target path is outside current session workspace: ${resolvedPath}`);
    }
    return resolvedPath;
  });
}

/**
 * ast-grep 的写盘路径必须过两道闸：
 *
 * 1. `shouldProtect`（内置敏感模式 + `.agentignore` 写保护；dryRun 只读预览改用
 *    `shouldProtectForRead`，不应用 `.agentignore` 排除）—— 本工具此前**完全缺失**
 *    这一步，导致 `ast_grep_replace` 能改写 `.env` / `*.pem` / `*.db` 等受保护文件，
 *    与 `edit` / `write` / `patch` 的口径不一致。
 * 2. `assertNotPolicyFilePath` —— 策略文件自身（`.agentignore` /
 *    `.openawork.permissions.json`），否则一次批量重写就能自我提权。
 *
 * `shouldProtect` / `shouldProtectForRead` 需要绝对路径（内部要算相对根的 rel），
 * 因此只在 `workspaceRoot` 存在时判定；`assertNotPolicyFilePath` 只看 basename，
 * 相对路径同样有效。
 *
 * **已知边界**：`paths` 可以是目录，ast-grep 会遍历并改写目录内的匹配文件；本函数只能
 * 检查显式传入的那一级。目录内的策略文件仍可能被 pattern 命中，该盲区由加载期指纹（L2）
 * 兜底（见 `docs/security/policy-file-write-protection.md`）。
 */
function assertAstGrepPathsAllowed(
  paths: string[],
  hasWorkspaceRoot: boolean,
  readOnly = false,
): void {
  for (const entry of paths) {
    const protectedPath = readOnly
      ? defaultIgnoreManager.shouldProtectForRead(entry)
      : defaultIgnoreManager.shouldProtect(entry);
    if (hasWorkspaceRoot && protectedPath) {
      throw new Error(formatAgentIgnoreDenial('file', entry));
    }
    assertNotPolicyFilePath('file', entry);
  }
}

export async function executeAstGrepReplace(
  input: z.infer<typeof astGrepReplaceInputSchema>,
  workspaceRoot?: string,
  sessionId?: string,
): Promise<string> {
  const normalizedPaths = normalizeAstGrepPaths(input.paths, workspaceRoot);
  // dryRun 是只读预览：`.agentignore` 等排除策略不阻止展示，内置敏感模式仍硬拒绝。
  assertAstGrepPathsAllowed(normalizedPaths, workspaceRoot !== undefined, input.dryRun);
  const args = buildCommonArgs(input.pattern, input.lang, normalizedPaths, input.globs);
  args.push('--rewrite', input.rewrite);
  if (input.dryRun) {
    // 试运行不写盘，可以带 --json 拿结构化匹配（含 replacement 字段）做预览。
    args.push('--json=stream');
    const preview = await runAstGrep(args, workspaceRoot ? { cwd: workspaceRoot } : undefined);
    return formatAstGrepReplaceResults(preview, true);
  }
  if (sessionId) {
    for (const entry of normalizedPaths) {
      assertExecutorWriteAllowed({ sessionId, filePath: entry, workspaceRoot });
    }
  }
  // 写盘模式绝对不能带 --json：ast-grep 0.44 实测 --json 与 --update-all 同时出现时，
  // 命令只打印 JSON 并以退出码 0 结束，但不会改写任何文件（静默丢写）。
  // 因此这里只保留 --rewrite + --update-all，结果以此命令自身的 "Applied N changes" 摘要为准。
  const guardedFiles: string[] = [];
  if (sessionId) {
    for (const entry of normalizedPaths) {
      try {
        const stats = await stat(entry);
        if (!stats.isFile()) continue;
      } catch {
        continue;
      }
      await assertFileWriteBaseline({ filePath: entry, sessionId });
      guardedFiles.push(entry);
    }
  }
  args.push('--update-all');
  const stdout = await runAstGrepRaw(args, workspaceRoot ? { cwd: workspaceRoot } : undefined);
  if (sessionId) {
    for (const filePath of guardedFiles) {
      await recordFileBaseline(sessionId, filePath);
    }
  }
  return formatAstGrepAppliedOutput(stdout);
}

export const astGrepSearchToolDefinition: ToolDefinition<
  typeof astGrepSearchInputSchema,
  z.ZodString
> = {
  name: 'ast_grep_search',
  description: '在文件系统上基于 AST 感知匹配代码模式。支持 25 种语言。',
  inputSchema: astGrepSearchInputSchema,
  outputSchema: z.string(),
  timeout: 60000,
  execute: async (input) => {
    const args = buildCommonArgs(input.pattern, input.lang, input.paths, input.globs);
    if (input.context > 0) {
      args.push('--context', String(input.context));
    }
    // 检索只读、不落盘，保留 JSON 流以复用 parseAstGrepStdout：
    // 0.44 实测 `run --json=stream` 的字段（file/range.start/lines）与既有解析器一致。
    args.push('--json=stream');
    const results = await runAstGrep(args);
    return formatAstGrepSearchResults(results, input.context);
  },
};

export const astGrepReplaceToolDefinition: ToolDefinition<
  typeof astGrepReplaceInputSchema,
  z.ZodString
> = {
  name: 'ast_grep_replace',
  description: '在文件系统上基于 AST 感知重写代码模式。默认 dry-run。',
  inputSchema: astGrepReplaceInputSchema,
  outputSchema: z.string(),
  timeout: 60000,
  execute: async (input) => {
    return executeAstGrepReplace(input);
  },
};
