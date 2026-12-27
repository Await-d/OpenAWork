import { describe, expect, it } from 'vitest';
import {
  TEAM_INSTRUCTION_METAS,
  TEAM_INSTRUCTION_TOOL_NAMES,
  buildTeamInstructionView,
  isTeamInstructionToolName,
  parseTeamInstructionOutput,
  resolveTeamInstructionMeta,
} from './view-model.js';

describe('团队内置指令元数据', () => {
  it('覆盖全部团队专属指令，且每个都有层级 / 标题 / 图标映射', () => {
    expect(TEAM_INSTRUCTION_METAS).toHaveLength(TEAM_INSTRUCTION_TOOL_NAMES.length);
    for (const name of TEAM_INSTRUCTION_TOOL_NAMES) {
      const meta = resolveTeamInstructionMeta(name);
      expect(meta, name).not.toBeNull();
      expect(meta?.actionTitle.trim().length, name).toBeGreaterThan(0);
      expect(meta?.layerLabel.trim().length, name).toBeGreaterThan(0);
      expect(meta?.iconToolName.trim().length, name).toBeGreaterThan(0);
      expect(isTeamInstructionToolName(name)).toBe(true);
    }
  });

  it('大小写 / 首尾空白 / 历史别名归一化', () => {
    expect(resolveTeamInstructionMeta('  Reply_Direct ')?.name).toBe('reply_direct');
    expect(resolveTeamInstructionMeta('submit_review_report')?.name).toBe('submit_review');
    expect(resolveTeamInstructionMeta('bash')).toBeNull();
    expect(isTeamInstructionToolName('read')).toBe(false);
  });

  it('各层专属指令映射到正确层级', () => {
    expect(resolveTeamInstructionMeta('reply_direct')?.layer).toBe('reception');
    expect(resolveTeamInstructionMeta('submit_artifact')?.layer).toBe('pm1');
    expect(resolveTeamInstructionMeta('dispatch_package')?.layer).toBe('pm2');
    expect(resolveTeamInstructionMeta('submit_execution_result')?.layer).toBe('executor');
    expect(resolveTeamInstructionMeta('submit_review')?.layer).toBe('reviewer');
  });
});

describe('parseTeamInstructionOutput', () => {
  it('解析网关的 message + 末尾 JSON data 信封', () => {
    const parsed = parseTeamInstructionOutput(
      '已派发任务 T001 给 executor（handoff=abcd）\n{"handoffId":"h-1","taskId":"T001"}',
    );
    expect(parsed.message).toContain('已派发任务 T001');
    expect(parsed.data).toEqual({ handoffId: 'h-1', taskId: 'T001' });
  });

  it('解析对象 / 完整 JSON 字符串 / 失败前缀 / 裸文本', () => {
    expect(
      parseTeamInstructionOutput({ ok: true, message: '已写入', data: { artifactId: 'a-1' } }),
    ).toMatchObject({ message: '已写入', data: { artifactId: 'a-1' } });
    expect(parseTeamInstructionOutput('{"artifactId":"a-2"}').data).toEqual({ artifactId: 'a-2' });
    expect(parseTeamInstructionOutput('❌ 缺少权限').message).toBe('缺少权限');
    expect(parseTeamInstructionOutput('普通错误文本').message).toBe('普通错误文本');
    expect(parseTeamInstructionOutput(undefined).rawText).toBe('');
  });
});

describe('buildTeamInstructionView · 各指令核心语义', () => {
  it('reply_direct 展示回复内容并生成一行摘要', () => {
    const view = buildTeamInstructionView({
      toolName: 'reply_direct',
      input: { text: '你好\n世界' },
      output: '已直接回复用户。',
    });
    expect(view?.meta.layer).toBe('reception');
    expect(view?.headline).toBe('你好 世界');
    expect(view?.text).toEqual({ label: '回复内容', content: '你好\n世界' });
    expect(view?.resultMessage).toBe('已直接回复用户。');
  });

  it('route_to_orchestrate 展示原始/改写意图与返回的 handoffId', () => {
    const view = buildTeamInstructionView({
      toolName: 'route_to_orchestrate',
      input: {
        sourceIntent: '帮我做个登录',
        rewrittenIntent: '实现 GitHub OAuth 登录',
        recommendedRole: 'planner',
      },
      output: '已派发到 PM1（handoff=abcd1234）\n{"handoffId":"abcd1234"}',
    });
    expect(view?.headline).toBe('实现 GitHub OAuth 登录');
    expect(view?.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: '原始意图', value: '帮我做个登录' }),
        expect.objectContaining({ label: '改写意图', value: '实现 GitHub OAuth 登录' }),
        expect.objectContaining({ label: '推荐角色', value: '规划层 · planner' }),
        expect.objectContaining({ label: 'Handoff', value: 'abcd1234', mono: true }),
      ]),
    );
  });

  it('request_clarification 把 questions 渲染成结构化列表', () => {
    const view = buildTeamInstructionView({
      toolName: 'request_clarification',
      input: {
        fromSessionId: 's-reception',
        questions: [
          { id: 'q1', question: '登录方式？', context: '影响认证实现' },
          { id: 'q2', question: '需要记住登录吗？' },
        ],
      },
    });
    expect(view?.outcome).toEqual({ label: '2 个问题', tone: 'warning' });
    expect(view?.headline).toBe('登录方式？');
    expect(view?.sections[0]?.title).toBe('澄清问题');
    expect(view?.sections[0]?.entries).toEqual([
      { id: 'q1', title: '登录方式？', detail: '影响认证实现' },
      { id: 'q2', title: '需要记住登录吗？' },
    ]);
  });

  it('dispatch_package 展示任务/角色/工具集/路径/依赖/上下文', () => {
    const view = buildTeamInstructionView({
      toolName: 'dispatch_package',
      input: {
        goal: '实现订单接口',
        taskId: 'T001',
        role: 'executor',
        toolsets: ['read', 'write', 'shell'],
        parallel: true,
        ownedPaths: ['src/orders.ts'],
        dependsOn: ['h-prev'],
        context: '只修改订单路由层',
        artifactRefs: { planId: 'p-1' },
      },
      output: '{"handoffId":"h-new"}',
    });
    expect(view?.outcome).toEqual({ label: '派发执行', tone: 'info' });
    expect(view?.headline).toBe('T001 · 实现订单接口');
    expect(view?.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: '任务 ID', value: 'T001', mono: true }),
        expect.objectContaining({ label: '执行方式', value: '并行 [P]' }),
        expect.objectContaining({ label: '工具集', value: 'read · write · shell' }),
        expect.objectContaining({ label: 'Handoff', value: 'h-new', mono: true }),
      ]),
    );
    expect(view?.sections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: '依赖派发',
          entries: [{ title: 'h-prev', tone: 'muted' }],
        }),
      ]),
    );
    expect(view?.text).toEqual({ label: '任务上下文', content: '只修改订单路由层' });
  });

  it('submit_artifact 用 phase 得出产物类型，并对超长正文做上界截断', () => {
    const content = 'a'.repeat(7_000);
    const view = buildTeamInstructionView({
      toolName: 'submit_artifact',
      input: { phase: 'plan', title: '实施计划', content },
      output: '已提交 plan artifact (id=abc)\n{"artifactId":"abc","phase":"plan"}',
    });
    expect(view?.outcome).toEqual({ label: 'Plan · 实施计划', tone: 'info' });
    expect(view?.headline).toBe('实施计划');
    expect(view?.text?.content).toContain('仅显示前 6000 字符');
    expect(view?.text?.content.length).toBeLessThan(7_000);
    expect(view?.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: '产物 ID', value: 'abc' })]),
    );
  });

  it('constitution_check 区分通过与违反条款', () => {
    const pass = buildTeamInstructionView({
      toolName: 'constitution_check',
      input: { pass: true, violations: [], planArtifactId: 'p1' },
    });
    expect(pass?.outcome).toEqual({ label: '检查通过', tone: 'success' });
    expect(pass?.headline).toBe('宪法检查通过');

    const fail = buildTeamInstructionView({
      toolName: 'constitution_check',
      input: { pass: false, violations: ['禁止空 catch', '禁止直接 SQL'], planArtifactId: 'p1' },
    });
    expect(fail?.outcome).toEqual({ label: '检查未通过', tone: 'danger' });
    expect(fail?.headline).toBe('发现 2 项违反');
    expect(fail?.sections[0]?.entries.map((entry) => entry.title)).toEqual([
      '禁止空 catch',
      '禁止直接 SQL',
    ]);
  });

  it('quality_review / report_progress / mark_failed 拥有状态徽标与进度', () => {
    const review = buildTeamInstructionView({
      toolName: 'quality_review',
      input: { passCount: 1, failCount: 2, summary: '仍需修复', decision: 'request_retry' },
    });
    expect(review?.outcome).toEqual({ label: '要求重试', tone: 'warning' });
    expect(review?.headline).toBe('1 通过 · 2 失败');
    expect(review?.text?.content).toBe('仍需修复');

    const progress = buildTeamInstructionView({
      toolName: 'report_progress',
      input: { progressText: '已完成 3/8', percent: 37.6 },
    });
    expect(progress?.progress).toEqual({ percent: 38, label: '已完成 3/8' });
    expect(progress?.outcome).toEqual({ label: '38%', tone: 'info' });

    const failed = buildTeamInstructionView({
      toolName: 'mark_failed',
      input: { reason: '依赖缺失无法继续' },
    });
    expect(failed?.outcome).toEqual({ label: '已失败', tone: 'danger' });
    expect(failed?.headline).toBe('依赖缺失无法继续');
    expect(failed?.text?.content).toBe('依赖缺失无法继续');
  });

  it('submit_execution_result 展示 checklist / 改动文件 / 验证项 / 阻塞原因', () => {
    const view = buildTeamInstructionView({
      toolName: 'submit_execution_result',
      input: {
        taskId: 'T001',
        status: 'blocked',
        summary: '接口已实现但缺依赖',
        blockedReason: '等待上游契约',
        changedFiles: ['src/orders.ts', 'src/orders.test.ts'],
        verification: ['bun test orders'],
        checklist: [
          { id: 'AC-1', status: 'pass', evidence: '单测通过', verified: true },
          { id: 'AC-2', status: 'blocked', evidence: '阻塞' },
        ],
      },
    });
    expect(view?.outcome).toEqual({ label: '执行阻塞', tone: 'warning' });
    expect(view?.headline).toBe('接口已实现但缺依赖');
    expect(view?.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: '阻塞原因', value: '等待上游契约', tone: 'warning' }),
      ]),
    );
    expect(view?.sections.map((section) => section.title)).toEqual([
      '验收清单',
      '改动文件',
      '验证项',
    ]);
    const checklist = view?.sections[0]?.entries ?? [];
    expect(checklist[0]).toMatchObject({ id: 'AC-1', title: '单测通过', tone: 'success' });
    expect(checklist[0]?.meta).toContain('已核验');
    expect(checklist[1]).toMatchObject({ title: '阻塞', tone: 'warning' });
  });

  it('submit_review 支持 verdict/items 与历史别名 submit_review_report', () => {
    const view = buildTeamInstructionView({
      toolName: 'submit_review_report',
      input: {
        taskId: 'T001',
        verdict: 'fail',
        overallReason: '测试缺少边界用例',
        items: [
          { id: 'R1', status: 'pass', reason: '实现符合要求' },
          { id: 'R2', status: 'fail', reason: '缺少空输入用例', fileRefs: ['src/a.ts'] },
        ],
      },
    });
    expect(view?.meta.name).toBe('submit_review');
    expect(view?.meta.layer).toBe('reviewer');
    expect(view?.outcome).toEqual({ label: '评审未通过', tone: 'danger' });
    expect(view?.headline).toBe('测试缺少边界用例');
    expect(view?.sections[0]?.entries).toHaveLength(2);
    expect(view?.sections[0]?.entries[1]).toMatchObject({
      id: 'R2',
      title: '缺少空输入用例',
      meta: 'src/a.ts',
      tone: 'danger',
    });
  });

  it('每个指令在空入参下都能产出视图而不抛错', () => {
    for (const name of TEAM_INSTRUCTION_TOOL_NAMES) {
      const view = buildTeamInstructionView({ toolName: name, input: {} });
      expect(view, name).not.toBeNull();
      expect(typeof view?.headline, name).toBe('string');
      expect(view?.rawInput, name).toBe('{}');
    }
  });

  it('超大原始入参会被截断，避免撑爆 DOM', () => {
    const view = buildTeamInstructionView({
      toolName: 'submit_artifact',
      input: { phase: 'tasks', title: '任务', content: 'b'.repeat(20_000) },
    });
    expect(view?.rawInput).toContain('原始数据过长，已截断');
    expect(view?.rawInput.length).toBeLessThan(8_200);
  });
});
