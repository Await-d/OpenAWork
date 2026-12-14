import { describe, expect, it } from 'vitest';
import { extractMemoriesFromText } from './extractor.js';

describe('extractMemoriesFromText', () => {
  it('保留长期指令并抽出正文', () => {
    const candidates = extractMemoriesFromText('以后统一用 vim');
    expect(candidates.map((candidate) => candidate.value)).toContain('统一用 vim');
  });

  it('值只取第一行，粘贴的多行内容不会被整段当成一条记忆', () => {
    const candidates = extractMemoriesFromText(
      '记住：以后都用中文\n第二行是粘贴进来的日志\n第三行',
    );
    const values = candidates.map((candidate) => candidate.value);
    expect(values).toContain('以后都用中文');
    expect(values.some((value) => value.includes('第二行'))).toBe(false);
  });

  it('纯符号值被丢弃（不是可执行的信息）', () => {
    expect(extractMemoriesFromText('注意：！！！')).toHaveLength(0);
  });

  it('超长值被丢弃（多半是整段粘贴而非一条记忆）', () => {
    expect(extractMemoriesFromText(`记住：${'长'.repeat(600)}`)).toHaveLength(0);
  });

  it('同一内容重复抽取的 key 稳定（不随上下文漂移）', () => {
    const first = extractMemoriesFromText('以后都用中文');
    const second = extractMemoriesFromText('以后都用中文');
    expect(second.map((candidate) => candidate.key)).toEqual(
      first.map((candidate) => candidate.key),
    );
  });
});
