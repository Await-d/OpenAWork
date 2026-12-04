/**
 * 「文件内容假设已过期」的统一重试提示。
 *
 * 四个编辑入口共用：`edit` / `multi_edit` / SSH 远端 edit / `patch`。
 *
 * **为什么必须共享**：这句话的作用是打断「按记忆中的旧内容反复重试」的循环。
 * 四处各写一份时，`patch` 那份整段缺失——2026-12-04 排障现场，同一个会话在
 * 28 分钟里连续 18 次 patch 失败：它每次只看到「找不到这些行」（还是它自己
 * 期望的那几行），于是猜一个更早的版本再试，再失败。缺的不是信息量，是
 * 「你的假设已经过期」这一句结论。
 *
 * 文案保持英文，与 `PatchTextError` 的其余消息同语言（便于模型按格式自查重试），
 * 并与上游参考实现逐字对齐。
 */
export const EDIT_ERROR_RECOVERY_SUFFIX =
  'STOP: Read the file immediately to see its actual current state before retrying the edit. Your assumption about the file content was wrong.';
