import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 守卫：TeamPageV2 的手机端顶栏不得再把 3D 入口 / 运行状态操作（暂停全部）藏掉。
 *
 * 手机端没有 leadingSlot / trailingSlot，状态栏只能通过 centerSlot + stackCenterSlot
 * 以独立状态行渲染；3D 入口由 showOffice 控制。这三处任一被改回 `!isMobile` 门禁，
 * 手机端就会重新看不见 3D 与「暂停全部」。
 */

const SOURCE = readFileSync(
  resolve(process.cwd(), 'src/pages/team/views/TeamPageV2.tsx'),
  'utf8',
);

describe('TeamPageV2 · 手机端顶栏控制守卫', () => {
  it('3D 入口不再被移动端隐藏', () => {
    expect(SOURCE).not.toContain('const showOffice = !isMobile');
    expect(SOURCE).toContain('const showOffice = true');
  });

  it('移动端状态栏仍渲染 TeamStatusBar（含暂停全部 / 恢复全部）', () => {
    expect(SOURCE).toContain('!isClassicWorkbench || isMobile ? (');
    expect(SOURCE).toContain('isTablet || isMobile');
    expect(SOURCE).toContain('hideRunStatePill={isClassicWorkbench || isMobile}');
  });
});
