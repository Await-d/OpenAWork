import { describe, expect, it } from 'vitest';
import { transformInlineReasoningTags } from './transform-inline-reasoning-tags.js';

describe('transformInlineReasoningTags', () => {
  it('passes through text without reasoning tags', () => {
    const input = 'Hello, **world**.\n\n```ts\nconst x = 1;\n```';
    expect(transformInlineReasoningTags(input)).toBe(input);
  });

  it('rewrites a closed <analysis> block into a thinking fence', () => {
    const input = '<analysis>**字面请求**: do X</analysis>\nbody continues here.';
    const output = transformInlineReasoningTags(input);
    expect(output).toContain('````thinking\n');
    expect(output).toContain('**字面请求**: do X');
    expect(output).toMatch(/```` *\n+body continues here\./);
    expect(output).not.toContain('<analysis>');
    expect(output).not.toContain('</analysis>');
  });

  it('handles streaming (open tag without close) by emitting only the opening fence', () => {
    const input = '<analysis>still thinking, no end yet';
    const output = transformInlineReasoningTags(input);
    expect(output).toContain('````thinking');
    expect(output).toContain('still thinking, no end yet');
    expect(output).not.toContain('<analysis>');
  });

  it('matches tag names case-insensitively and recognises common synonyms', () => {
    const tags = [
      'analysis',
      'Thinking',
      'think', // DeepSeek-R1 style (singular, no -ing)
      'REASONING',
      'reasoning_process',
      'thought',
      'Thoughts',
      'thought_process',
      'reflection',
      'scratchpad',
      'scratch_pad',
      'scratch',
      'inner_monologue',
      'monologue',
      'plan',
      'planning',
      'rationale',
      'deliberation',
    ];
    for (const tag of tags) {
      const input = `<${tag}>foo</${tag}>`;
      const output = transformInlineReasoningTags(input);
      expect(output, `tag <${tag}> should be rewritten`).toContain('````thinking');
      expect(output).toContain('foo');
      expect(output.toLowerCase()).not.toContain(`<${tag.toLowerCase()}>`);
      expect(output.toLowerCase()).not.toContain(`</${tag.toLowerCase()}>`);
    }
  });

  it('treats `_` and `-` interchangeably in multi-word tag names', () => {
    const variants = [
      ['<inner_monologue>x</inner_monologue>', 'underscore form'],
      ['<inner-monologue>x</inner-monologue>', 'hyphen form'],
      ['<thought_process>x</thought_process>', 'thought_process underscore'],
      ['<thought-process>x</thought-process>', 'thought-process hyphen'],
      ['<reasoning_process>x</reasoning_process>', 'reasoning_process underscore'],
      ['<reasoning-process>x</reasoning-process>', 'reasoning-process hyphen'],
    ] as const;
    for (const [input, label] of variants) {
      const output = transformInlineReasoningTags(input);
      expect(output, `${label} should rewrite`).toContain('````thinking');
      expect(output).toContain('x');
    }
  });

  it('does not rewrite tags representing user-visible content', () => {
    // observation / output / final_answer / answer are NOT reasoning
    // wrappers — they hold information the user is supposed to see,
    // so we must leave them untouched even though they share the
    // ReAct lineage of `thought`.
    const cases = [
      '<observation>tool result here</observation>',
      '<output>final result</output>',
      '<final_answer>42</final_answer>',
      '<answer>42</answer>',
      '<result>ok</result>',
    ];
    for (const input of cases) {
      const output = transformInlineReasoningTags(input);
      expect(output, `should NOT rewrite: ${input}`).toBe(input);
    }
  });

  it('does not match similarly-named identifiers (component / hyphenated extensions)', () => {
    // A custom React-style component name that merely starts with a
    // recognised word must not be swallowed. The matcher requires
    // the tag name itself to terminate before the closing `>`.
    const cases = [
      '<analysis-component>x</analysis-component>',
      '<thinking-cap>x</thinking-cap>',
      '<plans>x</plans>',
      '<thoughtful>x</thoughtful>',
    ];
    for (const input of cases) {
      const output = transformInlineReasoningTags(input);
      expect(output, `should NOT rewrite: ${input}`).toBe(input);
    }
  });

  it('does not touch reasoning tags that appear inside an existing fenced code block', () => {
    const input = [
      'See this example:',
      '```xml',
      '<analysis>this is documentation, leave alone</analysis>',
      '```',
      'after fence.',
    ].join('\n');
    const output = transformInlineReasoningTags(input);
    expect(output).toContain('<analysis>this is documentation, leave alone</analysis>');
    expect(output).not.toContain('````thinking');
  });

  it('rewrites tags outside fences while leaving in-fence tags intact', () => {
    const input = [
      '<analysis>outside thinking</analysis>',
      '```',
      '<analysis>inside, should stay</analysis>',
      '```',
      '<thinking>another outside block</thinking>',
    ].join('\n');
    const output = transformInlineReasoningTags(input);
    // The two outside tags become thinking fences.
    expect(output.match(/````thinking/g)?.length).toBe(2);
    // The in-fence tag is preserved verbatim.
    expect(output).toContain('<analysis>inside, should stay</analysis>');
    expect(output).toContain('outside thinking');
    expect(output).toContain('another outside block');
  });

  it('is idempotent: applying twice yields the same result as once', () => {
    const input = '<analysis>foo</analysis>\nrest';
    const once = transformInlineReasoningTags(input);
    const twice = transformInlineReasoningTags(once);
    expect(twice).toBe(once);
  });

  it('returns empty string unchanged', () => {
    expect(transformInlineReasoningTags('')).toBe('');
  });

  it('rewrites reasoning tags that carry attributes', () => {
    const input = '<analysis id="turn-1" scope="inner">decorated block</analysis>\nbody.';
    const output = transformInlineReasoningTags(input);
    expect(output).toContain('````thinking');
    expect(output).toContain('decorated block');
    expect(output).not.toContain('<analysis id=');
    expect(output).not.toContain('</analysis>');
  });

  it('unwraps a `<parameter name="…">` envelope without hiding its body', () => {
    // Tool-argument envelopes hold *user-visible* content, so the tag
    // must disappear while the body stays in the message flow. Folding
    // it into the thinking pane would hide the answer.
    const input = '<parameter name="content">\n关键信息：\n- bullet one\n</parameter>\n尾部说明。';
    const output = transformInlineReasoningTags(input);
    expect(output).not.toContain('<parameter');
    expect(output).not.toContain('</parameter>');
    expect(output).not.toContain('````thinking');
    expect(output).toContain('关键信息：');
    expect(output).toContain('- bullet one');
    expect(output).toContain('尾部说明。');
  });

  it('unwraps a streaming `<parameter` envelope whose close tag has not arrived', () => {
    const input = '<parameter name="content">still streaming body';
    const output = transformInlineReasoningTags(input);
    expect(output).not.toContain('<parameter');
    expect(output).toContain('still streaming body');
    expect(output).not.toContain('````thinking');
  });

  it('keeps `<analysis-component>` and `<parameters>` untouched', () => {
    const cases = ['<parameters>x</parameters>', '<analysis-component>x</analysis-component>'];
    for (const input of cases) {
      expect(transformInlineReasoningTags(input), `should NOT rewrite: ${input}`).toBe(input);
    }
  });

  it('deletes a `<system-reminder>` block outright (never surfaces in the transcript)', () => {
    // These blocks are prompt-internal state. The plain-text user path
    // already strips them (`stripMessageEnvelopes`); the assistant path
    // must do the same, otherwise a reminder that leaks into a
    // non-synthetic part renders verbatim.
    const input = '正文前段。\n<system-reminder>\n内部能力块\n</system-reminder>\n正文后段。';
    const output = transformInlineReasoningTags(input);
    expect(output).not.toContain('<system-reminder>');
    expect(output).not.toContain('</system-reminder>');
    expect(output).not.toContain('内部能力块');
    expect(output).toContain('正文前段。');
    expect(output).toContain('正文后段。');
  });

  it('removes a stray unclosed `<system-reminder>` tag (streaming)', () => {
    const output = transformInlineReasoningTags('正文<system-reminder>');
    expect(output).not.toContain('system-reminder');
    expect(output).toContain('正文');
  });

  it('leaves `<system-reminder>` inside a code fence verbatim', () => {
    const input = '```\n<system-reminder>kept</system-reminder>\n```';
    expect(transformInlineReasoningTags(input)).toBe(input);
  });
});
