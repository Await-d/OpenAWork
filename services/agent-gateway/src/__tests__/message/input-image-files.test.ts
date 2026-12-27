import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageContent } from '@openAwork/shared';
import { closeDb, connectDb, migrate, sqliteRun } from '../../infra/db.js';
import { appendSessionMessageV2 } from '../../message/message-v2-adapter.js';
import { materializeInputImageFiles } from '../../message/input-image-files.js';
import { toModelMessages } from '../../message/message-to-model-messages.js';
import { listMessagesWithParts } from '../../message/message-store-v2.js';
import { unifiedConversationToNativeMessages } from '../../v2-runtime/upstream/native-message-bridge.js';

const previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
const previousXdgDocumentsDir = process.env['XDG_DOCUMENTS_DIR'];

const USER_ID = 'user-input-images';
const BOUND_SESSION = 'session-input-images-bound';
const UNBOUND_SESSION = 'session-input-images-unbound';
const SSH_SESSION = 'session-input-images-ssh';
const BROKEN_SESSION = 'session-input-images-broken';

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

let workspaceRoot = '';
let brokenWorkspaceRoot = '';
let unboundDocumentsRoot = '';

function dataUrl(bytes: Buffer, mediaType = 'image/png'): string {
  return `data:${mediaType};base64,${bytes.toString('base64')}`;
}

function imagePart(imageUrl: string, extra: Record<string, unknown> = {}): MessageContent {
  return { type: 'input_image', imageUrl, ...extra } as MessageContent;
}

function sha256Prefix(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

beforeAll(async () => {
  await closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = ':memory:';
  await connectDb();
  await migrate();

  sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    'input-images@example.test',
    'test',
  ]);

  workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-input-images-'));
  brokenWorkspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-input-images-broken-'));
  unboundDocumentsRoot = mkdtempSync(join(tmpdir(), 'openawork-input-images-docs-'));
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

describe('materializeInputImageFiles', () => {
  it('把多张内联图片按内容寻址落到工作区，并返回可读取的原图路径', () => {
    const content: MessageContent[] = [
      { type: 'text', text: '看看这两张图' },
      imagePart(dataUrl(PNG_BYTES, 'image/png'), { mimeType: 'image/png' }),
      imagePart(dataUrl(JPEG_BYTES, 'image/jpeg'), { mimeType: 'image/jpeg' }),
    ];

    const result = materializeInputImageFiles({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content,
    });

    expect(result).not.toBe(content);
    expect(result?.[0]).toBe(content[0]);

    const png = result?.[1];
    const jpeg = result?.[2];
    expect(png?.type).toBe('input_image');
    expect(jpeg?.type).toBe('input_image');
    if (png?.type !== 'input_image' || jpeg?.type !== 'input_image') return;

    expect(png.filePath).toBe(
      join(workspaceRoot, '.openAwork', 'user-input', `image-${sha256Prefix(PNG_BYTES)}.png`),
    );
    expect(jpeg.filePath).toBe(
      join(workspaceRoot, '.openAwork', 'user-input', `image-${sha256Prefix(JPEG_BYTES)}.jpg`),
    );
    expect(png.filePath).not.toBe(jpeg.filePath);
    expect(readFileSync(png.filePath!, 'base64')).toBe(PNG_BYTES.toString('base64'));
    expect(readFileSync(jpeg.filePath!, 'base64')).toBe(JPEG_BYTES.toString('base64'));
  });

  it('同内容重复落盘幂等（同一路径，覆盖同一文件）', () => {
    const first = materializeInputImageFiles({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content: [imagePart(dataUrl(PNG_BYTES))],
    });
    const second = materializeInputImageFiles({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content: [imagePart(dataUrl(PNG_BYTES))],
    });
    const firstPath = first?.[0]?.type === 'input_image' ? first[0].filePath : undefined;
    const secondPath = second?.[0]?.type === 'input_image' ? second[0].filePath : undefined;
    expect(firstPath).toBe(secondPath);
    expect(existsSync(firstPath!)).toBe(true);
  });

  it('已有 filePath 或 artifactId 的图片不重复落盘', () => {
    const content: MessageContent[] = [
      imagePart(dataUrl(PNG_BYTES), { filePath: '/already/saved.png' }),
      imagePart(dataUrl(PNG_BYTES), { artifactId: 'artifact-1' }),
    ];

    const result = materializeInputImageFiles({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content,
    });

    expect(result).toBe(content);
  });

  it('非内联 / 非法 data URL 的图片原样返回（同一引用）', () => {
    const content: MessageContent[] = [
      imagePart('https://example.test/image.png', { mimeType: 'image/png' }),
      imagePart('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>'),
      imagePart('data:image/png;base64,not-base64'),
      { type: 'text', text: '纯文本' },
    ];

    const result = materializeInputImageFiles({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content,
    });

    expect(result).toBe(content);
  });

  it('undefined / 空内容原样返回', () => {
    expect(
      materializeInputImageFiles({ sessionId: BOUND_SESSION, userId: USER_ID, content: undefined }),
    ).toBeUndefined();
    const empty: MessageContent[] = [];
    expect(
      materializeInputImageFiles({ sessionId: BOUND_SESSION, userId: USER_ID, content: empty }),
    ).toBe(empty);
  });

  it('未绑定工作区的会话回退到默认工作区落盘', () => {
    const content: MessageContent[] = [imagePart(dataUrl(PNG_BYTES))];
    const result = materializeInputImageFiles({
      sessionId: UNBOUND_SESSION,
      userId: USER_ID,
      content,
    });
    const part = result?.[0];
    expect(part?.type).toBe('input_image');
    if (part?.type !== 'input_image') return;
    expect(part.filePath).toBe(
      join(
        unboundDocumentsRoot,
        'OpenAWork',
        '.openAwork',
        'user-input',
        `image-${sha256Prefix(PNG_BYTES)}.png`,
      ),
    );
    expect(existsSync(part.filePath!)).toBe(true);
  });

  it('SSH 远端会话不写本机路径，保持内联图片', () => {
    const content: MessageContent[] = [imagePart(dataUrl(PNG_BYTES))];
    const result = materializeInputImageFiles({
      sessionId: SSH_SESSION,
      userId: USER_ID,
      content,
    });
    expect(result).toBe(content);
  });

  it('写盘失败时回落内联图片（不抛错、不挂 filePath）', () => {
    const content: MessageContent[] = [imagePart(dataUrl(PNG_BYTES))];
    const result = materializeInputImageFiles({
      sessionId: BROKEN_SESSION,
      userId: USER_ID,
      content,
    });
    expect(result).toBe(content);
  });

  it('落库后模型消息仍携带媒体与原图路径提示（含多图）', () => {
    const materialized = materializeInputImageFiles({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      content: [
        { type: 'text', text: '两张图都要' },
        imagePart(dataUrl(PNG_BYTES), { mimeType: 'image/png' }),
        imagePart(dataUrl(JPEG_BYTES, 'image/jpeg'), { mimeType: 'image/jpeg' }),
      ],
    });
    expect(materialized).toBeDefined();

    const persisted = appendSessionMessageV2({
      sessionId: BOUND_SESSION,
      userId: USER_ID,
      role: 'user',
      content: materialized!,
      clientRequestId: 'request-input-images-roundtrip',
    });

    const stored = listMessagesWithParts({ sessionId: BOUND_SESSION, userId: USER_ID }).filter(
      (message) => message.info.id === persisted.id,
    );
    const native = unifiedConversationToNativeMessages(toModelMessages(stored));
    const userMessage = native.find((message) => message.role === 'user');
    expect(userMessage).toBeDefined();

    const pngPath = join(
      workspaceRoot,
      '.openAwork',
      'user-input',
      `image-${sha256Prefix(PNG_BYTES)}.png`,
    );
    const jpegPath = join(
      workspaceRoot,
      '.openAwork',
      'user-input',
      `image-${sha256Prefix(JPEG_BYTES)}.jpg`,
    );
    expect(userMessage?.content).toEqual([
      { type: 'text', text: '两张图都要' },
      { type: 'media', mediaType: 'image/png', data: dataUrl(PNG_BYTES) },
      { type: 'text', text: `[图片原文件已保存到工作区：${pngPath}]` },
      { type: 'media', mediaType: 'image/jpeg', data: dataUrl(JPEG_BYTES, 'image/jpeg') },
      { type: 'text', text: `[图片原文件已保存到工作区：${jpegPath}]` },
    ]);
  });
});
