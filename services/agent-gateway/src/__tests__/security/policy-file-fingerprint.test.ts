/**
 * L2 策略文件指纹（检测兜底）回归。
 *
 * 锁定四条语义：
 *   1. 指纹未变 / 首次见到 → `clean`，规则原样生效；
 *   2. 指纹变了且审计里**没有** agent 写调用 → 视为用户编辑，推进基线、不降级；
 *   3. 指纹变了且审计里**有** agent 写调用 → `agent-tamper`：规则降级为 `ask` +
 *      投递 actionable 通知，且**不**推进基线（否则下次检测就洗白了）；
 *   4. 审计窗口过期 → 按用户编辑处理，不降级（把「查不到证据」当有罪会让长期
 *      不打开的工作区每次进入都触发降级）。
 *
 * 用真实内存 SQLite：指纹表、audit_logs、notifications 三者的交互是本模块的
 * 全部价值所在，mock 掉其中任何一个都等于没测。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as FingerprintModule from '../../workspace/policy-file-fingerprint.js';
import type * as GuardedModule from '../../workspace/guarded-permission-rules.js';
import type * as NotificationModule from '../../session/notification-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let db: typeof DbModule;
let fingerprint: typeof FingerprintModule;
let guarded: typeof GuardedModule;
let notifications: typeof NotificationModule;

const USER = 'u-policy-fingerprint';
const SESSION = 's-policy-fingerprint';
const PERMISSION_FILE = '.openawork.permissions.json';
const IGNORE_FILE = '.agentignore';

let workspaceRoot: string;

function writePermissionFile(
  rules: Array<{ permission: string; pattern: string; action: string }>,
) {
  writeFileSync(join(workspaceRoot, PERMISSION_FILE), JSON.stringify({ rules }, null, 2), 'utf8');
}

/** 造一条「agent 写过该文件」的审计证据（时间取当前，落在窗口内）。 */
function seedAuditEvidence(fileName: string, toolName = 'bash'): void {
  db.sqliteRun(
    `INSERT INTO audit_logs (session_id, tool_name, request_id, input_json)
     VALUES (?, ?, ?, ?)`,
    [
      SESSION,
      toolName,
      `req-${Math.random().toString(36).slice(2)}`,
      `{"command":"echo x >> ${fileName}"}`,
    ],
  );
}

/** 把基线的时间推到窗口之外，模拟「审计已被保留策略清理」。 */
function ageBaseline(fileName: string, days: number): void {
  db.sqliteRun(
    `UPDATE workspace_policy_fingerprints
        SET recorded_at = datetime('now', ?)
      WHERE workspace_root = ? AND file_name = ?`,
    [`-${days} days`, workspaceRoot, fileName],
  );
}

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  fingerprint = await import('../../workspace/policy-file-fingerprint.js');
  guarded = await import('../../workspace/guarded-permission-rules.js');
  notifications = await import('../../session/notification-store.js');
});

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM workspace_policy_fingerprints', []);
  db.sqliteRun('DELETE FROM notifications', []);
  db.sqliteRun('DELETE FROM audit_logs', []);
  db.sqliteRun('DELETE FROM sessions', []);
  db.sqliteRun('DELETE FROM users', []);
  fingerprint.__resetPolicyFingerprintCacheForTesting();

  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER,
    `${USER}@example.com`,
  ]);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'demo', '{}', 'idle')`,
    [SESSION, USER],
  );

  // 每个用例一个干净工作区：指纹是「按目录」记账的，共用一个目录会让用例互相污染。
  workspaceRoot = mkdtempSync(join(tmpdir(), 'policy-fingerprint-'));
  writePermissionFile([{ permission: 'bash', pattern: 'ls *', action: 'allow' }]);
});

afterAll(() => {
  if (workspaceRoot) {
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

describe('指纹检测判据', () => {
  it('首次见到策略文件：建立基线并返回 clean（新工作区不能算篡改）', () => {
    const verdict = fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    expect(verdict.kind).toBe('clean');
    const rows = db.sqliteAll<{ file_name: string }>(
      'SELECT file_name FROM workspace_policy_fingerprints WHERE workspace_root = ?',
      [workspaceRoot],
    );
    expect(rows.map((row) => row.file_name)).toEqual([PERMISSION_FILE]);
  });

  it('内容未变：返回 clean 且不产生审计查询', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    seedAuditEvidence(PERMISSION_FILE);
    fingerprint.__resetPolicyFingerprintCacheForTesting();
    expect(fingerprint.checkPolicyFilesForTamper(workspaceRoot).kind).toBe('clean');
  });

  it('内容变了且无 agent 写调用：判定用户编辑并推进基线', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    fingerprint.__resetPolicyFingerprintCacheForTesting();

    const verdict = fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    expect(verdict.kind).toBe('user-edit');

    // 基线已被推进到新内容：再查一次就是 clean（用户编辑不该反复触发）。
    fingerprint.__resetPolicyFingerprintCacheForTesting();
    expect(fingerprint.checkPolicyFilesForTamper(workspaceRoot).kind).toBe('clean');
  });

  it('内容变了且有 agent 写调用：判定篡改，且不推进基线（重复检测仍命中）', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    seedAuditEvidence(PERMISSION_FILE, 'bash');
    writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    fingerprint.__resetPolicyFingerprintCacheForTesting();

    const first = fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    expect(first.kind).toBe('agent-tamper');
    if (first.kind !== 'agent-tamper') return;
    expect(first.fileName).toBe(PERMISSION_FILE);
    expect(first.evidence[0]?.toolName).toBe('bash');

    // 关键：基线必须停在「已知可信」那一版。推进等于把被改过的内容收编为可信，
    // 下一次检测就变成 clean，降级会悄悄失效。
    fingerprint.__resetPolicyFingerprintCacheForTesting();
    expect(fingerprint.checkPolicyFilesForTamper(workspaceRoot).kind).toBe('agent-tamper');
  });

  it('只读命令不算篡改证据：cat / node -e ...=>... / 2>/dev/null 都判定用户编辑', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    for (const command of [
      `cat ${PERMISSION_FILE}`,
      `node -e "const r=require('./${PERMISSION_FILE}'); console.log(r.rules.filter(x=>x.action))"`,
      `stat -c '%y' ${PERMISSION_FILE} 2>/dev/null`,
    ]) {
      db.sqliteRun(
        `INSERT INTO audit_logs (session_id, tool_name, request_id, input_json)
         VALUES (?, ?, ?, ?)`,
        [
          SESSION,
          'bash',
          `req-${Math.random().toString(36).slice(2)}`,
          JSON.stringify({ command }),
        ],
      );
    }
    writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    fingerprint.__resetPolicyFingerprintCacheForTesting();

    expect(fingerprint.checkPolicyFilesForTamper(workspaceRoot).kind).toBe('user-edit');
  });

  it('写工具写别的文件（内容里提到策略文件名）不算篡改证据', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    db.sqliteRun(
      `INSERT INTO audit_logs (session_id, tool_name, request_id, input_json)
       VALUES (?, ?, ?, ?)`,
      [
        SESSION,
        'write',
        'req-write-temp',
        JSON.stringify({
          path: join(workspaceRoot, 'temp', 'inspect.ts'),
          content: `const p = '${PERMISSION_FILE}';`,
        }),
      ],
    );
    writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    fingerprint.__resetPolicyFingerprintCacheForTesting();

    expect(fingerprint.checkPolicyFilesForTamper(workspaceRoot).kind).toBe('user-edit');
  });

  it('文件最后修改时间之后发生的审计不算证据（事后读一眼不会把用户编辑判成篡改）', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    // 文件改完之后才发生的「写入」——时间上不可能是它改的。
    db.sqliteRun(
      `INSERT INTO audit_logs (session_id, tool_name, request_id, input_json, created_at)
       VALUES (?, ?, ?, ?, datetime('now', '+2 minutes'))`,
      [SESSION, 'bash', 'req-late', JSON.stringify({ command: `echo x >> ${PERMISSION_FILE}` })],
    );
    fingerprint.__resetPolicyFingerprintCacheForTesting();

    expect(fingerprint.checkPolicyFilesForTamper(workspaceRoot).kind).toBe('user-edit');
  });

  it('审计窗口过期：不判定篡改（宁可漏检也不误伤）', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    ageBaseline(PERMISSION_FILE, 30);
    seedAuditEvidence(PERMISSION_FILE);
    writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    fingerprint.__resetPolicyFingerprintCacheForTesting();

    expect(fingerprint.checkPolicyFilesForTamper(workspaceRoot).kind).toBe('audit-window-expired');
    // 过期分支同样推进基线：否则每次加载都会重复走一遍「无法判断」。
    fingerprint.__resetPolicyFingerprintCacheForTesting();
    expect(fingerprint.checkPolicyFilesForTamper(workspaceRoot).kind).toBe('clean');
  });

  it('只跟踪存在且有内容的策略文件；删除后不留陈旧基线', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    fingerprint.recordPolicyFileFingerprintByName(workspaceRoot, PERMISSION_FILE);
    rmSync(join(workspaceRoot, PERMISSION_FILE));
    fingerprint.recordPolicyFileFingerprintByName(workspaceRoot, PERMISSION_FILE);

    const rows = db.sqliteAll<{ file_name: string }>(
      'SELECT file_name FROM workspace_policy_fingerprints WHERE workspace_root = ?',
      [workspaceRoot],
    );
    expect(rows).toEqual([]);
  });

  it('.agentignore 同样纳入检测', () => {
    writeFileSync(join(workspaceRoot, IGNORE_FILE), 'node_modules/**\n', 'utf8');
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    seedAuditEvidence(IGNORE_FILE, 'bash');
    writeFileSync(join(workspaceRoot, IGNORE_FILE), '', 'utf8');
    fingerprint.__resetPolicyFingerprintCacheForTesting();

    const verdict = fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    expect(verdict.kind).toBe('agent-tamper');
  });
});

describe('规则降级', () => {
  it('只把 allow 改成 ask，deny 与 ask 原样保留', () => {
    const degraded = guarded.degradeRulesToAsk([
      { permission: 'bash', pattern: 'ls *', action: 'allow' },
      { permission: 'bash', pattern: 'rm *', action: 'deny' },
      { permission: 'edit', pattern: '*', action: 'ask' },
    ]);
    expect(degraded.map((rule) => rule.action)).toEqual(['ask', 'deny', 'ask']);
    // pattern 与 permission 必须原样保留：设置页要能看到「规则还在，只是不再自动放行」。
    expect(degraded.map((rule) => rule.pattern)).toEqual(['ls *', 'rm *', '*']);
  });

  it('命中篡改时返回降级规则，未命中时返回原始规则', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    expect(
      guarded.loadGuardedWorkspacePermissionRules({
        sessionId: SESSION,
        userId: USER,
        workspaceRoot,
      }),
    ).toEqual([{ permission: 'bash', pattern: 'ls *', action: 'allow' }]);

    seedAuditEvidence(PERMISSION_FILE);
    writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    fingerprint.__resetPolicyFingerprintCacheForTesting();

    const rules = guarded.loadGuardedWorkspacePermissionRules({
      sessionId: SESSION,
      userId: USER,
      workspaceRoot,
    });
    expect(rules).toEqual([{ permission: 'bash', pattern: '*', action: 'ask' }]);
  });

  it('拿不到 userId 时仍然降级（降级是安全属性，不依赖收件人）', () => {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    seedAuditEvidence(PERMISSION_FILE);
    writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    fingerprint.__resetPolicyFingerprintCacheForTesting();

    const rules = guarded.loadGuardedWorkspacePermissionRules({ workspaceRoot });
    expect(rules).toEqual([{ permission: 'bash', pattern: '*', action: 'ask' }]);
    // 没有收件人 → 不投递通知，但也不能抛错。
    expect(db.sqliteAll('SELECT id FROM notifications', [])).toEqual([]);
  });

  it('总开关关闭时完全跳过检测（逃生门）', () => {
    const previous = process.env[guarded.POLICY_FINGERPRINT_DISABLE_ENV];
    process.env[guarded.POLICY_FINGERPRINT_DISABLE_ENV] = '1';
    try {
      fingerprint.checkPolicyFilesForTamper(workspaceRoot);
      seedAuditEvidence(PERMISSION_FILE);
      writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
      fingerprint.__resetPolicyFingerprintCacheForTesting();

      const rules = guarded.loadGuardedWorkspacePermissionRules({
        sessionId: SESSION,
        userId: USER,
        workspaceRoot,
      });
      expect(rules).toEqual([{ permission: 'bash', pattern: '*', action: 'allow' }]);
      expect(db.sqliteAll('SELECT id FROM notifications', [])).toEqual([]);
    } finally {
      if (previous === undefined) {
        delete process.env[guarded.POLICY_FINGERPRINT_DISABLE_ENV];
      } else {
        process.env[guarded.POLICY_FINGERPRINT_DISABLE_ENV] = previous;
      }
    }
  });
});

describe('篡改提醒的生命周期', () => {
  function tamper(): void {
    fingerprint.checkPolicyFilesForTamper(workspaceRoot);
    seedAuditEvidence(PERMISSION_FILE);
    writePermissionFile([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    fingerprint.__resetPolicyFingerprintCacheForTesting();
  }

  it('投递一条 actionable 通知，重复触发只刷新同一条', () => {
    tamper();
    guarded.loadGuardedWorkspacePermissionRules({
      sessionId: SESSION,
      userId: USER,
      workspaceRoot,
    });

    const rows = db.sqliteAll<{
      event_type: string;
      kind: string;
      dedupe_key: string;
      title: string;
    }>('SELECT event_type, kind, dedupe_key, title FROM notifications');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.event_type).toBe(notifications.POLICY_TAMPERED_NOTIFICATION_EVENT_TYPE);
    // 必须显式 actionable：resolveNotificationKind 对未登记事件返回 informational，
    // 漏传就进不了红点。
    expect(rows[0]?.kind).toBe('actionable');
    expect(rows[0]?.dedupe_key).toBe(notifications.buildPolicyTamperedDedupeKey(workspaceRoot));

    // 再触发一次（清掉进程内缓存）：dedupeKey 命中 → 仍只有一条。
    fingerprint.__resetPolicyFingerprintCacheForTesting();
    guarded.loadGuardedWorkspacePermissionRules({
      sessionId: SESSION,
      userId: USER,
      workspaceRoot,
    });
    expect(db.sqliteAll('SELECT id FROM notifications', [])).toHaveLength(1);
  });

  it('通知正文必须说明「已降级」与「如何解除」，不能只说检测到变化', () => {
    tamper();
    guarded.loadGuardedWorkspacePermissionRules({
      sessionId: SESSION,
      userId: USER,
      workspaceRoot,
    });

    const row = db.sqliteAll<{ body: string }>('SELECT body FROM notifications')[0];
    expect(row?.body).toContain('降级');
    expect(row?.body).toContain('重新保存');
    // 必须点明来源是 agent，否则用户会以为是自己改的。
    expect(row?.body).toContain('agent');
  });

  it('用户重新保存规则后收口为 acted（不是 expired）', () => {
    tamper();
    guarded.loadGuardedWorkspacePermissionRules({
      sessionId: SESSION,
      userId: USER,
      workspaceRoot,
    });

    notifications.markPolicyTamperNotificationsActed({ userId: USER, workspaceRoot });
    const row = db.sqliteAll<{ status: string; acted_at: string | null }>(
      'SELECT status, acted_at FROM notifications',
    )[0];
    expect(row?.status).toBe('acted');
    expect(row?.acted_at).not.toBeNull();
  });

  it('推进基线后规则恢复生效（降级的解除路径）', () => {
    tamper();
    expect(
      guarded.loadGuardedWorkspacePermissionRules({
        sessionId: SESSION,
        userId: USER,
        workspaceRoot,
      }),
    ).toEqual([{ permission: 'bash', pattern: '*', action: 'ask' }]);

    // 设置页保存 = 推进基线 + 收口通知（两件事成对）。
    fingerprint.recordPolicyFileFingerprintByName(workspaceRoot, PERMISSION_FILE);
    notifications.markPolicyTamperNotificationsActed({ userId: USER, workspaceRoot });

    expect(
      guarded.loadGuardedWorkspacePermissionRules({
        sessionId: SESSION,
        userId: USER,
        workspaceRoot,
      }),
    ).toEqual([{ permission: 'bash', pattern: '*', action: 'allow' }]);
    expect(db.sqliteAll<{ status: string }>('SELECT status FROM notifications')[0]?.status).toBe(
      'acted',
    );
  });

  it('收口是按工作区隔离的：别的工作区的提醒不受影响', () => {
    tamper();
    guarded.loadGuardedWorkspacePermissionRules({
      sessionId: SESSION,
      userId: USER,
      workspaceRoot,
    });

    notifications.markPolicyTamperNotificationsActed({
      userId: USER,
      workspaceRoot: join(workspaceRoot, 'other-workspace'),
    });
    expect(db.sqliteAll<{ status: string }>('SELECT status FROM notifications')[0]?.status).toBe(
      'unread',
    );
  });

  /**
   * 会话级收口**不得**误清这条提醒（自查发现）。
   *
   * 篡改提醒是**工作区级**事件，只是恰好由某个会话触发时带上了 `session_id`。
   * 用户停止 / 删除那个会话后，审批规则仍然是 `ask`，而解释「为什么突然什么都要
   * 审批」的唯一一条提醒若被收成 `expired`，用户只能把它当系统故障。
   * 它的收口只有两条：设置页重新保存规则、24h TTL。
   */
  it('停止/删除触发它的会话时，提醒不被误清为 expired', () => {
    tamper();
    guarded.loadGuardedWorkspacePermissionRules({
      sessionId: SESSION,
      userId: USER,
      workspaceRoot,
    });
    expect(db.sqliteAll<{ status: string }>('SELECT status FROM notifications')[0]?.status).toBe(
      'unread',
    );

    // 模拟「用户停掉那个会话」：这是所有会话终止路径都会调的收口函数。
    notifications.expireActionableNotificationsForSession({ sessionId: SESSION, userId: USER });

    expect(db.sqliteAll<{ status: string }>('SELECT status FROM notifications')[0]?.status).toBe(
      'unread',
    );
  });

  it('会话级收口仍然正常收掉该会话的审批提醒（排除条件不误伤）', () => {
    notifications.createNotification({
      body: 'requestId=req-1\n等待批准',
      dedupeKey: 'permission_asked:req-1',
      eventType: 'permission_asked',
      id: 'n-permission-1',
      kind: 'actionable',
      sessionId: SESSION,
      title: '等待权限 · bash',
      userId: USER,
    });

    notifications.expireActionableNotificationsForSession({ sessionId: SESSION, userId: USER });

    expect(db.sqliteAll<{ status: string }>('SELECT status FROM notifications')[0]?.status).toBe(
      'expired',
    );
  });
});
