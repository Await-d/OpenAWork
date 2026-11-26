/**
 * Version generation script
 * Reads from root package.json + git metadata
 * Usage: node scripts/version.mjs
 *
 * 输出两层身份：
 *   - `version`    → 面客 semver（package.json）
 *   - `buildCode`  → 单次构建标识 `b<YYMMDD>-<短哈希>[-dirty]`，右下角角标与排查用
 *                    日期取**本地时区**的构建日期（人读当天构建更直观）；git 短哈希区分代码版本
 *
 * 每次真正的产物构建（vite `command === 'build'`）由 vite-plugin-version 调 `recordBuild()`
 * 追加一条记录到 `.builds/build-history.jsonl`（已 gitignore），用于事后回溯「这份产物是哪次构建」。
 * dev server 启动不写记录：它不产出可交付产物，写进去只会把历史记录稀释成噪音。
 */
import { execSync } from 'child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'fs';
import { basename, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..', '..');

/** 构建记录目录与文件名（相对仓库根，已被 .gitignore 忽略）。 */
export const BUILD_HISTORY_DIR = '.builds';
export const BUILD_HISTORY_FILE = 'build-history.jsonl';

/**
 * 构建码的日期段：本地时区的 `YYMMDD`。
 * 传入 `Date` 而非 ISO 字符串，避免调用方在不同时区下重复解析。
 */
export function formatBuildCodeDate(date) {
  const year = String(date.getFullYear()).slice(-2);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

/**
 * 派生构建码 `b<YYMMDD>-<短哈希>[-dirty]`。
 *
 * 同一天同一提交多次构建会得到相同构建码——这是格式决定的：构建码的作用是「哪份代码、哪天」；
 * 精确到单次构建要靠构建记录里的 `buildTime`（ISO 含毫秒）。
 */
export function deriveBuildCode({ date, gitHash, isDirty }) {
  const hash = (gitHash ?? '').trim() || 'unknown';
  const stamp = formatBuildCodeDate(date);
  return `b${stamp}-${hash}${isDirty ? '-dirty' : ''}`;
}

function git(cmd) {
  try {
    return execSync(cmd, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
      .toString()
      .trim();
  } catch {
    return '';
  }
}

function deriveRepositoryUrl(rawRemote) {
  if (!rawRemote) return '';
  // Normalise common forms:
  //   git@github.com:Await-d/OpenAWork.git → https://github.com/Await-d/OpenAWork
  //   https://github.com/Await-d/OpenAWork.git → https://github.com/Await-d/OpenAWork
  const sshMatch = rawRemote.match(/^git@([^:]+):(.+?)(\.git)?$/);
  if (sshMatch) {
    return `https://${sshMatch[1]}/${sshMatch[2]}`;
  }
  const httpsMatch = rawRemote.match(/^(https?:\/\/[^\s]+?)(\.git)?$/);
  if (httpsMatch) {
    return httpsMatch[1];
  }
  return rawRemote;
}

function getRecentCommits(limit = 20) {
  // Use a unit-separator + record-separator combo so messages with newlines
  // or pipes don't break parsing.
  const FIELD = '\u001f';
  const RECORD = '\u001e';
  const format = ['%h', '%H', '%cI', '%an', '%s'].join(FIELD);
  const raw = git(`git log -n ${limit} --pretty=format:"${format}${RECORD}"`);
  if (!raw) return [];

  return raw
    .split(RECORD)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [shortHash, fullHash, date, author, subject] = line.split(FIELD);
      return {
        shortHash: shortHash ?? '',
        fullHash: fullHash ?? '',
        date: date ?? '',
        author: author ?? '',
        subject: subject ?? '',
      };
    });
}

export function getVersionInfo() {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf-8'));
  const baseVersion = pkg.version;

  const gitHash = git('git rev-parse --short HEAD') || 'unknown';
  const gitTag = git('git describe --tags --exact-match HEAD 2>/dev/null') || '';
  const isDirty = git('git status --porcelain') !== '';
  const branch = git('git rev-parse --abbrev-ref HEAD') || 'unknown';
  const builtAt = new Date();
  const buildTime = builtAt.toISOString();
  const repositoryUrl = deriveRepositoryUrl(git('git config --get remote.origin.url'));
  const recentCommits = getRecentCommits(20);

  // User-facing version stays semver from package.json.
  // Build identity keeps git metadata for debugging and traceability.
  const buildVersion = gitTag || `${baseVersion}+${gitHash}${isDirty ? '.dirty' : ''}`;
  const buildCode = deriveBuildCode({ date: builtAt, gitHash, isDirty });

  return {
    version: baseVersion,
    baseVersion,
    buildVersion,
    buildCode,
    gitHash,
    gitTag,
    branch,
    isDirty,
    buildTime,
    repositoryUrl,
    recentCommits,
  };
}

/**
 * 追加一条构建记录到 `.builds/build-history.jsonl`。
 *
 * 只服务于「这份产物是哪次构建」的排查需求，因此**任何失败都不得阻断构建**：
 * 目录不可写、磁盘满等情形一律降级为控制台告警并返回 null。
 *
 * @param {ReturnType<typeof getVersionInfo>} info
 * @param {{ app?: string, command?: string, mode?: string }} [options]
 * @returns {string | null} 写入成功的记录文件绝对路径；失败返回 null
 */
export function recordBuild(info, options = {}) {
  const app = options.app?.trim() || 'unknown';
  const entry = {
    recordedAt: new Date().toISOString(),
    buildCode: info.buildCode,
    buildTime: info.buildTime,
    app,
    command: options.command ?? 'build',
    mode: options.mode ?? '',
    version: info.version,
    buildVersion: info.buildVersion,
    gitHash: info.gitHash,
    gitBranch: info.branch,
    isDirty: info.isDirty,
  };

  const dir = resolve(options.rootDir ?? root, BUILD_HISTORY_DIR);
  const file = resolve(dir, BUILD_HISTORY_FILE);

  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf-8');
    return file;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[version] 构建记录写入失败（${file}）：${reason}`);
    return null;
  }
}

/** 从 vite 的 root 推断 app 标识（`apps/web` → `web`），调用方未显式传 app 时兜底。 */
export function inferAppName(rootDir) {
  const name = basename(rootDir ?? '');
  return name || 'unknown';
}

// Print as JSON when run directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(getVersionInfo(), null, 2));
}
