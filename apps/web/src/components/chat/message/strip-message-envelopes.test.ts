import { describe, expect, it } from 'vitest';
import {
  stripMessageEnvelopes,
  stripParameterEnvelopeTags,
  stripSystemReminderTags,
} from './strip-message-envelopes.js';

describe('strip-message-envelopes', () => {
  describe('stripParameterEnvelopeTags', () => {
    it('剥掉带属性的 <parameter> 外壳，保留正文', () => {
      const input = '<parameter name="content">\n关键信息：\n- bullet\n</parameter>\n尾部。';
      const output = stripParameterEnvelopeTags(input);
      expect(output).not.toContain('<parameter');
      expect(output).not.toContain('</parameter>');
      expect(output).toContain('关键信息：');
      expect(output).toContain('- bullet');
      expect(output).toContain('尾部。');
    });

    it('流式未闭合的开标签也剥掉', () => {
      const output = stripParameterEnvelopeTags('<parameter name="content">still streaming');
      expect(output).not.toContain('<parameter');
      expect(output).toContain('still streaming');
    });

    it('不误伤 <parameters> 这类近似标识符', () => {
      const input = '<parameters>x</parameters>';
      expect(stripParameterEnvelopeTags(input)).toBe(input);
    });

    it('空串原样返回', () => {
      expect(stripParameterEnvelopeTags('')).toBe('');
    });
  });

  describe('stripSystemReminderTags', () => {
    it('整块删掉 system-reminder，保留其后的正文', () => {
      const input = [
        '<system-reminder>',
        'OpenAWork companion 上下文：内部状态',
        '</system-reminder>',
        '',
        '帮我看下这个报错。',
      ].join('\n');
      const output = stripSystemReminderTags(input);
      expect(output).not.toContain('system-reminder');
      expect(output).not.toContain('内部状态');
      expect(output).toContain('帮我看下这个报错。');
    });

    it('落单的开/闭标签也清掉', () => {
      expect(stripSystemReminderTags('正文<system-reminder>')).not.toContain('system-reminder');
      expect(stripSystemReminderTags('正文</system-reminder>')).not.toContain('system-reminder');
    });

    it('没有该标签的普通正文保持原样', () => {
      const input = '这是一段普通的消息，带 <br> 和 <div> 也不算 system reminder。';
      expect(stripSystemReminderTags(input)).toBe(input);
    });
  });

  describe('stripMessageEnvelopes', () => {
    it('同时处理 system-reminder 与 parameter 信封，并去掉首尾空白', () => {
      const input = [
        '<system-reminder>内部注入块</system-reminder>',
        '<parameter name="content">',
        '用户真正要看的正文。',
        '</parameter>',
      ].join('\n');
      const output = stripMessageEnvelopes(input);
      expect(output).toBe('用户真正要看的正文。');
    });

    it('system-reminder 内部的 parameter 不会留下残渣', () => {
      const input =
        '<system-reminder><parameter name="content">内部</parameter></system-reminder>外部正文。';
      expect(stripMessageEnvelopes(input)).toBe('外部正文。');
    });

    it('干净正文不被改动（除首尾空白）', () => {
      expect(stripMessageEnvelopes('  普通消息  ')).toBe('普通消息');
    });

    it('空串原样返回', () => {
      expect(stripMessageEnvelopes('')).toBe('');
    });
  });
});
