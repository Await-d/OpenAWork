/**
 * 团队指令栈在 SSH 远端工作区下不得读取本机同名路径的 git 文件。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as InstructionStackModule from '../../team/team-instruction-stack.js';

let db: typeof DbModule;
let stack: typeof InstructionStackModule;

const USER_ID = 'u-stack-remote';

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  stack = await import('../../team/team-instruction-stack.js');
  db.sqliteRun(
    "INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, 'sr@test', 'x')",
    [USER_ID],
  );
});

afterAll(async () => {
  await db.closeDb();
});

describe('buildTeamInstructionStack · SSH 远端工作区', () => {
  it('workspaceRemote=true 时跳过 architecture.md / .agentdocs 本机文件读取', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oaw-stack-remote-'));
    try {
      mkdirSync(join(root, '.agentdocs'), { recursive: true });
      writeFileSync(join(root, 'architecture.md'), 'LOCAL_ARCH_SHOULD_NOT_LEAK', 'utf8');
      writeFileSync(
        join(root, '.agentdocs', 'project-memory.md'),
        'LOCAL_PROJECT_MEMORY_SHOULD_NOT_LEAK',
        'utf8',
      );
      writeFileSync(
        join(root, '.agentdocs', 'lessons-learned.md'),
        'LOCAL_LESSONS_SHOULD_NOT_LEAK',
        'utf8',
      );

      const remote = await stack.buildTeamInstructionStack({
        userId: USER_ID,
        workspaceRoot: root,
        workspaceRemote: true,
        teamWorkspaceId: null,
        roleLayer: null,
      });
      expect(remote.layers.architectureMd).toBe(false);
      expect(remote.layers.projectMemory).toBe(false);
      expect(remote.layers.lessonsLearned).toBe(false);
      expect(remote.stableBlock).not.toContain('LOCAL_ARCH_SHOULD_NOT_LEAK');
      expect(remote.stableBlock).not.toContain('LOCAL_PROJECT_MEMORY_SHOULD_NOT_LEAK');
      expect(remote.stableBlock).not.toContain('LOCAL_LESSONS_SHOULD_NOT_LEAK');

      const local = await stack.buildTeamInstructionStack({
        userId: USER_ID,
        workspaceRoot: root,
        teamWorkspaceId: null,
        roleLayer: null,
      });
      expect(local.layers.architectureMd).toBe(true);
      expect(local.layers.projectMemory).toBe(true);
      expect(local.layers.lessonsLearned).toBe(true);
      expect(local.stableBlock).toContain('LOCAL_ARCH_SHOULD_NOT_LEAK');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
