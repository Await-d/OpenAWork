import { JsonPreview } from './json-preview.js';
import type {
  PermissionDetailField,
  PermissionDetailView,
} from '../shared/permission-detail-view.js';

/**
 * `permission_get` 的详情卡。
 *
 * 这个工具回答的是「某个权限请求当时到底批了什么、怎么裁的」，所以信息按这个顺序排：
 *
 * 1. **谁 + 多危险 + 什么状态**——一行说清「哪个工具、风险等级、审到了没有」；
 * 2. **原因**（模型给出的 action 说明）——审批人当初就是看这句做决定的；
 * 3. **结构化字段**（授权范围 / 裁决 / 时间 / 标识）——「批的是哪一档权限」在这里；
 * 4. **原始工具参数**——技术细节，收进折叠区；参数没存下来时显式说明原因，
 *    而不是静默留空（那会让人以为是自己的审批记录坏了）。
 */
export function PermissionDetailPreview({ view }: { view: PermissionDetailView }) {
  if (view.kind === 'not-found') {
    return (
      <div className="tool-call-permission-empty">
        <span className="tool-call-permission-empty-title">没有找到这条权限请求</span>
        <span className="tool-call-permission-empty-hint">
          它可能已被清理（超过保留期），或属于其他用户。
        </span>
      </div>
    );
  }

  return (
    <div className="tool-call-permission">
      <div className="tool-call-permission-head">
        <span className="tool-call-permission-tool" title={view.toolName}>
          {view.toolName}
        </span>
        {view.riskLabel && (
          <span className="tool-call-permission-chip" data-tone={view.riskTone}>
            {view.riskLabel}
          </span>
        )}
        <span className="tool-call-permission-status" data-tone={view.statusTone}>
          {view.statusLabel}
        </span>
      </div>

      {view.reason && <p className="tool-call-permission-reason">{view.reason}</p>}

      {view.fields.length > 0 && (
        <dl className="tool-call-permission-fields">
          {view.fields.map((field) => (
            <PermissionFieldRow field={field} key={`${field.label}:${field.value}`} />
          ))}
        </dl>
      )}

      {view.rawInput && (
        <details className="tool-call-permission-raw">
          <summary>原始工具参数</summary>
          <div className="tool-call-permission-raw-body">
            <JsonPreview data={view.rawInput} defaultExpanded />
          </div>
        </details>
      )}

      {view.unavailableReason && (
        <p className="tool-call-permission-hint">原始参数不可用：{view.unavailableReason}</p>
      )}
    </div>
  );
}

function PermissionFieldRow({ field }: { field: PermissionDetailField }) {
  return (
    <div className="tool-call-permission-field">
      <dt>{field.label}</dt>
      <dd data-mono={field.mono ? 'true' : undefined} title={field.value}>
        {field.value}
      </dd>
    </div>
  );
}
