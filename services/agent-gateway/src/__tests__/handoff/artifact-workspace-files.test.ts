/**
 * 团队产物 → 工作区 `.agentdocs/*.md` 落盘测试。
 *
 * 覆盖：子会话沿父链解析工作目录、写文件、onlyIfMissing 不覆盖手改内容、
 * 启动补写按 (session, phase) 取最新一条。
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as ArtifactWorkspaceFilesModule from '../../handoff/runner/artifact-workspace-files.js';

process.env['DATABASE_URL'] = ':memory:';

let db: typeof DbModule;
let mod: typeof ArtifactWorkspaceFilesModule;

const USER_ID = 'u-artifact-file';
const ROOT_SESSION_ID = 's-root-artifact-file';
const CHILD_SESSION_ID = 's-child-artifact-file';
let workspaceRoot = '';

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  mod = await import('../../handoff/runner/artifact-workspace-files.js');
});

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM artifacts');
  db.sqliteRun('DELETE FROM sessions');
  db.sqliteRun('DELETE FROM users');
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, 'af@test', 'x')", [
    USER_ID,
  ]);
  if (workspaceRoot) {
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
  workspaceRoot = mkdtempSync(join(tmpdir(), 'oaw-artifact-file-'));
  const rootMeta = JSON.stringify({ workingDirectory: workspaceRoot });
  db.sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    ROOT_SESSION_ID,
    USER_ID,
    'root',
    rootMeta,
  ]);
  db.sqliteRun(
    'INSERT INTO sessions (id, user_id, title, metadata_json, team_parent_session_id) VALUES (?, ?, ?, ?, ?)',
    [CHILD_SESSION_ID, USER_ID, 'child', '{}', ROOT_SESSION_ID],
  );
});

describe('artifact-workspace-files', () => {
  it('子会话沿父链解析到工作区根，并写入 .agentdocs/spec.md', () => {
    const filePath = mod.writeTeamArtifactWorkspaceFile({
      sessionId: CHILD_SESSION_ID,
      phase: 'spec',
      content: '# 功能规格：测试',
    });

    expect(filePath).toBe(join(workspaceRoot, '.agentdocs', 'spec.md'));
    expect(existsSync(filePath as string)).toBe(true);
    expect(readFileSync(filePath as string, 'utf8')).toBe('# 功能规格：测试\n');
  });

  it('onlyIfMissing=true 时不覆盖用户手改过的文件', () => {
    const dir = join(workspaceRoot, '.agentdocs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'plan.md');
    writeFileSync(filePath, '用户手改内容\n', 'utf8');

    const written = mod.writeTeamArtifactWorkspaceFile({
      sessionId: CHILD_SESSION_ID,
      phase: 'plan',
      content: '# 自动生成的计划',
      onlyIfMissing: true,
    });

    expect(written).toBe(filePath);
    expect(readFileSync(filePath, 'utf8')).toBe('用户手改内容\n');
  });

  it('未映射的 phase 不落盘', () => {
    const filePath = mod.writeTeamArtifactWorkspaceFile({
      sessionId: CHILD_SESSION_ID,
      phase: 'dispatch',
      content: '内部派发包',
    });
    expect(filePath).toBeNull();
    expect(existsSync(join(workspaceRoot, '.agentdocs'))).toBe(false);
  });

  it('backfill 按 (session, phase) 取最新产物补写缺失文件', () => {
    db.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
       VALUES ('a-old', ?, ?, 'markdown', 'spec', '旧 spec', 1, 'spec')`,
      [CHILD_SESSION_ID, USER_ID],
    );
    db.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase, created_at)
       VALUES ('a-new', ?, ?, 'markdown', 'spec', '新 spec', 1, 'spec', '2999-01-01 00:00:00')`,
      [CHILD_SESSION_ID, USER_ID],
    );
    db.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
       VALUES ('a-tasks', ?, ?, 'markdown', 'tasks', '任务清单', 1, 'tasks')`,
      [CHILD_SESSION_ID, USER_ID],
    );

    const summary = mod.backfillTeamArtifactWorkspaceFiles();

    expect(summary.scanned).toBe(2);
    expect(readFileSync(join(workspaceRoot, '.agentdocs', 'spec.md'), 'utf8')).toBe('新 spec\n');
    expect(readFileSync(join(workspaceRoot, '.agentdocs', 'tasks.md'), 'utf8')).toBe('任务清单\n');
  });

  it('有界补写：limit 截断时只处理最新项并标记 truncated', () => {
    db.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase, created_at)
       VALUES ('a-old', ?, ?, 'markdown', 'spec', '旧 spec', 1, 'spec', '2026-01-01 00:00:00')`,
      [CHILD_SESSION_ID, USER_ID],
    );
    db.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase, created_at)
       VALUES ('a-new', ?, ?, 'markdown', 'tasks', '新 tasks', 1, 'tasks', '2026-01-02 00:00:00')`,
      [CHILD_SESSION_ID, USER_ID],
    );

    const summary = mod.backfillTeamArtifactWorkspaceFiles({ limit: 1 });

    expect(summary).toMatchObject({ scanned: 1, written: 1, truncated: true });
    expect(readFileSync(join(workspaceRoot, '.agentdocs', 'tasks.md'), 'utf8')).toBe('新 tasks\n');
    expect(existsSync(join(workspaceRoot, '.agentdocs', 'spec.md'))).toBe(false);
  });

  it('目标文件是符号链接时拒绝写入且外部文件内容不变', () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'oaw-artifact-outside-file-'));
    try {
      const outsideFile = join(outsideDir, 'spec.md');
      writeFileSync(outsideFile, '外部文件原内容\n', 'utf8');
      const agentDocsDir = join(workspaceRoot, '.agentdocs');
      mkdirSync(agentDocsDir, { recursive: true });
      symlinkSync(outsideFile, join(agentDocsDir, 'spec.md'));

      const result = mod.writeTeamArtifactWorkspaceFile({
        sessionId: CHILD_SESSION_ID,
        phase: 'spec',
        content: '# 不应写入',
      });

      expect(result).toBeNull();
      expect(readFileSync(outsideFile, 'utf8')).toBe('外部文件原内容\n');
    } finally {
      rmSync(outsideDir, { force: true, recursive: true });
    }
  });

  it('.agentdocs 是指向外部的符号链接目录时拒绝写入且外部文件内容不变', () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'oaw-artifact-outside-dir-'));
    try {
      const outsideFile = join(outsideDir, 'plan.md');
      writeFileSync(outsideFile, '外部计划原内容\n', 'utf8');
      symlinkSync(outsideDir, join(workspaceRoot, '.agentdocs'), 'dir');

      const result = mod.writeTeamArtifactWorkspaceFile({
        sessionId: CHILD_SESSION_ID,
        phase: 'plan',
        content: '# 不应写入',
      });

      expect(result).toBeNull();
      expect(readFileSync(outsideFile, 'utf8')).toBe('外部计划原内容\n');
    } finally {
      rmSync(outsideDir, { force: true, recursive: true });
    }
  });

  it('reviewer 按任务落盘 review-report-<taskId>.md，并行任务互不覆盖', () => {
    const first = mod.writeTeamArtifactWorkspaceFile({
      sessionId: CHILD_SESSION_ID,
      phase: 'review_report',
      taskId: 'T001',
      content: 'review T001',
    });
    const second = mod.writeTeamArtifactWorkspaceFile({
      sessionId: CHILD_SESSION_ID,
      phase: 'review_report',
      taskId: 'T002',
      content: 'review T002',
    });

    expect(first).toBe(join(workspaceRoot, '.agentdocs', 'review-report-T001.md'));
    expect(second).toBe(join(workspaceRoot, '.agentdocs', 'review-report-T002.md'));
    expect(readFileSync(first as string, 'utf8')).toBe('review T001\n');
    expect(readFileSync(second as string, 'utf8')).toBe('review T002\n');
  });

  it('review_report 的 taskId 会清洗路径字符；缺省 taskId 保持聚合文件名', () => {
    expect(mod.resolveTeamArtifactFileName('review_report')).toBe('review-report.md');
    expect(mod.resolveTeamArtifactFileName('review_report', { taskId: '../../T001/x' })).toBe(
      'review-report-T001-x.md',
    );
    expect(mod.resolveTeamArtifactFileName('review_report', { taskId: '  ' })).toBe(
      'review-report.md',
    );
  });

  it('backfill 对 reviewer 报告按标题里的 taskId 补写分任务文件', () => {
    db.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
       VALUES ('a-review-t009', ?, ?, 'markdown', 'review-report:T009', 'review T009', 1, 'review_report')`,
      [CHILD_SESSION_ID, USER_ID],
    );
    db.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
       VALUES ('a-review-t010', ?, ?, 'markdown', 'review-report:T010', 'review T010', 1, 'review_report')`,
      [CHILD_SESSION_ID, USER_ID],
    );

    const summary = mod.backfillTeamArtifactWorkspaceFiles();

    expect(summary).toMatchObject({ scanned: 2, written: 2 });
    expect(readFileSync(join(workspaceRoot, '.agentdocs', 'review-report-T009.md'), 'utf8')).toBe(
      'review T009\n',
    );
    expect(readFileSync(join(workspaceRoot, '.agentdocs', 'review-report-T010.md'), 'utf8')).toBe(
      'review T010\n',
    );
    expect(existsSync(join(workspaceRoot, '.agentdocs', 'review-report.md'))).toBe(false);
  });

  it('工作区根目录不存在时直接返回 null 且不重建目录', () => {
    rmSync(workspaceRoot, { recursive: true, force: true });

    const result = mod.writeTeamArtifactWorkspaceFile({
      sessionId: CHILD_SESSION_ID,
      phase: 'spec',
      content: '# 不应写入',
    });

    expect(result).toBeNull();
    expect(existsSync(workspaceRoot)).toBe(false);
    expect(existsSync(join(workspaceRoot, '.agentdocs'))).toBe(false);
  });

  it('工作区目录已被删除时不重新创建目录', () => {
    db.sqliteRun(
      `INSERT INTO artifacts (id, session_id, user_id, type, title, content, version, phase)
       VALUES ('a-missing-ws', ?, ?, 'markdown', 'spec', 'legacy', 1, 'spec')`,
      [CHILD_SESSION_ID, USER_ID],
    );
    rmSync(workspaceRoot, { recursive: true, force: true });

    const summary = mod.backfillTeamArtifactWorkspaceFiles();

    expect(summary).toMatchObject({ scanned: 1, written: 0 });
    expect(existsSync(workspaceRoot)).toBe(false);
    expect(existsSync(join(workspaceRoot, '.agentdocs'))).toBe(false);
  });
});
