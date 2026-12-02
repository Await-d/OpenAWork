import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_PROMPT_BASELINES,
  BUILT_IN_PROMPT_CATALOG,
  BUILT_IN_PROMPT_CATALOG_BY_ID,
  BUILT_IN_ROLE_PROMPT_BASELINES,
} from '../../prompt/built-in-prompt-catalog.js';

describe('built-in prompt catalog', () => {
  it('catalog IDs are unique and every prompt has purpose, source, and content', () => {
    const ids = BUILT_IN_PROMPT_CATALOG.map((prompt) => prompt.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(BUILT_IN_PROMPT_CATALOG.length).toBeGreaterThanOrEqual(12);
    for (const prompt of BUILT_IN_PROMPT_CATALOG_BY_ID.values()) {
      expect(prompt.purpose.trim(), prompt.id).not.toBe('');
      expect(prompt.source.trim(), prompt.id).not.toBe('');
      expect(prompt.content.trim(), prompt.id).not.toBe('');
    }
  });

  it('every catalog entry has a reviewed version and matching content fingerprint', () => {
    const baselines = { ...BUILT_IN_PROMPT_BASELINES, ...BUILT_IN_ROLE_PROMPT_BASELINES };
    expect([...BUILT_IN_PROMPT_CATALOG_BY_ID.keys()].sort()).toEqual(Object.keys(baselines).sort());

    for (const prompt of BUILT_IN_PROMPT_CATALOG_BY_ID.values()) {
      const baseline = baselines[prompt.id];
      expect(baseline, `缺少 ${prompt.id} 的审查基线`).toBeDefined();
      expect(prompt.version, `${prompt.id} 版本未同步`).toBe(baseline?.version);
      expect(prompt.sha256, `${prompt.id} 指纹已变化，需显式更新版本与基线`).toBe(baseline?.sha256);
      expect(prompt.sha256).toBe(createHash('sha256').update(prompt.content, 'utf8').digest('hex'));
    }
  });

  it('all catalog source paths resolve from the gateway src directory', () => {
    for (const prompt of BUILT_IN_PROMPT_CATALOG_BY_ID.values()) {
      const [sourcePath, sourceSymbol] = prompt.source.split('#');
      if (!sourcePath || !sourceSymbol) {
        throw new Error(`${prompt.id} must use the file-path#symbol source format`);
      }
      const sourceUrl = sourcePath.startsWith('packages/resources/')
        ? new URL(`../../../../../${sourcePath}`, import.meta.url)
        : new URL(`../../${sourcePath}`, import.meta.url);
      const sourceText = readFileSync(sourceUrl, 'utf8');

      if (sourceSymbol === 'body' && sourcePath.endsWith('.md')) {
        const lines = sourceText.replace(/\r\n/g, '\n').split('\n');
        const frontmatterEnd =
          lines[0] === '---'
            ? lines.findIndex((line, index) => index > 0 && line.trim() === '---')
            : -1;
        const body =
          frontmatterEnd >= 0
            ? lines
                .slice(frontmatterEnd + 1)
                .join('\n')
                .trim()
            : sourceText.trim();
        expect(prompt.content, prompt.id).toBe(body);
      } else {
        expect(sourceText, prompt.id).toContain(sourceSymbol);
      }
    }
  });

  it('keeps the role catalog unique and checks each resource category is represented', () => {
    const ids = [...BUILT_IN_PROMPT_CATALOG_BY_ID.keys()];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(76);
    expect(ids.filter((id) => id.startsWith('system-agent.'))).toHaveLength(17);
    expect(ids.filter((id) => id.startsWith('resource-agent.'))).toHaveLength(14);
    expect(ids.filter((id) => id.startsWith('channel-soul.'))).toHaveLength(6);
    expect(ids.filter((id) => id.startsWith('team-workflow-role.'))).toHaveLength(5);
    expect(ids.filter((id) => id.startsWith('internal.'))).toHaveLength(18);
  });
});
