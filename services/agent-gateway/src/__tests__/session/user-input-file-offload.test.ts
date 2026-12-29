import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageContent } from '@openAwork/shared';
import { closeDb, connectDb, migrate, sqliteRun } from '../../infra/db.js';
import { appendSessionMessageV2 } from '../../message/message-v2-adapter.js';
import { listMessagesWithParts } from '../../message/message-store-v2.js';
import {
  buildUserInputFileIndexText,
  readUserInputFileMeta,
  USER_INPUT_FILE_METADATA_KEY,
} from '@openAwork/shared';
import {
  buildUserInputFileRelativePath,
  buildBoundedUserInputPromptText,
  findUserInputFileMeta,
  maybeOffloadUserInputContent,
  resolveOffloadWorkspaceRoot,
  resolveUserInputFileThresholdChars,
  USER_INPUT_FILE_THRESHOLD_DEFAULT_CHARS,
  USER_INPUT_FILE_THRESHOLD_ENV,
  USER_INPUT_FILE_THRESHOLD_MAX_CHARS,
  USER_INPUT_FILE_THRESHOLD_MIN_CHARS,
  writeUserInputFileToWorkspace,
} from '../../session/user-input-file-offload.js';

const previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
const previousXdgDocumentsDir = process.env['XDG_DOCUMENTS_DIR'];

const USER_ID = 'user-long-input';
const BOUND_SESSION = 'session-long-input-bound';
const UNBOUND_SESSION = 'session-long-input-unbound';
const SSH_SESSION = 'session-long-input-ssh';
const SSH_UNBOUND_SESSION = 'session-long-input-ssh-unbound';
const BROKEN_SESSION = 'session-long-input-broken';

let workspaceRoot = '';
let brokenWorkspaceRoot = '';
let unboundDocumentsRoot = '';

/** 超过默认阈值（8000 字符）的 Markdown 正文：含标题、围栏代码与中文。 */
function buildLongMarkdown(): string {
  const sections: string[] = ['# 需求总览', '', '请帮我分析下面这份日志与代码。', ''];
  for (let index = 1; index <= 60; index += 1) {
    sections.push(`## 第 ${index} 节 · 现象 ${index}`, '');
    sections.push(
      `这是第 ${index} 段的详细描述，包含中文与 English 混排，用来把正文撑到阈值以上。`,
    );
    sections.push('');
    if (index === 3) {
      sections.push('```bash', '# 围栏里的注释不算章节标题', 'echo hello', '```', '');
    }
  }
  return sections.join('\n');
}

const LONG_TEXT = buildLongMarkdown();

function textPart(text: string, extra: Record<string, unknown> = {}): MessageContent {
  return { type: 'text', text, ...extra } as MessageContent;
}

beforeAll(async () => {
  await closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = ':memory:';
  await connectDb();
  await migrate();

  sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    'long-input@example.test',
    'test',
  ]);

  workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-user-input-'));
  brokenWorkspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-user-input-broken-'));
  unboundDocumentsRoot = mkdtempSync(join(tmpdir(), 'openawork-user-input-docs-'));
  // 未绑定会话的默认工作区取 `documentsDir/OpenAWork`（见 resolveUnboundSessionWorkspaceFallback），
  // 用 XDG_DOCUMENTS_DIR 把落盘重定向到临时目录，避免污染真实用户文档目录。
  process.env['XDG_DOCUMENTS_DIR'] = unboundDocumentsRoot;
  // 让 `.openAwork` 变成普通文件：mkdir(`.openAwork/user-input`) 必然失败。
  writeFileSync(join(brokenWorkspaceRoot, '.openAwork'), 'not a directory', 'utf8');

  const insertSession = (id: string, metadata: Record<string, unknown>) => {
    sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
      id,
      USER_ID,
      id,
      JSON.stringify(metadata),
    ]);
  };
  insertSession(BOUND_SESSION, { workingDirectory: workspaceRoot });
  insertSession(UNBOUND_SESSION, {});
  insertSession(SSH_SESSION, { workingDirectory: '/remote/project', sshConnectionId: 'ssh-1' });
  insertSession(SSH_UNBOUND_SESSION, { sshConnectionId: 'ssh-1' });
  insertSession(BROKEN_SESSION, { workingDirectory: brokenWorkspaceRoot });
});

afterAll(async () => {
  await closeDb();
  if (previousDatabasePath === undefined) delete process.env['OPENAWORK_DATABASE_PATH'];
  else process.env['OPENAWORK_DATABASE_PATH'] = previousDatabasePath;
  if (previousXdgDocumentsDir === undefined) delete process.env['XDG_DOCUMENTS_DIR'];
  else process.env['XDG_DOCUMENTS_DIR'] = previousXdgDocumentsDir;
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(brokenWorkspaceRoot, { recursive: true, force: true });
  rmSync(unboundDocumentsRoot, { recursive: true, force: true });
});

beforeEach(() => {
  delete process.env[USER_INPUT_FILE_THRESHOLD_ENV];
});

afterEach(() => {
  delete process.env[USER_INPUT_FILE_THRESHOLD_ENV];
});

describe('resolveUserInputFileThresholdChars', () => {
  it('未配置时使用默认阈值', () => {
    expect(resolveUserInputFileThresholdChars()).toBe(USER_INPUT_FILE_THRESHOLD_DEFAULT_CHARS);
  });

  it('环境变量可覆盖阈值，并夹在 [MIN, MAX] 之间', () => {
    process.env[USER_INPUT_FILE_THRESHOLD_ENV] = '12000';
    expect(resolveUserInputFileThresholdChars()).toBe(12000);

    process.env[USER_INPUT_FILE_THRESHOLD_ENV] = '10';
    expect(resolveUserInputFileThresholdChars()).toBe(USER_INPUT_FILE_THRESHOLD_MIN_CHARS);

    process.env[USER_INPUT_FILE_THRESHOLD_ENV] = '99999999';
    expect(resolveUserInputFileThresholdChars()).toBe(USER_INPUT_FILE_THRESHOLD_MAX_CHARS);
  });

  it('0 / 负数表示关闭，非法值回落默认', () => {
    process.env[USER_INPUT_FILE_THRESHOLD_ENV] = '0';
    expect(resolveUserInputFileThresholdChars()).toBe(0);

    process.env[USER_INPUT_FILE_THRESHOLD_ENV] = '-5';
    expect(resolveUserInputFileThresholdChars()).toBe(0);

    process.env[USER_INPUT_FILE_THRESHOLD_ENV] = 'abc';
    expect(resolveUserInputFileThresholdChars()).toBe(USER_INPUT_FILE_THRESHOLD_DEFAULT_CHARS);
  });
});

describe('writeUserInputFileToWorkspace', () => {
  it('把原文逐字节写进工作区文件并返回索引元数据', () => {
    const meta = writeUserInputFileToWorkspace({ workspaceRoot, text: LONG_TEXT });
    expect(meta).not.toBeNull();
    if (!meta) return;

    expect(meta.path).toBe(buildUserInputFileRelativePath(meta.sha256));
    expect(meta.path).toMatch(/^\.openAwork\/user-input\/user-input-[0-9a-f]{16}\.md$/);
    expect(readFileSync(join(workspaceRoot, meta.path), 'utf8')).toBe(LONG_TEXT);
    expect(meta.chars).toBe(LONG_TEXT.length);
    expect(meta.bytes).toBe(Buffer.byteLength(LONG_TEXT, 'utf8'));
    expect(meta.lines).toBe(LONG_TEXT.split('\n').length);
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(meta.preview.startsWith('# 需求总览')).toBe(true);
    expect(meta.outline[0]).toBe('# 需求总览');
    expect(meta.outline).toContain('## 第 1 节 · 现象 1');
    // 围栏里的 `#` 注释不得进入章节索引。
    expect(meta.outline.some((entry) => entry.includes('围栏里的注释'))).toBe(false);
  });

  it('相同内容落盘到同一路径（内容寻址，幂等）', () => {
    const first = writeUserInputFileToWorkspace({ workspaceRoot, text: LONG_TEXT });
    const second = writeUserInputFileToWorkspace({ workspaceRoot, text: LONG_TEXT });
    expect(first?.path).toBe(second?.path);
  });

  it('目录不可写时返回 null（由调用方回落原文）', () => {
    expect(
      writeUserInputFileToWorkspace({ workspaceRoot: brokenWorkspaceRoot, text: LONG_TEXT }),
    ).toBeNull();
  });
});

describe('resolveOffloadWorkspaceRoot', () => {
  it('已绑定本地工作区的会话返回其路径', () => {
    expect(resolveOffloadWorkspaceRoot(BOUND_SESSION, USER_ID)).toBe(workspaceRoot);
  });

  it('未绑定工作区的会话回退到默认工作区（与工具执行根同口径）', () => {
    expect(resolveOffloadWorkspaceRoot(UNBOUND_SESSION, USER_ID)).toBe(
      join(unboundDocumentsRoot, 'OpenAWork'),
    );
  });

  it('SSH 远端会话（绑定或未绑定）与未知会话返回 null', () => {
    expect(resolveOffloadWorkspaceRoot(SSH_SESSION, USER_ID)).toBeNull();
    expect(resolveOffloadWorkspaceRoot(SSH_UNBOUND_SESSION, USER_ID)).toBeNull();
    expect(resolveOffloadWorkspaceRoot('session-missing', USER_ID)).toBeNull();
  });
});

describe('maybeOffloadUserInputContent', () => {
  it('未达阈值时原样返回（同一引用），不产生文件', () => {
    const content = [textPart('短消息')];
    const result = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content,
      thresholdChars: 100,
    });
    expect(result).toBe(content);
  });

  it('达到阈值时挂上文件索引元数据，part.text 仍是用户原文', () => {
    const content = [textPart(LONG_TEXT)];
    const result = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content,
      thresholdChars: 1000,
    });
    expect(result).not.toBe(content);

    const part = result[0];
    expect(part?.type).toBe('text');
    if (part?.type !== 'text') return;
    expect(part.text).toBe(LONG_TEXT);

    const meta = readUserInputFileMeta(part.metadata);
    expect(meta).not.toBeNull();
    if (!meta) return;
    expect(meta.chars).toBe(LONG_TEXT.length);
    expect(readFileSync(join(workspaceRoot, meta.path), 'utf8')).toBe(LONG_TEXT);
  });

  it('不处理 synthetic part（网关注入的提示词不落盘）', () => {
    const content = [textPart(LONG_TEXT, { synthetic: true }), textPart('短问题')];
    const result = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content,
      thresholdChars: 1000,
    });
    expect(result).toBe(content);
    const first = result[0];
    expect(first?.type === 'text' ? first.metadata : undefined).toBeUndefined();
  });

  it('未绑定工作区的会话也能落盘（默认工作区）', () => {
    const content = [textPart(LONG_TEXT)];
    const result = maybeOffloadUserInputContent({
      sessionId: UNBOUND_SESSION,
      userId: USER_ID,
      content,
      thresholdChars: 1000,
    });
    expect(result).not.toBe(content);
    const part = result[0];
    expect(part?.type).toBe('text');
    if (part?.type !== 'text') return;
    const meta = readUserInputFileMeta(part.metadata);
    expect(meta).not.toBeNull();
    if (!meta) return;
    expect(readFileSync(join(unboundDocumentsRoot, 'OpenAWork', meta.path), 'utf8')).toBe(
      LONG_TEXT,
    );
  });

  it('SSH 远端会话回落原文', () => {
    for (const sessionId of [SSH_SESSION, SSH_UNBOUND_SESSION]) {
      const content = [textPart(LONG_TEXT)];
      const result = maybeOffloadUserInputContent({
        sessionId,
        userId: USER_ID,
        content,
        thresholdChars: 1000,
      });
      expect(result).toBe(content);
    }
  });

  it('写盘失败时回落原文（优化不能变成功能故障）', () => {
    const content = [textPart(LONG_TEXT)];
    const result = maybeOffloadUserInputContent({
      sessionId: BROKEN_SESSION,
      userId: USER_ID,
      content,
      thresholdChars: 1000,
    });
    expect(result).toBe(content);
  });

  it('已挂过元数据的 part 不重复处理（幂等）', () => {
    const first = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content: [textPart(LONG_TEXT)],
      thresholdChars: 1000,
    });
    const second = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content: first,
      thresholdChars: 1000,
    });
    expect(second).toBe(first);
  });

  it('阈值设为 0 时不落盘', () => {
    const content = [textPart(LONG_TEXT)];
    const result = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content,
      thresholdChars: 0,
    });
    expect(result).toBe(content);
    expect(existsSync(join(workspaceRoot, '.openAwork', 'user-input'))).toBe(true);
  });

  it('超过消息内联上限时强制落盘（即使阈值关闭）', () => {
    const content = [textPart(LONG_TEXT)];
    const result = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content,
      thresholdChars: 0,
      maxInlineChars: 100,
    });
    expect(result).not.toBe(content);
    const part = result[0];
    expect(part?.type).toBe('text');
    if (part?.type !== 'text') return;
    expect(part.text).toBe(LONG_TEXT);
    const meta = readUserInputFileMeta(part.metadata);
    expect(meta).not.toBeNull();
    expect(meta?.chars).toBe(LONG_TEXT.length);
  });

  it('阈值高于内联上限时，超限正文仍按超限兜底落盘', () => {
    const shortOverLimit = '超限正文'.repeat(50);
    const content = [textPart(shortOverLimit)];
    const result = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content,
      thresholdChars: 8000,
      maxInlineChars: 100,
    });
    expect(result).not.toBe(content);
    const part = result[0];
    expect(part?.type).toBe('text');
    if (part?.type !== 'text') return;
    expect(readUserInputFileMeta(part.metadata)?.chars).toBe(shortOverLimit.length);
  });
});

describe('buildUserInputFileIndexText', () => {
  it('索引文本包含路径、体量、章节、摘录与读取指引，且逐字节稳定', () => {
    const meta = writeUserInputFileToWorkspace({ workspaceRoot, text: LONG_TEXT });
    expect(meta).not.toBeNull();
    if (!meta) return;

    const text = buildUserInputFileIndexText(meta);
    expect(text).toContain(meta.path);
    expect(text).toContain('字符');
    expect(text).toContain('章节索引');
    expect(text).toContain('## 第 1 节 · 现象 1');
    expect(text).toContain('开头摘录');
    expect(text).toContain('read 工具');
    expect(buildUserInputFileIndexText(meta)).toBe(text);
  });

  it('没有标题时省略章节索引行', () => {
    const text = buildUserInputFileIndexText({
      path: '.openAwork/user-input/user-input-0000000000000000.md',
      chars: 12000,
      bytes: 12000,
      lines: 10,
      sha256: '0'.repeat(64),
      preview: '纯文本开头',
      outline: [],
    });
    expect(text).not.toContain('章节索引');
    expect(text).toContain('开头摘录：纯文本开头');
  });

  it('无 read 工具场景使用不含 read 指引的索引文本', () => {
    const meta = writeUserInputFileToWorkspace({ workspaceRoot, text: LONG_TEXT });
    expect(meta).not.toBeNull();
    if (!meta) return;
    const text = buildUserInputFileIndexText(meta, { readToolAvailable: false });
    expect(text).toContain('[用户长输入已自动转为文件索引]');
    expect(text).toContain(meta.path);
    expect(text).not.toContain('请先用 read 工具');
  });
});

describe('buildBoundedUserInputPromptText', () => {
  it('输出索引 + 有界首尾节选，中间段不进入 prompt', () => {
    const marker = 'MIDDLE_MARKER_123';
    const text = `${'前'.repeat(5000)}${marker}${'后'.repeat(5000)}`;
    const meta = writeUserInputFileToWorkspace({ workspaceRoot, text });
    expect(meta).not.toBeNull();
    if (!meta) return;
    const prompt = buildBoundedUserInputPromptText(meta, text, 2000);
    expect(prompt).toContain('[用户长输入已自动转为文件索引]');
    expect(prompt).toContain(meta.path);
    expect(prompt).toContain('[原文节选');
    expect(prompt).not.toContain(marker);
    expect(prompt.length).toBeLessThan(text.length);
  });

  it('节选预算足够时保留全文', () => {
    const text = '短一点的长文本'.repeat(20);
    const meta = writeUserInputFileToWorkspace({ workspaceRoot, text });
    expect(meta).not.toBeNull();
    if (!meta) return;
    const prompt = buildBoundedUserInputPromptText(meta, text, 1000);
    expect(prompt).toContain('[原文全文');
    expect(prompt).toContain(text);
  });
});

describe('findUserInputFileMeta', () => {
  it('从落盘后的 content 中取回元数据', () => {
    const content = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content: [textPart(LONG_TEXT)],
      thresholdChars: 1000,
    });
    const meta = findUserInputFileMeta(content);
    expect(meta).not.toBeNull();
    expect(meta?.chars).toBe(LONG_TEXT.length);
    expect(findUserInputFileMeta([textPart('短文本')])).toBeNull();
  });
});

describe('落库后 metadata 往返（模型视图据此渲染索引）', () => {
  it('text part 的 userInputFile 元数据随 part_v2 完整保留，正文仍是原文', () => {
    const content = maybeOffloadUserInputContent({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content: [textPart(LONG_TEXT)],
      thresholdChars: 1000,
    });
    const persisted = appendSessionMessageV2({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      role: 'user',
      content,
      clientRequestId: 'request-long-input-1',
    });

    const stored = listMessagesWithParts({ sessionId: BOUND_SESSION, userId: USER_ID }).find(
      (message) => message.info.id === persisted.id,
    );
    const part = stored?.parts.find((candidate) => candidate.type === 'text');
    expect(part?.type).toBe('text');
    if (part?.type !== 'text') return;
    expect(part.text).toBe(LONG_TEXT);
    const meta = readUserInputFileMeta(part.metadata);
    expect(meta).not.toBeNull();
    expect(meta?.chars).toBe(LONG_TEXT.length);
  });
});

describe('readUserInputFileMeta', () => {
  it('缺少或损坏字段一律返回 null（调用方回落原文）', () => {
    expect(readUserInputFileMeta(undefined)).toBeNull();
    expect(readUserInputFileMeta({})).toBeNull();
    expect(readUserInputFileMeta({ [USER_INPUT_FILE_METADATA_KEY]: 'oops' })).toBeNull();
    expect(readUserInputFileMeta({ [USER_INPUT_FILE_METADATA_KEY]: { path: '' } })).toBeNull();
    expect(
      readUserInputFileMeta({
        [USER_INPUT_FILE_METADATA_KEY]: {
          path: '.openAwork/user-input/x.md',
          chars: 'many',
          bytes: 1,
          lines: 1,
          sha256: 'abc',
          preview: '',
          outline: [],
        },
      }),
    ).toBeNull();
    expect(
      readUserInputFileMeta({
        [USER_INPUT_FILE_METADATA_KEY]: {
          path: '.openAwork/user-input/x.md',
          chars: 1,
          bytes: 1,
          lines: 1,
          sha256: 'abc',
          preview: '',
          outline: [1],
        },
      }),
    ).toBeNull();
  });
});
