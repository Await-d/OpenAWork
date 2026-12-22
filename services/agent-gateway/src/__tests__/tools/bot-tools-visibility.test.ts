/**
 * Bot 专用工具可见性回归：普通 / 团队会话不应看到 4 个 Bot 工具，
 * Bot 会话（metadata.botId 非空）与默认工具目录保留。
 */

import { describe, expect, it } from 'vitest';
import { getEnabledTools } from '../../routes/stream.js';
import { ALL_BOT_TOOLS, isBotSessionMetadata } from '../../tools/bot-tools.js';
import { buildGatewayToolDefinitions } from '../../tools/tool-definitions.js';

const BOT_TOOL_NAMES = ALL_BOT_TOOLS.map((tool) => tool.name);

function toolNames(tools: Array<{ function: { name: string } }>): string[] {
  return tools.map((tool) => tool.function.name);
}

describe('isBotSessionMetadata', () => {
  it('只认非空字符串 botId', () => {
    expect(isBotSessionMetadata({ botId: 'bot-1' })).toBe(true);
    expect(isBotSessionMetadata({ botId: '  ' })).toBe(false);
    expect(isBotSessionMetadata({ botId: 123 })).toBe(false);
    expect(isBotSessionMetadata({})).toBe(false);
  });
});

describe('Bot 专用工具可见性', () => {
  it('includeBotTools=false 时剔除全部 Bot 工具，其它内置工具不受影响', () => {
    const names = toolNames(getEnabledTools(false, { includeBotTools: false }));
    for (const botToolName of BOT_TOOL_NAMES) {
      expect(names).not.toContain(botToolName);
    }
    expect(names).toContain('read');
  });

  it('includeBotTools=true（Bot 会话）时保留 Bot 工具', () => {
    const names = toolNames(getEnabledTools(false, { includeBotTools: true }));
    for (const botToolName of BOT_TOOL_NAMES) {
      expect(names).toContain(botToolName);
    }
  });

  it('默认目录（省略 includeBotTools）保持全量，兼容工具目录 / 历史调用方', () => {
    const names = toolNames(buildGatewayToolDefinitions());
    for (const botToolName of BOT_TOOL_NAMES) {
      expect(names).toContain(botToolName);
    }
  });
});
