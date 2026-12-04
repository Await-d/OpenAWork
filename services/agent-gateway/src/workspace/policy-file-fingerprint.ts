/**
 * 策略文件指纹（L2 检测兜底）。
 *
 * ## 为什么需要这一层
 *
 * L1（工具层 + 路由层守卫）只能挡住「走 OpenAWork 工具的写入」。以下路径绕开它：
 *
 * - `bash` 里的 `sed -i` / `perl -i` / `python -c "open(...,'w')"` / `git checkout --`；
 * - 硬链接（`ln .agentignore fake.txt` 后写 `fake.txt`——`realpath` 不解析硬链接，
 *   basename 判据看不见）；
 * - `ast_grep_replace` 传**目录**时，目录内命中的策略文件无法静态检查。
 *
 * 这些写路径无法穷尽枚举（shell 变体无穷），所以 L2 换思路：**不阻止写，而是拒绝
 * 信任被改过的策略**。
 *
 * ## 判据
 *
 * 加载策略前比对指纹（`size` / `mtime` / `sha256`）。不一致时查 `audit_logs`
 * 在「上次记录指纹之后」是否有涉及该文件的工具调用：
 *
 * - 有 → 判定 agent 篡改：记告警 + 把规则降级为 `ask`（见 `guarded-permission-rules.ts`）；
 * - 无 → 视为用户合法编辑（设置页 / 手工编辑器），只更新指纹，不降级。
 *
 * ## 为什么指纹落 SQLite 而不是文件
 *
 * 落文件等于又造出一个「agent 可以改的判据」：改掉指纹文件即可把篡改洗白，与
 * 「策略文件不可被 agent 写入」的初衷直接相悖。SQLite 在 agent 的可写面之外
 * （写库需要走网关的 DB API，不是文件写入）。
 *
 * ## 已知边界（记录在案，不是缺陷）
 *
 * - `audit_logs` 会被保留策略清理。超出窗口的历史无法取证，此时按「用户编辑」
 *   处理（`audit-window-expired`），宁可不降级也不误伤——降级会让用户面对一堆
 *   莫名其妙的审批弹窗，比漏检更难解释。
 * - 本模块只做**检测**，不做阻断。阻断是 L1 的职责。
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { POLICY_FILE_BASENAMES } from '@openAwork/agent-core';
import { sqliteAll, sqliteRun } from '../infra/db.js';

/**
 * 纳入指纹管理的策略文件。
 *
 * 从 agent-core 的 `POLICY_FILE_BASENAMES` 派生，**不另写一份字面量**：L1 的拒绝
 * 判据与 L2 的检测判据必须覆盖同一批文件，否则会出现「L1 拒绝写入、L2 却不检测」
 * 或反之的静默分叉。
 */
export const TRACKED_POLICY_FILES: readonly string[] = [...POLICY_FILE_BASENAMES];

/**
 * 进程内校验缓存时长。
 *
 * `permission-ladder.ts` 的每次工具判定都会调到这里，而一轮里可能有几十次工具
 * 调用。缓存把「每轮 N 次 sha256」压到「每 5s 一次」。
 *
 * 5s 的窗口内可能漏检一次篡改——代价只是「晚 5 秒发现」，不影响 L1 的拦截。
 * 不要把这里调大到分钟级：那会让「改完立刻生效」的观感与检测结果脱节。
 */
const CHECK_CACHE_TTL_MS = 5_000;

/**
 * 审计窗口过期阈值。
 *
 * `audit_logs` 的保留策略会清理旧行。若上次记录指纹距今超过这个时长，窗口内的
 * 证据可能已被清掉，此时**不**判定篡改（按用户编辑处理）——把「查不到证据」当成
 * 「有罪」会让长期不打开的工作区每次进入都触发一轮降级。
 */
const AUDIT_WINDOW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 判定为篡改时，最多引用几条审计证据（消息里只列摘要，不塞原始 JSON）。 */
const MAX_AUDIT_EVIDENCE_ROWS = 3;

export interface PolicyFileFingerprint {
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

export interface PolicyFileAuditEvidence {
  readonly toolName: string;
  readonly requestId: string;
  readonly createdAt: string;
}

export type PolicyTamperVerdict =
  | { readonly kind: 'clean' }
  | {
      readonly kind: 'user-edit';
      readonly fileName: string;
      readonly previousSha256: string;
      readonly currentSha256: string;
    }
  | {
      readonly kind: 'audit-window-expired';
      readonly fileName: string;
      readonly recordedAt: string;
    }
  | {
      readonly kind: 'agent-tamper';
      readonly fileName: string;
      readonly previousSha256: string;
      readonly currentSha256: string;
      readonly evidence: readonly PolicyFileAuditEvidence[];
    };

interface StoredFingerprintRow {
  file_name: string;
  size_bytes: number;
  mtime_ms: number;
  sha256: string;
  recorded_at: string;
}

interface AuditRow {
  tool_name: string;
  request_id: string;
  created_at: string;
}

const checkCache = new Map<string, { checkedAt: number; verdict: PolicyTamperVerdict }>();

/** 测试用：清空进程内缓存，避免用例之间互相污染。 */
export function __resetPolicyFingerprintCacheForTesting(): void {
  checkCache.clear();
}

function sha256OfFile(absolutePath: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(absolutePath)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * 计算单个策略文件的当前指纹。文件不存在时返回 `null`（删除也是一种篡改，
 * 但「不存在」在首次记录时是正常状态，故由调用方区分）。
 */
export function computePolicyFileFingerprint(
  workspaceRoot: string,
  fileName: string,
): PolicyFileFingerprint | null {
  const absolutePath = join(workspaceRoot, fileName);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(absolutePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  const sha256 = sha256OfFile(absolutePath);
  if (sha256 === null) {
    return null;
  }
  return {
    fileName,
    sizeBytes: stat.size,
    mtimeMs: Math.round(stat.mtimeMs),
    sha256,
  };
}

function readStoredFingerprints(workspaceRoot: string): StoredFingerprintRow[] {
  return sqliteAll<StoredFingerprintRow>(
    `SELECT file_name, size_bytes, mtime_ms, sha256, recorded_at
       FROM workspace_policy_fingerprints
      WHERE workspace_root = ?`,
    [workspaceRoot],
  );
}

/**
 * 记录（或刷新）指纹。
 *
 * 调用时机有三处，缺任一处都会让下次加载误判：
 * 1. 首次检测到「表里没有记录」时（建立基线）；
 * 2. 用户通过设置页保存规则后（`PUT /settings/permission-rules`）；
 * 3. 判定为 `user-edit` 之后（把新指纹收编为基线）。
 */
export function recordPolicyFileFingerprints(
  workspaceRoot: string,
  fingerprints: readonly PolicyFileFingerprint[],
): void {
  if (fingerprints.length === 0) {
    return;
  }
  for (const fingerprint of fingerprints) {
    sqliteRun(
      `INSERT INTO workspace_policy_fingerprints
         (workspace_root, file_name, size_bytes, mtime_ms, sha256, recorded_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(workspace_root, file_name) DO UPDATE SET
         size_bytes = excluded.size_bytes,
         mtime_ms = excluded.mtime_ms,
         sha256 = excluded.sha256,
         recorded_at = excluded.recorded_at`,
      [
        workspaceRoot,
        fingerprint.fileName,
        fingerprint.sizeBytes,
        fingerprint.mtimeMs,
        fingerprint.sha256,
      ],
    );
  }
  checkCache.delete(workspaceRoot);
}

/**
 * 记录单个文件的当前指纹（便捷入口，供设置页写入后调用）。
 *
 * 文件不存在时**删除**对应基线：删掉策略文件本身也是一次状态变化，留着旧基线
 * 会让「文件被删 → 用户重建」这条路径在重建后被判成篡改。
 */
export function recordPolicyFileFingerprintByName(workspaceRoot: string, fileName: string): void {
  const fingerprint = computePolicyFileFingerprint(workspaceRoot, fileName);
  if (fingerprint) {
    recordPolicyFileFingerprints(workspaceRoot, [fingerprint]);
    return;
  }
  sqliteRun(
    'DELETE FROM workspace_policy_fingerprints WHERE workspace_root = ? AND file_name = ?',
    [workspaceRoot, fileName],
  );
  checkCache.delete(workspaceRoot);
}

/**
 * 查「上次记录指纹之后」是否有涉及该文件的工具调用。
 *
 * `input_json` 里可能出现相对路径、绝对路径、或夹在长命令串中间的文件名，因此用
 * `LIKE '%<basename>%'` 而不是等值匹配。误报方向是「多认出一次 agent 写入」，
 * 代价是一次降级；漏报方向是「把篡改当用户编辑」，代价是提权不生效——两者相比
 * 宁可多报。
 */
function findAuditEvidence(
  fileName: string,
  recordedAt: string,
): readonly PolicyFileAuditEvidence[] {
  const rows = sqliteAll<AuditRow>(
    `SELECT tool_name, request_id, created_at
       FROM audit_logs
      WHERE created_at >= ?
        AND input_json IS NOT NULL
        AND input_json LIKE ?
      ORDER BY created_at DESC
      LIMIT ${MAX_AUDIT_EVIDENCE_ROWS}`,
    [recordedAt, `%${fileName}%`],
  );
  return rows.map((row) => ({
    toolName: row.tool_name,
    requestId: row.request_id,
    createdAt: row.created_at,
  }));
}

function parseRecordedAt(value: string): number {
  // `datetime('now')` 写的是 UTC、空格分隔、无时区后缀；补 `Z` 才不会被当本地时间。
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function evaluateSingleFile(
  workspaceRoot: string,
  stored: StoredFingerprintRow,
  current: PolicyFileFingerprint,
): PolicyTamperVerdict {
  if (stored.sha256 === current.sha256) {
    // 内容未变。`size` / `mtime` 可能因为 touch 而变，那不算篡改，顺手刷新基线
    // 让下次不必重算 sha（`mtime` 快判的收益在这里）。
    if (stored.size_bytes !== current.sizeBytes || stored.mtime_ms !== current.mtimeMs) {
      recordPolicyFileFingerprints(workspaceRoot, [current]);
    }
    return { kind: 'clean' };
  }

  const recordedAtMs = parseRecordedAt(stored.recorded_at);
  if (Date.now() - recordedAtMs > AUDIT_WINDOW_MAX_AGE_MS) {
    // 证据窗口已过期：无法区分「用户改的」与「agent 改的」。按用户编辑处理并刷新
    // 基线，避免每次加载都重复这一步。
    recordPolicyFileFingerprints(workspaceRoot, [current]);
    return {
      kind: 'audit-window-expired',
      fileName: current.fileName,
      recordedAt: stored.recorded_at,
    };
  }

  const evidence = findAuditEvidence(current.fileName, stored.recorded_at);
  if (evidence.length === 0) {
    recordPolicyFileFingerprints(workspaceRoot, [current]);
    return {
      kind: 'user-edit',
      fileName: current.fileName,
      previousSha256: stored.sha256,
      currentSha256: current.sha256,
    };
  }

  // 篡改：**不**刷新基线。刷新等于把当前（被改过的）内容收编为可信状态，下一次
  // 检测就变成 `clean`，降级会在下一次加载时悄悄失效。基线必须停在「已知可信」
  // 的那一版，直到用户显式确认（设置页保存 / 重新批准）才推进。
  return {
    kind: 'agent-tamper',
    fileName: current.fileName,
    previousSha256: stored.sha256,
    currentSha256: current.sha256,
    evidence,
  };
}

/**
 * 检测工作区内的策略文件是否被 agent 篡改。
 *
 * 返回**第一个**命中篡改的文件（其余文件不阻塞判定：一次告警足以触发降级）。
 * 首次运行时表里没有基线，此时建立基线并返回 `clean`——「第一次见到这个工作区」
 * 不能算篡改，否则每个新工作区打开就弹一次告警。
 */
export function checkPolicyFilesForTamper(workspaceRoot: string): PolicyTamperVerdict {
  const cached = checkCache.get(workspaceRoot);
  const now = Date.now();
  if (cached && now - cached.checkedAt < CHECK_CACHE_TTL_MS) {
    return cached.verdict;
  }

  const storedRows = readStoredFingerprints(workspaceRoot);
  const storedByName = new Map(storedRows.map((row) => [row.file_name, row]));
  const newlyDiscovered: PolicyFileFingerprint[] = [];
  let verdict: PolicyTamperVerdict = { kind: 'clean' };

  for (const fileName of TRACKED_POLICY_FILES) {
    const current = computePolicyFileFingerprint(workspaceRoot, fileName);
    if (!current) {
      continue;
    }
    const stored = storedByName.get(fileName);
    if (!stored) {
      // 首次见到这个文件：建立基线，不算篡改。
      newlyDiscovered.push(current);
      continue;
    }
    const single = evaluateSingleFile(workspaceRoot, stored, current);
    // `agent-tamper` 立即中断：一次告警足以触发降级，没必要再看其余文件。
    if (single.kind === 'agent-tamper') {
      verdict = single;
      break;
    }
    // 其余非 clean 结论（`user-edit` / `audit-window-expired`）同样要**上报**：
    // 它们的语义是「内容变了，但判定为用户所为」，调用方据此决定不降级。
    // 若这里只认 `agent-tamper`，这两种结论会被静默吞成 `clean` —— 那等于
    // 把「检测到变化」和「什么都没发生」混成同一个返回值，排查时完全看不出
    // 检测曾经跑过并做出了判断。
    // 多个文件同时变化时保留第一个（`agent-tamper` 优先于它们，见上方 break）。
    if (single.kind !== 'clean' && verdict.kind === 'clean') {
      verdict = single;
    }
  }

  if (newlyDiscovered.length > 0) {
    recordPolicyFileFingerprints(workspaceRoot, newlyDiscovered);
  }

  checkCache.set(workspaceRoot, { checkedAt: now, verdict });
  return verdict;
}

/**
 * 清掉某个工作区的全部基线（会话 / 工作区被移除时调用）。
 *
 * 不清理会留下永不命中的行；量级很小，但「表里有一堆指向不存在目录的基线」会让
 * 后续排查误以为那些工作区仍在被跟踪。
 */
export function forgetPolicyFileFingerprints(workspaceRoot: string): void {
  sqliteRun('DELETE FROM workspace_policy_fingerprints WHERE workspace_root = ?', [workspaceRoot]);
  checkCache.delete(workspaceRoot);
}

/** 策略文件是否存在于该工作区（用于「是否值得做检测」的短路判断）。 */
export function hasAnyTrackedPolicyFile(workspaceRoot: string): boolean {
  return TRACKED_POLICY_FILES.some((fileName) => existsSync(join(workspaceRoot, fileName)));
}
