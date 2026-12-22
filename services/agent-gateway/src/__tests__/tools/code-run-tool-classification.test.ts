import { describe, expect, it } from 'vitest';
import {
  CODE_RUN_ADMIN_TOOL_CALLS,
  CODE_RUN_ADMIN_TOOLS,
  CODE_RUN_DISALLOWED,
  CODE_RUN_MAX_READ_TOOL_CALLS,
  CODE_RUN_MAX_TOOL_CALLS,
  CODE_RUN_READ_ONLY_TOOLS,
  CODE_RUN_REINDEX_TOOL_CALLS,
  CODE_RUN_REINDEX_TOOLS,
  isCodeRunDisallowedTool,
  resolveCodeRunCallQuota,
} from '../../tools/code-tools.js';
import { TOOL_WHITELIST } from '../../tools/sandbox/whitelist.js';
import { SIDE_EFFECT_FREE_TOOL_NAMES } from '../../tools/side-effect-free-tools.js';
import { getVisibleToolName } from '../../tools/tool-visible-names.js';

/**
 * `run_code` 子工具分类的守卫。
 *
 * 这份测试锁三件事，缺一件都会让缺陷以「静默」的方式复发：
 *
 * 1. **名字有效性** —— 清单里的名字必须真实存在于 `TOOL_WHITELIST`。拼错的名字不会报错，
 *    `Set.has()` 只是返回 false，于是那个工具静默落回「有副作用」档，或禁止静默失效。
 * 2. **两个方向的分类** —— 只读工具漏登记会吃 50 次副作用额度并让重放走**序号复用**
 *    （脚本控制流一变就判分叉中止）；有副作用工具被误登记会拿到 400 次额度。两个方向
 *    都必须钉住，只测一边等于只堵了一半。
 * 3. **全量分类（P1-2）** —— `TOOL_WHITELIST` 的每个名字都必须在「无副作用」或
 *    「显式副作用」名单里。这条是唯一能挡住「将来新增一个只读工具、但没人记得登记」
 *    的机制：漏登记时它会失败，并直接指出是哪个工具。
 *
 * 历史教训：这两份清单原先**没有任何测试引用**，而 `websearch` / `webfetch` /
 * `codesearch` / `tool_search` / `permission_get` / `background_output` / `bash_output` /
 * `repo_overview` / `extract_media_info` / `ast_grep_search` 十个纯只读工具全部漏登记。
 */

/**
 * 显式副作用快照（70 个）。
 *
 * **新增工具时必须在这里或 `SIDE_EFFECT_FREE_TOOL_NAMES` 里登记**，否则「全量分类」
 * 用例会失败并指名它。这份名单刻意不放在源码里：源码只需要「无副作用」这一个放宽依据
 * （fail-closed 的语义是「不在表里 = 有副作用」），而「哪些是有副作用的」是**测试侧
 * 的期望**，放在这里才能起到「强制显式决定」的作用。
 *
 * 分组说明见各段注释。渠道 / 飞书的查询类工具（`PluginGetGroupMessages` 等）暂按副作用
 * 处理 —— 它们的只读性取决于各渠道服务的实现，未经逐个核实前不放宽（见
 * `side-effect-free-tools.ts` 的说明）。
 */
const SIDE_EFFECT_TOOL_NAMES: ReadonlySet<string> = new Set([
  // 文件写入与回滚
  'write',
  'edit',
  'multi_edit',
  'patch',
  'workspace_create_directory',
  'workspace_review_revert',
  // 命令执行与进程控制
  'bash',
  'run_bash_in_background',
  'bash_kill',
  'interactive_bash',
  'background_cancel',
  // 结构改写（会落盘）
  'ast_grep_replace',
  'lsp_touch',
  'lsp_rename',
  // 写缓存的索引
  'codegraph_index',
  // 嵌套编排 / 递归 / 可能调任意工具
  'batch',
  'run_code',
  'tool_invoke',
  'subagent',
  'task',
  // MCP（需要独立审批流）
  'mcp_call',
  'mcp_list_tools',
  'mcp_manage_servers',
  // 技能与外部能力
  'skill',
  'skill_mcp',
  'skill_manage',
  'plugin_manage',
  // 会话 / 任务 / 待办的状态写入
  'task_create',
  'task_update',
  'todowrite',
  'subtodowrite',
  'session_rename',
  'session_move',
  'session_checkpoint',
  // Bot 间对话（写 bot_requests / 可能唤醒其他 Bot）与记忆写回
  'bot_ask',
  'bot_reply',
  'bot_inbox',
  'bot_memory_replace',
  'question',
  // 计划模式（改会话 metadata）
  'EnterPlanMode',
  'ExitPlanMode',
  // 管理类
  'agent_manage',
  'memory_manage',
  'schedule_manage',
  'team_workspace_manage',
  // 媒体（会产出 artifact 或操作宿主）
  'generate_image',
  'generate_audio',
  'convert_media',
  'extract_video_frame',
  'repo_clone',
  'computer_use',
  'desktop_automation',
  'desktop_control',
  // 渠道：发送类
  'PluginSendMessage',
  'PluginReplyMessage',
  'PluginSendImage',
  'PluginSendFile',
  'WeixinSendImage',
  'WeixinSendFile',
  // 渠道：查询 / 总结类（只读性依赖各渠道实现，暂按副作用）
  'PluginGetGroupMessages',
  'PluginGetCurrentChatMessages',
  'PluginListGroups',
  'PluginSummarizeGroup',
  // 飞书：发送 / 多维表格写入
  'FeishuSendImage',
  'FeishuSendFile',
  'FeishuSendUrgent',
  'FeishuAtMember',
  'FeishuBitableCreateRecords',
  'FeishuBitableUpdateRecords',
  'FeishuBitableDeleteRecords',
  // 飞书：查询类（同上，暂按副作用）
  'FeishuListChatMembers',
  'FeishuBitableListApps',
  'FeishuBitableListTables',
  'FeishuBitableListFields',
  'FeishuBitableGetRecords',
]);

const readOnlyTools = [...SIDE_EFFECT_FREE_TOOL_NAMES].sort();
const disallowedTools = [...CODE_RUN_DISALLOWED].sort();

describe('run_code 子工具分类', () => {
  describe('单一来源', () => {
    it('CODE_RUN_READ_ONLY_TOOLS 必须就是 SIDE_EFFECT_FREE_TOOL_NAMES（禁止再写第二份）', () => {
      // 两份清单曾经各写一份字面量，结果 websearch / webfetch / permission_get
      // 在审批并行侧被认定无副作用、在 run_code 侧却按有副作用计。
      // 现在只允许「引用同一份对象」这一种写法。
      expect([...CODE_RUN_READ_ONLY_TOOLS].sort()).toEqual(readOnlyTools);
    });
  });

  describe('名字有效性', () => {
    it('无副作用清单里的每个名字都必须是真实存在的工具', () => {
      const unknown = readOnlyTools.filter((name) => !TOOL_WHITELIST.has(name));
      // 拼错的名字不会报错、也不会生效：`Set.has()` 只是返回 false，
      // 于是那个工具静默落回「有副作用」档。这类错误只能靠比对白名单发现。
      expect(unknown, '这些名字不在 TOOL_WHITELIST 里，分类会静默失效').toEqual([]);
    });

    it('禁止清单里的每个名字都必须是真实存在的工具', () => {
      const unknown = disallowedTools.filter((name) => !TOOL_WHITELIST.has(name));
      expect(unknown, '这些名字不在 TOOL_WHITELIST 里，禁止会静默失效').toEqual([]);
    });

    it('两份清单不得有交集', () => {
      // 交集意味着「既禁止又只读」：`CODE_RUN_DISALLOWED` 在 invokeTool 里先判，
      // 只读档位永远走不到，但清单本身会误导后来者。
      const overlap = readOnlyTools.filter((name) => CODE_RUN_DISALLOWED.has(name));
      expect(overlap).toEqual([]);
    });
  });

  describe('禁止清单', () => {
    it('question 必须被禁止（续跑走 /questions/reply，与 run_code 的重放不兼容）', () => {
      // 现场缺陷：`handleQuestionTool` 返回 `pendingPermissionRequestId`，
      // run_code 把它冒泡成顶层待审批并登记进 `blocked_tool_calls`；而
      // `/questions/reply` 走 `resumeAnsweredQuestionRequest`，用 `payload.toolCallId`
      // 直接回填 tool_result —— 那是子调用 id（`<run_code>:code:N`），历史里没有
      // 对应的 tool_use，`blocked_tool_calls` 里那条也永远没人消费。
      expect(CODE_RUN_DISALLOWED.has('question')).toBe(true);
    });

    it('嵌套编排与 MCP 工具必须被禁止', () => {
      for (const name of ['batch', 'run_code', 'mcp_call', 'mcp_list_tools']) {
        expect(CODE_RUN_DISALLOWED.has(name), `${name} 必须被禁止`).toBe(true);
      }
    });

    it('subagent / task / plan mode 必须被禁止', () => {
      // 子代理：几分钟 vs 120s 预算 → 必然超时中止，而子代理仍在后台继续。
      // 计划模式：会改会话 metadata，UI 上没有可追溯的工具卡。
      for (const name of ['subagent', 'task', 'EnterPlanMode', 'ExitPlanMode']) {
        expect(CODE_RUN_DISALLOWED.has(name), `${name} 必须被禁止`).toBe(true);
      }
    });

    it('禁止判定必须经名字归一（模型可见名同样被拒）', () => {
      // 漏洞回归守卫：清单登记**规范名**，而模型在代码里写的是**可见名**
      // （`question` → `AskUserQuestion`，见 `tool-visible-names.ts`）。
      // 判定若直接 `CODE_RUN_DISALLOWED.has(tool)` 就返回 false —— 禁止静默失效、
      // 调用真的派发出去。`isCodeRunDisallowedTool` 先归一再判，这条锁住两边都拒。
      for (const name of CODE_RUN_DISALLOWED) {
        expect(isCodeRunDisallowedTool(name), `规范名 ${name}`).toBe(true);
        const visible = getVisibleToolName(name);
        expect(isCodeRunDisallowedTool(visible), `可见名 ${visible}`).toBe(true);
      }
    });
  });

  describe('只读清单：漏登记方向', () => {
    it('纯只读工具必须在只读清单（这 10 个曾全部漏登记）', () => {
      // 都是「不产生外部副作用」的工具，却因为不在清单里被当成有副作用：
      // 额度从 400 掉到 50，重放从指纹复用掉到序号复用。
      const mustBeReadOnly = [
        'websearch',
        'webfetch',
        'codesearch',
        'tool_search',
        'permission_get',
        'background_output',
        'bash_output',
        'repo_overview',
        'extract_media_info',
        'ast_grep_search',
      ];
      const missing = mustBeReadOnly.filter((name) => !CODE_RUN_READ_ONLY_TOOLS.has(name));
      expect(missing, '这些只读工具漏登记了').toEqual([]);
    });

    it('核心只读工具保持登记（防止有人一次性清空清单）', () => {
      const core = ['read', 'glob', 'grep', 'list', 'lsp_diagnostics', 'codegraph_search'];
      const missing = core.filter((name) => !CODE_RUN_READ_ONLY_TOOLS.has(name));
      expect(missing).toEqual([]);
    });
  });

  describe('只读清单：误登记方向', () => {
    it('有副作用的工具绝不能被登记为只读', () => {
      // 误登记会让不可逆操作拿到 400 次额度，且重放时按指纹跳过执行 ——
      // 「跳过」本身安全，但额度放宽后循环能跑更多次，代价被放大。
      const mustNotBeReadOnly = [
        // 文件写入
        'write',
        'edit',
        'multi_edit',
        'patch',
        'workspace_create_directory',
        'workspace_review_revert',
        // 命令执行
        'bash',
        'run_bash_in_background',
        'bash_kill',
        'interactive_bash',
        'background_cancel',
        // 结构改写
        'ast_grep_replace',
        'lsp_touch',
        'lsp_rename',
        // 写缓存的索引
        'codegraph_index',
        // 可能调任意工具 / 起子代理 / 外部技能
        'tool_invoke',
        'subagent',
        'task',
        'skill',
        'skill_mcp',
        // 任务与待办的状态写入
        'task_create',
        'task_update',
        'todowrite',
        'subtodowrite',
        // 会话元数据（注意规范名是 PascalCase，白名单里没有 snake_case 形态）
        'session_rename',
        'session_move',
        'EnterPlanMode',
        'ExitPlanMode',
        'question',
        // 管理类
        'memory_manage',
        'skill_manage',
        'plugin_manage',
        'schedule_manage',
        'agent_manage',
        'team_workspace_manage',
        'mcp_manage_servers',
        // 媒体与桌面
        'generate_image',
        'generate_audio',
        'convert_media',
        'extract_video_frame',
        'repo_clone',
        'computer_use',
        'desktop_automation',
        'desktop_control',
      ];
      const wrong = mustNotBeReadOnly.filter((name) => CODE_RUN_READ_ONLY_TOOLS.has(name));
      expect(wrong, '这些工具会产生副作用，不能进只读清单').toEqual([]);
    });
  });

  describe('全量分类（新增工具必须显式决定）', () => {
    it('TOOL_WHITELIST 里每个工具都必须被显式分类', () => {
      const classified = new Set<string>([
        ...SIDE_EFFECT_FREE_TOOL_NAMES,
        ...SIDE_EFFECT_TOOL_NAMES,
      ]);
      const unclassified = [...TOOL_WHITELIST].filter((name) => !classified.has(name)).sort();

      // 失败信息要能直接照做：新增工具时把名字加进 side-effect-free-tools.ts
      // （若确实无副作用）或本文件的 SIDE_EFFECT_TOOL_NAMES。
      expect(
        unclassified,
        '这些工具既不在「无副作用清单」也不在「显式副作用快照」里。' +
          '请显式决定它的分类：无副作用 → 加进 src/tools/side-effect-free-tools.ts；' +
          '有副作用 → 加进本文件的 SIDE_EFFECT_TOOL_NAMES。',
      ).toEqual([]);
    });

    it('两份名单里不得残留已删除的工具', () => {
      const classified = [...SIDE_EFFECT_FREE_TOOL_NAMES, ...SIDE_EFFECT_TOOL_NAMES];
      const stale = classified.filter((name) => !TOOL_WHITELIST.has(name)).sort();
      // 残留项不会造成安全问题（`Set.has()` 只是永远 false），但它会让名单逐渐
      // 失真：后来者看到「这个工具已分类」就不会再核对，而它其实早就不存在了。
      expect(stale, '这些名字已不在 TOOL_WHITELIST 里，请从分类名单中移除').toEqual([]);
    });

    it('两份名单互不重叠', () => {
      const overlap = [...SIDE_EFFECT_FREE_TOOL_NAMES]
        .filter((name) => SIDE_EFFECT_TOOL_NAMES.has(name))
        .sort();
      expect(overlap, '同一个工具不能同时被归为「无副作用」与「有副作用」').toEqual([]);
    });
  });

  /**
   * 额度分档的守卫。
   *
   * 两层额度同时生效：`ledgerBudget` 是总账（只读 400 / 其余 50），`tierBudget` 是专项
   * （管理类 5 / 重索引 1）。这里锁三件事：
   *
   * 1. **专项清单的名字真实存在** —— 拼错时 `Set.has()` 只是 false，专项额度永不生效，
   *    而模型看到的是「限 5 次」的文案，实际能跑 50 次。
   * 2. **专项不得与只读重叠** —— `resolveCodeRunCallQuota` 先判只读，重叠会让专项被
   *    整个跳过（一个本应限 1 次的重操作工具拿到 400 次额度）。
   * 3. **反向不得扩大** —— `write` / `bash` / `edit` 是 PTC 主力，误登记成管理类会把
   *    它们限成 5 次，直接让能力不可用。
   */
  describe('额度分档', () => {
    it('只读档拿 400 次总账，其余档一律 50 次且无专项', () => {
      expect(resolveCodeRunCallQuota('read')).toEqual({
        ledgerBudget: CODE_RUN_MAX_READ_TOOL_CALLS,
        tier: 'read',
      });
      expect(resolveCodeRunCallQuota('write')).toEqual({
        ledgerBudget: CODE_RUN_MAX_TOOL_CALLS,
        tier: 'sideEffect',
      });
      // 未登记的名字一律落默认档（fail-closed）：新增工具不静默继承放宽额度。
      expect(resolveCodeRunCallQuota('some-future-tool')).toEqual({
        ledgerBudget: CODE_RUN_MAX_TOOL_CALLS,
        tier: 'sideEffect',
      });
    });

    it('管理类：仍占副作用总账（50），另有 5 次专项', () => {
      for (const name of CODE_RUN_ADMIN_TOOLS) {
        expect(resolveCodeRunCallQuota(name), name).toEqual({
          ledgerBudget: CODE_RUN_MAX_TOOL_CALLS,
          tier: 'admin',
          tierBudget: CODE_RUN_ADMIN_TOOL_CALLS,
        });
      }
    });

    it('重索引：仍占副作用总账（50），另有 1 次专项', () => {
      for (const name of CODE_RUN_REINDEX_TOOLS) {
        expect(resolveCodeRunCallQuota(name), name).toEqual({
          ledgerBudget: CODE_RUN_MAX_TOOL_CALLS,
          tier: 'reindex',
          tierBudget: CODE_RUN_REINDEX_TOOL_CALLS,
        });
      }
    });

    it('专项清单的名字必须真实存在，且不得与只读清单重叠', () => {
      const tiered = [...CODE_RUN_ADMIN_TOOLS, ...CODE_RUN_REINDEX_TOOLS];
      const stale = tiered.filter((name) => !TOOL_WHITELIST.has(name)).sort();
      expect(stale, '这些名字不在 TOOL_WHITELIST 里，专项额度永远不会生效').toEqual([]);

      // 重叠时「只读优先」会把专项整个跳过（read 档只有 ledgerBudget、没有 tierBudget）。
      const overlap = tiered.filter((name) => SIDE_EFFECT_FREE_TOOL_NAMES.has(name)).sort();
      expect(overlap, '专项额度工具不能同时被归为无副作用，否则专项会被静默跳过').toEqual([]);
    });

    it('管理类清单不得混进 PTC 主力工具', () => {
      for (const name of ['write', 'bash', 'edit', 'patch', 'multi_edit']) {
        expect(CODE_RUN_ADMIN_TOOLS.has(name), name).toBe(false);
        expect(resolveCodeRunCallQuota(name).tier, name).toBe('sideEffect');
      }
    });
  });
});
