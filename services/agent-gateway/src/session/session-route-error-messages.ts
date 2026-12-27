/**
 * 会话路由的错误文案（`routes/sessions.ts` 与共享会话路由 / 文件审查动作模块共用）。
 *
 * 抽出来是为了让「owner 路由」与「共享会话写路由」走同一份实现时，错误文案也只有一个
 * 来源——两条入口各自复制一份文案，迟早会在措辞上漂移。
 */
export const SESSION_ROUTE_ERROR_MESSAGES = {
  backupNotFound: '目标备份不存在。',
  deleteBlocked: '仅当相关会话全部处于空闲状态时才能删除。',
  fileReviewBeforeUnavailable: '该文件变更缺少可恢复的原始内容，无法安全撤销。',
  fileReviewContentChanged: '文件内容在校验后发生变化，已中止撤销，请刷新后重试。',
  fileReviewDiffNotFound: '目标文件变更记录不存在。',
  fileReviewSessionBusy: '会话正在运行中，无法撤销文件变更，请等待当前回合结束后重试。',
  fileReviewUnsafePath: '目标文件路径不在允许范围内。',
  fileReviewWeakGuarantee: '该文件变更可信度不足，无法安全撤销。',
  fileReviewWorkspaceMismatch: '该文件变更属于其他工作区，无法在当前会话工作区中撤销。',
  messageNotFound: '目标消息不存在。',
  metadataInvalid: '会话元数据无效。',
  parentNotFound: '目标父会话不存在。',
  restoreBlocked: '当前工作区状态不满足恢复条件，暂不能应用恢复。',
  selfParent: '会话不能将自己设为父会话。',
  snapshotNotFound: '目标快照不存在。',
  taskNotCancellable: '当前任务状态不支持取消。',
  taskNotFound: '目标任务不存在。',
  workspaceForbidden: '工作区路径不在允许范围内。',
} as const;
