import { describe, expect, it } from 'vitest';
import {
  DESTRUCTIVE_SCAN_MAX_LABELS,
  scanDestructiveCommands,
} from '../../permission/destructive-command-scan.js';

/**
 * 这个模块只喂审批 `reason` 的文案（不参与授权判定），所以测试只需锁两件事：
 * 该命中的命中（否则用户在唯一那一屏里看不到风险），以及**不该命中的不要命中**
 * （误报会让正常脚本看起来像在删库）。
 */
describe('scanDestructiveCommands', () => {
  it('识别 POSIX 递归 / 强制删除，含各选项顺序', () => {
    const commands = ['rm -rf /tmp/x', 'rm -fr build', 'rm -Rf dist', 'rm -r out', 'rm -f a.log'];
    for (const command of commands) {
      expect(scanDestructiveCommands(`await tools.bash({ command: '${command}' });`)).toEqual([
        '删除文件（rm -r / -f）',
      ]);
    }
  });

  it('不把 `format` / `alarm` 这类标识符里的 rm 当成命令', () => {
    // `\brm` 要求词边界：`format` 的 rm 前是 `o`，`alarm` 的 rm 前是 `a`。
    expect(scanDestructiveCommands('const s = format(value);')).toEqual([]);
    expect(scanDestructiveCommands('alarm(500)')).toEqual([]);
    expect(scanDestructiveCommands('const rmCount = 3;')).toEqual([]);
    // 反过来：命令在 PTC 里本来就是**字符串字面量**（`tools.bash({ command: 'rm -rf x' })`），
    // 所以字符串内容必须参与匹配 —— 若为了「避开 format 里的 rm」而排除引号内内容，
    // 整个扫描就永远命中不了任何真实命令。
    expect(scanDestructiveCommands("const cmd = 'rm -rf dist';")).toEqual([
      '删除文件（rm -r / -f）',
    ]);
  });

  it('识别丢弃工作区改动的 git 操作', () => {
    expect(scanDestructiveCommands("tools.bash({ command: 'git clean -fdx' })")).toEqual([
      '丢弃未跟踪文件（git clean）',
    ]);
    expect(scanDestructiveCommands("tools.bash({ command: 'git reset --hard HEAD~3' })")).toEqual([
      '丢弃本地改动（git reset --hard）',
    ]);
  });

  it('识别强推与设备级破坏', () => {
    expect(
      scanDestructiveCommands("tools.bash({ command: 'git push --force origin main' })"),
    ).toEqual(['强推远端（git push --force）']);
    expect(scanDestructiveCommands("tools.bash({ command: 'mkfs.ext4 /dev/sdb1' })")).toEqual([
      '格式化文件系统（mkfs）',
    ]);
    expect(
      scanDestructiveCommands("tools.bash({ command: 'dd if=/dev/zero of=/dev/sda' })"),
    ).toEqual(['裸写块设备（dd if=）']);
    expect(scanDestructiveCommands("tools.bash({ command: 'cat x > /dev/sda' })")).toEqual([
      '直写磁盘设备（> /dev/sd）',
    ]);
  });

  it('识别 Windows 等价物与脚本语言自带的删除接口', () => {
    expect(
      scanDestructiveCommands("tools.bash({ command: 'Remove-Item -Recurse -Force .\\dist' })"),
    ).toEqual(['递归删除（Remove-Item -Recurse）']);
    expect(scanDestructiveCommands("tools.bash({ command: 'rd /s /q dist' })")).toEqual([
      '递归删除目录（rd /s）',
    ]);
    // vm 沙箱只注入 tools / console，但它不是安全边界，这类写法同样值得点名。
    expect(scanDestructiveCommands('fs.rmSync(target, { recursive: true })')).toEqual([
      'Node fs 删除接口',
    ]);
    expect(scanDestructiveCommands('await rimraf(outDir)')).toEqual(['rimraf 删除']);
    expect(scanDestructiveCommands("tools.bash({ command: 'truncate -s 0 app.log' })")).toEqual([
      '清空文件（truncate -s 0）',
    ]);
  });

  it('多类命中时按清单顺序截断到上限', () => {
    const code = [
      "tools.bash({ command: 'rm -rf dist' });",
      "tools.bash({ command: 'git clean -fdx' });",
      "tools.bash({ command: 'git reset --hard' });",
      "tools.bash({ command: 'mkfs.ext4 /dev/sdb1' });",
      "tools.bash({ command: 'rimraf(out)' });",
    ].join('\n');

    const labels = scanDestructiveCommands(code);
    expect(labels).toHaveLength(DESTRUCTIVE_SCAN_MAX_LABELS);
    // 顺序 = 清单顺序（删除 > git clean > git reset），不是源码出现顺序。
    expect(labels).toEqual([
      '删除文件（rm -r / -f）',
      '丢弃未跟踪文件（git clean）',
      '丢弃本地改动（git reset --hard）',
    ]);
  });

  it('纯计算脚本与空代码都不命中', () => {
    expect(scanDestructiveCommands('')).toEqual([]);
    expect(scanDestructiveCommands('   \n  ')).toEqual([]);
    const readOnly = "const files = await tools.glob({ pattern: '**/*.ts' }); return files.length;";
    expect(scanDestructiveCommands(readOnly)).toEqual([]);
  });
});
