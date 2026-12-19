import { describe, expect, it } from 'vitest';
import { formatFilePatternsForEditing, parseFilePatternsInput } from './workspace-settings';

describe('parseFilePatternsInput', () => {
  it('接受换行与逗号分隔，trim、去重、丢弃空项并保持顺序', () => {
    const input = ' node_modules ,  dist\n\n  .env  ,node_modules\r\nbuild, ,.env ';
    expect(parseFilePatternsInput(input)).toEqual(['node_modules', 'dist', '.env', 'build']);
  });

  it('空输入或只有分隔符 / 空白时得到空数组', () => {
    expect(parseFilePatternsInput('')).toEqual([]);
    expect(parseFilePatternsInput(' , \n ,, \r\n ')).toEqual([]);
  });

  it('保留模式内部空格与 glob 字符', () => {
    expect(parseFilePatternsInput('src/**/*.test.ts\n **/*.log , foo bar ')).toEqual([
      'src/**/*.test.ts',
      '**/*.log',
      'foo bar',
    ]);
  });
});

describe('formatFilePatternsForEditing', () => {
  it('每行一条规则', () => {
    expect(formatFilePatternsForEditing(['node_modules', 'dist'])).toBe('node_modules\ndist');
    expect(formatFilePatternsForEditing([])).toBe('');
  });
});
