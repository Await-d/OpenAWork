import { describe, expect, it } from 'vitest';
import {
  cleanUserFacingResultSummary,
  cleanUserFacingTaskTitle,
  formatTeamHandoffSummary,
} from './team-task-summary.js';

describe('cleanUserFacingTaskTitle', () => {
  it('去掉文件路径清单并只保留任务动作标题', () => {
    expect(
      cleanUserFacingTaskTitle(
        '[crates/blog-server/migrations/0004_article_status.sql, crates/blog-server/src/domain/post.rs] 实现文章下架恢复与后台状态展示 - 下架后读者侧不可见',
      ),
    ).toBe('实现文章下架恢复与后台状态展示');
  });

  it('去掉任务编号 / AC 编号 / 完成前缀与 Markdown 标记', () => {
    expect(cleanUserFacingTaskTitle('**T022 完成：** 新增关键词检索与无效关键词友好处理')).toBe(
      '新增关键词检索与无效关键词友好处理',
    );
    expect(
      cleanUserFacingTaskTitle('实现 T021 / AC-17 文章保存事务化与失败整体回滚：写入失败整体回滚'),
    ).toBe('实现文章保存事务化与失败整体回滚');
  });

  it('去掉仅含任务编号范围的中文括号，不把其中的连接符误判为标题分隔', () => {
    expect(cleanUserFacingTaskTitle('独立评审已完成任务链（T017–T027）交付物 - 输出问题清单')).toBe(
      '独立评审已完成任务链交付物',
    );
  });

  it('保留用户可读的中文括号内容，截断过长标题', () => {
    expect(cleanUserFacingTaskTitle('实现搜索（支持标题与正文） - 返回结果')).toBe(
      '实现搜索（支持标题与正文）',
    );
    expect(cleanUserFacingTaskTitle('实现一个很长的任务标题'.repeat(8), 12)).toHaveLength(12);
  });
});

describe('formatTeamHandoffSummary', () => {
  it('执行任务展示清洗后的任务标题，不带文件索引', () => {
    expect(
      formatTeamHandoffSummary({
        fromRoleLayer: 'pm2',
        toRoleLayer: 'executor',
        payload: {
          goal: '[crates/blog-server/src/db/post_repo.rs, docs/a.md] 实现文章保存事务化与失败整体回滚 - 写入失败后恢复',
        },
      }),
    ).toBe('实现文章保存事务化与失败整体回滚');
  });

  it('规划 / 分派阶段用普通用户能理解的阶段描述', () => {
    expect(
      formatTeamHandoffSummary({
        fromRoleLayer: 'reception',
        toRoleLayer: 'pm1',
        payload: { rewrittenIntent: '请围绕"博客系统"继续拆解团队任务' },
      }),
    ).toBe('分析需求并制定执行计划');
    expect(
      formatTeamHandoffSummary({
        fromRoleLayer: 'pm1',
        toRoleLayer: 'pm2',
        payload: { rewrittenIntent: '实现博客评论系统' },
      }),
    ).toBe('整理任务清单并安排执行');
  });

  it('评审任务没有具体 goal 时给出可读默认描述', () => {
    expect(
      formatTeamHandoffSummary({ fromRoleLayer: 'pm2', toRoleLayer: 'reviewer', payload: {} }),
    ).toBe('独立评审交付结果');
  });
});

describe('cleanUserFacingResultSummary', () => {
  it('清洗执行结果中的编号与长描述', () => {
    expect(
      cleanUserFacingResultSummary(
        'T021 / AC-17 文章保存事务化与失败整体回滚：新增事务与回滚机制，全量测试通过。',
      ),
    ).toBe('文章保存事务化与失败整体回滚');
  });
});
