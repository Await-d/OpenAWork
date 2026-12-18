import { describe, expect, it } from 'vitest';
import {
  extractSshConnectionId,
  extractWorkingDirectory,
  extractWorkspaceBinding,
  getSessionModeLabels,
  isSourceManagedSessionMetadata,
} from './session-metadata.js';

describe('extractSshConnectionId — SSH 工作区绑定', () => {
  it('解析出会话绑定的 SSH 连接 id', () => {
    expect(
      extractSshConnectionId(JSON.stringify({ sshConnectionId: 'ssh-1', workingDirectory: '/r' })),
    ).toBe('ssh-1');
  });

  it('本地会话 / 非法值回落 null', () => {
    expect(extractSshConnectionId(JSON.stringify({ workingDirectory: '/repo' }))).toBeNull();
    expect(extractSshConnectionId(JSON.stringify({ sshConnectionId: '   ' }))).toBeNull();
    expect(extractSshConnectionId(undefined)).toBeNull();
  });
});

describe('extractWorkspaceBinding — worktree 会话绑定', () => {
  it('解析 worktree 绑定及其分支 / 仓库根', () => {
    const metadataJson = JSON.stringify({
      workingDirectory: '/ws/wt-1',
      workspace: {
        root: '/ws/wt-1',
        kind: 'worktree',
        repoRoot: '/ws/repo',
        branch: 'feat-x',
      },
    });
    expect(extractWorkspaceBinding(metadataJson)).toEqual({
      root: '/ws/wt-1',
      kind: 'worktree',
      repoRoot: '/ws/repo',
      branch: 'feat-x',
    });
    expect(extractWorkingDirectory(metadataJson)).toBe('/ws/wt-1');
  });

  it('普通目录 / 非法绑定返回 null，旧会话仍可读 workingDirectory', () => {
    expect(extractWorkspaceBinding(JSON.stringify({ workingDirectory: '/ws/repo' }))).toBeNull();
    expect(
      extractWorkspaceBinding(JSON.stringify({ workspace: { root: '/ws', kind: 'bad' } })),
    ).toBeNull();
    expect(extractWorkingDirectory(JSON.stringify({ workingDirectory: '/ws/repo' }))).toBe(
      '/ws/repo',
    );
  });
});

describe('会话来源（渠道 / 定时任务）', () => {
  it('渠道 / 定时任务判为来源托管，普通会话不是', () => {
    expect(
      isSourceManagedSessionMetadata(
        JSON.stringify({ source: 'channel', channel: { type: 'qq' } }),
      ),
    ).toBe(true);
    expect(isSourceManagedSessionMetadata(JSON.stringify({ source: 'cron' }))).toBe(true);
    expect(isSourceManagedSessionMetadata(JSON.stringify({ source: 'desktop' }))).toBe(false);
    expect(isSourceManagedSessionMetadata(JSON.stringify({ dialogueMode: 'coding' }))).toBe(false);
    expect(isSourceManagedSessionMetadata(undefined)).toBe(false);
  });
});

describe('getSessionModeLabels — 审批方式档位标签', () => {
  it('ask 档不追加任何审批标签', () => {
    expect(getSessionModeLabels(JSON.stringify({ dialogueMode: 'coding' }))).toEqual(['编程']);
    expect(
      getSessionModeLabels(JSON.stringify({ dialogueMode: 'coding', permissionMode: 'ask' })),
    ).toEqual(['编程']);
  });

  it('auto-edit 档追加「编辑自动」标签', () => {
    expect(
      getSessionModeLabels(JSON.stringify({ dialogueMode: 'coding', permissionMode: 'auto-edit' })),
    ).toEqual(['编程', '编辑自动']);
  });

  it('yolo 档保留既有 YOLO 标签（规范字段与旧布尔都可识别）', () => {
    expect(
      getSessionModeLabels(JSON.stringify({ dialogueMode: 'coding', permissionMode: 'yolo' })),
    ).toEqual(['编程', 'YOLO']);
    // 旧数据只有 yoloMode 布尔：按档位回退推导为 yolo。
    expect(
      getSessionModeLabels(JSON.stringify({ dialogueMode: 'coding', yoloMode: true })),
    ).toEqual(['编程', 'YOLO']);
  });
});

describe('getSessionModeLabels — 标签范围选项', () => {
  it('关闭对话模式标签后不再输出模式文案', () => {
    expect(
      getSessionModeLabels(JSON.stringify({ dialogueMode: 'coding' }), {
        includeDialogueMode: false,
      }),
    ).toEqual([]);
  });

  it('会话列表过滤模式下仅保留审批档位标签', () => {
    const metadataJson = JSON.stringify({
      dialogueMode: 'programmer',
      permissionMode: 'yolo',
      modelId: 'deepseek-chat',
    });

    expect(
      getSessionModeLabels(metadataJson, {
        includeDialogueMode: false,
        includeModel: false,
      }),
    ).toEqual(['YOLO']);
  });

  it('模型名标签可独立关闭', () => {
    expect(
      getSessionModeLabels(JSON.stringify({ dialogueMode: 'coding', modelId: 'gpt-4o' }), {
        includeModel: false,
      }),
    ).toEqual(['编程']);
  });
});
