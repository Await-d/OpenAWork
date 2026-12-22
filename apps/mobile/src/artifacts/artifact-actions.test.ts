import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_CONTENT_MAX_LENGTH,
  ARTIFACT_TITLE_MAX_LENGTH,
  ARTIFACT_VERSION_PREVIEW_MAX_CHARS,
  buildArtifactEditDraft,
  describeArtifactActionError,
  extractArtifactVersions,
  formatArtifactActor,
  formatArtifactVersionLabel,
  formatArtifactVersionTime,
  normalizeArtifactVersion,
  validateArtifactEditForm,
} from './artifact-actions';

function withStatus(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

describe('validateArtifactEditForm', () => {
  it('合法表单 trim 标题并保留原始内容', () => {
    expect(validateArtifactEditForm({ title: '  标题  ', content: ' 正文 ' })).toEqual({
      ok: true,
      errors: {},
      normalized: { title: '标题', content: ' 正文 ' },
    });
  });

  it('空标题校验失败', () => {
    const result = validateArtifactEditForm({ title: '   ', content: '' });
    expect(result.ok).toBe(false);
    expect(result.errors.title).toBe('请输入产物标题');
  });

  it('标题超过 200 字符校验失败', () => {
    const result = validateArtifactEditForm({
      title: 'a'.repeat(ARTIFACT_TITLE_MAX_LENGTH + 1),
      content: '',
    });
    expect(result.ok).toBe(false);
    expect(result.errors.title).toContain(String(ARTIFACT_TITLE_MAX_LENGTH));
    expect(result.errors.content).toBeUndefined();
  });

  it('内容超过 500000 字符校验失败，允许空内容', () => {
    const result = validateArtifactEditForm({
      title: 'ok',
      content: 'x'.repeat(ARTIFACT_CONTENT_MAX_LENGTH + 1),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.content).toContain(String(ARTIFACT_CONTENT_MAX_LENGTH));
    expect(validateArtifactEditForm({ title: 'ok', content: '' }).ok).toBe(true);
  });
});

describe('buildArtifactEditDraft', () => {
  it('从产物记录提取标题与内容', () => {
    expect(buildArtifactEditDraft({ title: '标题', content: 'hello' })).toEqual({
      title: '标题',
      content: 'hello',
    });
    expect(buildArtifactEditDraft({ name: 'name', content: '' })).toEqual({
      title: 'name',
      content: '',
    });
  });

  it('缺标题时使用 fallbackTitle，内容非字符串返回 null', () => {
    expect(buildArtifactEditDraft({ content: 'x' }, { fallbackTitle: '回退标题' })).toEqual({
      title: '回退标题',
      content: 'x',
    });
    expect(buildArtifactEditDraft({ title: '标题' })).toBeNull();
    expect(buildArtifactEditDraft(null)).toBeNull();
  });
});

describe('formatArtifactVersionLabel / formatArtifactActor', () => {
  it('版本号合法用 vN，否则用 id 前缀', () => {
    expect(formatArtifactVersionLabel(3, 'abcdef123456')).toBe('v3');
    expect(formatArtifactVersionLabel(null, 'abcdef123456')).toBe('版本 abcdef12');
    expect(formatArtifactVersionLabel(null, '')).toBe('历史版本');
  });

  it('演员标签映射并回退到原始值', () => {
    expect(formatArtifactActor('user')).toBe('用户');
    expect(formatArtifactActor('agent')).toBe('智能体');
    expect(formatArtifactActor('system')).toBe('系统');
    expect(formatArtifactActor('bot')).toBe('bot');
    expect(formatArtifactActor(null)).toBe('未知');
  });
});

describe('formatArtifactVersionTime', () => {
  const now = new Date(2026, 5, 10, 12, 0, 0).getTime();

  it('按相对时间展示', () => {
    expect(formatArtifactVersionTime(now - 30_000, now)).toBe('刚刚');
    expect(formatArtifactVersionTime(now - 5 * 60_000, now)).toBe('5 分钟前');
    expect(formatArtifactVersionTime(now - 2 * 3_600_000, now)).toBe('2 小时前');
    expect(formatArtifactVersionTime(now - 3 * 86_400_000, now)).toBe('3 天前');
  });

  it('超过 7 天展示本地日期时间，并解析 ISO 字符串', () => {
    const old = new Date(2026, 0, 2, 3, 4).getTime();
    expect(formatArtifactVersionTime(old, now)).toBe('2026-01-02 03:04');
    expect(formatArtifactVersionTime(new Date(old).toISOString(), now)).toBe('2026-01-02 03:04');
  });

  it('缺失或非法时间返回占位符', () => {
    expect(formatArtifactVersionTime(null, now)).toBe('—');
    expect(formatArtifactVersionTime('not-a-date', now)).toBe('—');
    expect(formatArtifactVersionTime(0, now)).toBe('—');
  });
});

describe('normalizeArtifactVersion', () => {
  it('归一化版本字段并截断内容预览', () => {
    const content = 'x'.repeat(ARTIFACT_VERSION_PREVIEW_MAX_CHARS + 50);
    const item = normalizeArtifactVersion(
      {
        id: 'v-1',
        versionNumber: 2,
        content,
        createdBy: 'agent',
        createdByNote: 'auto',
        createdAt: '2026-01-02T03:04:05Z',
      },
      { fallbackTitle: '产物标题' },
    );
    expect(item).toEqual({
      id: 'v-1',
      label: 'v2',
      versionNumber: 2,
      title: '产物标题',
      contentPreview: `${'x'.repeat(ARTIFACT_VERSION_PREVIEW_MAX_CHARS)}…`,
      createdAt: Date.parse('2026-01-02T03:04:05Z'),
      createdBy: 'agent',
      createdByNote: 'auto',
    });
  });

  it('内容未超长不加省略号，缺少 id 返回 null', () => {
    expect(normalizeArtifactVersion({ id: 'v-1', content: 'short' })?.contentPreview).toBe('short');
    expect(normalizeArtifactVersion({ content: 'no-id' })).toBeNull();
  });
});

describe('extractArtifactVersions', () => {
  it('读取当前版本号并按版本号倒序排列，忽略脏条目', () => {
    const snapshot = extractArtifactVersions(
      {
        artifact: { id: 'a-1', version: 3 },
        versions: [
          { id: 'v1', versionNumber: 1, content: 'one', createdAt: 1 },
          null,
          { id: 'v3', versionNumber: 3, content: 'three', createdAt: 3 },
          { id: 'v2', versionNumber: 2, content: 'two', createdAt: 2 },
          { versionNumber: 9, content: 'missing-id' },
        ],
      },
      { fallbackTitle: '标题' },
    );
    expect(snapshot.currentVersion).toBe(3);
    expect(snapshot.items.map((item) => item.id)).toEqual(['v3', 'v2', 'v1']);
    expect(snapshot.items[0]).toMatchObject({ label: 'v3', title: '标题' });
  });

  it('缺失版本号时按时间倒序，空响应返回空快照', () => {
    const snapshot = extractArtifactVersions({
      versions: [
        { id: 'old', content: 'a', createdAt: 10 },
        { id: 'new', content: 'b', createdAt: 20 },
      ],
    });
    expect(snapshot.currentVersion).toBeNull();
    expect(snapshot.items.map((item) => item.id)).toEqual(['new', 'old']);
    expect(snapshot.items[0]?.versionNumber).toBeNull();
    expect(extractArtifactVersions(null)).toEqual({ currentVersion: null, items: [] });
  });
});

describe('describeArtifactActionError', () => {
  it('404 / 409 保留服务端明确文案', () => {
    expect(describeArtifactActionError(withStatus('目标产物不存在。', 404), '删除附件')).toBe(
      '目标产物不存在。',
    );
    expect(describeArtifactActionError(withStatus('当前状态不允许操作。', 409), '删除附件')).toBe(
      '当前状态不允许操作。',
    );
  });

  it('404 / 409 无文案时给出带动作的明确兜底', () => {
    expect(describeArtifactActionError(withStatus('   ', 404), '删除附件')).toBe(
      '目标产物不存在或已被删除，无法删除附件。',
    );
    expect(describeArtifactActionError({ status: 404 }, '删除附件')).toBe(
      '目标产物不存在或已被删除，无法删除附件。',
    );
    expect(describeArtifactActionError({ status: 409 }, '删除附件')).toBe(
      '当前状态不允许删除附件，请刷新后重试。',
    );
  });

  it('未授权与未知错误回退', () => {
    expect(describeArtifactActionError({ status: 403 }, '更新产物')).toBe(
      '认证失效或无权更新产物。',
    );
    expect(describeArtifactActionError(new Error('网络异常'), '更新产物')).toBe('网络异常');
    expect(describeArtifactActionError(null, '更新产物')).toBe('更新产物失败，请稍后重试。');
  });
});
