/**
 * 文档截断标记检查。
 *
 * 为什么需要它
 * ------------
 * 把工具输出整段粘回文档时，那份输出本身可能已被截断，末尾会留下
 * `...[line truncated]...` 这类提示。一旦它落进 `AGENTS.md`，被截掉的段落就
 * **永久消失**：仓库里没有任何东西会因此报错，只有等某天有人去读那一段才会发现。
 *
 * 历史事故：两次把截断的工具输出粘进 `AGENTS.md`，共 10 个段落尾部被抹掉
 * （3 段能从 git 历史里找回，7 段彻底丢失），两周内无人察觉。
 *
 * 因此这里用最便宜的 grep 式守卫兜住它：扫文档里的 `line truncated` 字面量，
 * 命中即失败。它只认英文标记——仓库自己写的丢失说明是中文的
 * 「（⚠ 此处之后的原文在 2026-12 的工作区改动中被工具输出截断而丢失…）」，
 * 不含该字面量，不会被误报。
 *
 * 扫描范围
 * --------
 * - 根目录：`AGENTS.md`、`CLAUDE.md`、`README.md`、`README.en.md`
 * - `services/`、`packages/`、`apps/`、`scripts/`、`docs/` 下所有 `AGENTS.md` / `CLAUDE.md`
 * - `docs/` 下所有 `*.md`
 *
 * 依赖：仅 node 内置模块，可在 CI / preflight / 本地任意时机直接运行。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根目录（本脚本位于 <root>/scripts/ 下）。 */
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 截断提示里嵌的字面量。只认英文，理由见顶部说明。 */
const TRUNCATION_MARKER = 'line truncated';

/** 单行输出保留的最大字符数（命中行往往是整段正文，全量打印会把终端刷满）。 */
const MAX_LINE_PREVIEW = 120;

/** 根目录下必须检查的单文件。 */
const ROOT_DOC_FILES = ['AGENTS.md', 'CLAUDE.md', 'README.md', 'README.en.md'];

/** 递归查找 `AGENTS.md` / `CLAUDE.md` 的目录。 */
const DOC_SCAN_DIRS = ['services', 'packages', 'apps', 'scripts', 'docs'];

/** 递归查找全部 `*.md` 的目录。 */
const MARKDOWN_SCAN_DIRS = ['docs'];

/** 整目录跳过的名字（`.native-build-*` 是前缀形态，另行判断）。 */
const SKIPPED_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  '.git',
  '.evidence',
  'temp',
  '.builds',
  '.openAwork',
  '.agentdocs',
]);

/** 更新脚本的暂存目录是 `.native-build-<stamp>` 形态，按前缀跳过。 */
const SKIPPED_DIR_PREFIX = '.native-build-';

const DOC_FILE_NAMES = new Set(['AGENTS.md', 'CLAUDE.md']);

function shouldSkipDir(dirName) {
  return SKIPPED_DIR_NAMES.has(dirName) || dirName.startsWith(SKIPPED_DIR_PREFIX);
}

/** 深度优先收集 `relativeDir` 下满足 `accept` 的文件，返回相对仓库根的路径。 */
function walk(relativeDir, accept) {
  const absoluteDir = path.join(rootDir, relativeDir);
  if (!existsSync(absoluteDir)) {
    // 目录不存在（子包被移除等）不是错误，跳过即可。
    return [];
  }
  const found = [];
  for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
    const relativePath = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      if (shouldSkipDir(entry.name)) continue;
      found.push(...walk(relativePath, accept));
      continue;
    }
    if (entry.isFile() && accept(entry.name)) {
      found.push(relativePath);
    }
  }
  return found;
}

/** 汇总去重后的扫描清单（`docs/AGENTS.md` 会被两条规则同时命中）。 */
function collectTargets() {
  const targets = new Set();

  for (const relativeFile of ROOT_DOC_FILES) {
    if (existsSync(path.join(rootDir, relativeFile))) {
      targets.add(relativeFile);
    }
  }
  for (const relativeDir of DOC_SCAN_DIRS) {
    for (const file of walk(relativeDir, (name) => DOC_FILE_NAMES.has(name))) {
      targets.add(file);
    }
  }
  for (const relativeDir of MARKDOWN_SCAN_DIRS) {
    for (const file of walk(relativeDir, (name) => name.endsWith('.md'))) {
      targets.add(file);
    }
  }

  return [...targets].sort();
}

function buildPreview(line) {
  const trimmed = line.trim();
  if (trimmed.length <= MAX_LINE_PREVIEW) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_LINE_PREVIEW)}…`;
}

const violations = [];
let scannedFileCount = 0;

for (const relativeFile of collectTargets()) {
  const content = readFileSync(path.join(rootDir, relativeFile), 'utf8');
  scannedFileCount += 1;
  const lines = content.split('\n');
  lines.forEach((line, index) => {
    if (!line.includes(TRUNCATION_MARKER)) return;
    violations.push({
      file: relativeFile,
      lineNumber: index + 1,
      preview: buildPreview(line),
    });
  });
}

if (violations.length === 0) {
  process.stdout.write(
    `文档截断标记检查通过：${scannedFileCount} 个文件未发现 \`${TRUNCATION_MARKER}\` 残留。\n`,
  );
  process.exit(0);
}

process.stderr.write(`文档截断标记检查失败：发现被截断的工具输出被粘回了文档\n\n`);
for (const { file, lineNumber, preview } of violations) {
  process.stderr.write(`  ${file}:${lineNumber}: ${preview}\n`);
}
process.stderr.write(
  `\n共 ${violations.length} 处命中 \`${TRUNCATION_MARKER}\`（已扫描 ${scannedFileCount} 个文件）。\n` +
    '这些位置的原文已被截断标记取代，内容实际已丢失。\n' +
    '请从会话记录 / git 历史里补回原文；确实无法补回时，改写成本仓库惯用的中文说明并写明丢失原因。\n' +
    '详见 scripts/check-doc-truncation.mjs 的顶部说明。\n',
);
process.exit(1);
