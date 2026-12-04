import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { UnifiedCodeDiff } from '@openAwork/shared-ui';
import { CopyBtn } from '../../shared/copy-btn.js';
import { ToolFailurePreview } from '../../previews/tool-failure-preview.js';
import { RunCodeJsonResult } from './result-content.js';
import type { FullOutputState } from './call-list.js';
import type { RunCodeViewModel } from './view-model.js';

/**
 * 结论区。
 *
 * ## 为什么它是这张卡的主体
 *
 * `run_code` 的价值不在「跑了哪些子调用」，而在「代码跑完之后模型拿到了什么」。
 * 所以结论常驻可见、不需要展开，四种形态各走各的渲染器。
 *
 * ## 五条不可动的口径
 *
 * 1. **标题行始终说明「这是什么、失败了没有」**——失败时带中文归属标签（超时 /
 *    代码抛错 / 调用次数用尽），用户据此决定是重试、改代码还是等审批。
 * 2. **空结论必须显式说出来**：一片空白会被读成「还没跑完」，而脚本可能早就结束了。
 *    执行中与失败时不报这句——那时「没有结论」是正常状态。
 * 3. **`{ error }` 信封降级成纯文本**：失败时唯一想看的是原因本身，不是 `error:`
 *    这个键名。判断在 view-model（`readErrorEnvelopeText`），这里只认 `kind`。
 * 4. **原始报文只在解析失败时出现**（`rawOutputText`）。「跑完了但没 return」不是
 *    解析失败，不能把整份 output JSON 铺出来——这正是旧实现最刺眼的那一坨。
 * 5. **截断修复必须自报家门**：`recoveredFromTruncation` 意味着字段可能缺失，
 *    不提示就等于让用户把残缺结果当完整结论。
 */
export function RunCodeResultSection({
  view,
  failed,
  showFailureCard,
  pendingApproval,
  running,
  fullResult,
  onLoadFullResult,
}: {
  view: RunCodeViewModel;
  failed: boolean;
  /** 结论原文能解析成结构化失败卡（工作区越界之类）。 */
  showFailureCard: boolean | undefined;
  /** 停在等用户批准：结论还没产生，但原因不是「跑完了却没 return」。 */
  pendingApproval?: boolean;
  /** 执行中：还没到结算时刻，「没有结论」是正常状态，不该报成事实。 */
  running: boolean;
  /** 完整结论的加载态（`undefined` = 用户还没点过，不渲染任何额外 UI）。 */
  fullResult?: FullOutputState;
  /** 拉取完整结论（网关已把被裁剪的全文落盘）。 */
  onLoadFullResult?: () => void;
}) {
  const label = failed
    ? `结论（执行失败${view.failureKindLabel.length > 0 ? ` · ${view.failureKindLabel}` : ''}）`
    : '结论';
  // 只有「网关裁过」且「有人能拉」时才给入口：两者缺一，按钮要么不出现、
  // 要么点了没反应 —— 后者比没有按钮更糟。
  const canLoadFull = view.resultTruncatedChars > 0 && onLoadFullResult !== undefined;

  // 解析彻底失败：只有这一种情况允许铺原始报文。
  if (view.rawOutputText.length > 0) {
    return (
      <section className="tool-call-run-code-result" data-failed={failed ? 'true' : undefined}>
        <div className="tool-call-run-code-result-label">
          <span>原始输出</span>
          <CopyBtn text={view.rawOutputText} title="复制原始输出" />
        </div>
        <p className="tool-call-run-code-result-empty">
          这份输出没能解析出结论字段，下面原样展示。常见原因是落库时被体积上限截断。
        </p>
        <pre className="tool-call-run-code-pre">{view.rawOutputText}</pre>
      </section>
    );
  }

  if (view.result.kind === 'empty') {
    // 失败时结论为空是正常的（错误在 failure 里），不再多铺一句「没有结论」；
    // 执行中 / 等批准同理——那时结论还没产生。只有「跑完了却没有结论」才需要点出来。
    if (failed || running || pendingApproval === true) return null;
    return (
      <section className="tool-call-run-code-result" data-empty="true">
        <div className="tool-call-run-code-result-label">{label}</div>
        <p className="tool-call-run-code-result-empty">
          脚本执行完毕，但没有 return 任何结论。需要结果的话，让模型在代码末尾 return。
        </p>
        {view.logs.length > 0 && (
          <p className="tool-call-run-code-result-empty">
            这次执行有 {view.logs.length} 条日志，可在「详情」里查看。
          </p>
        )}
      </section>
    );
  }

  return (
    <section className="tool-call-run-code-result" data-failed={failed ? 'true' : undefined}>
      <div className="tool-call-run-code-result-label">
        <span>{label}</span>
        {/* 结构化失败卡替换掉了正文时，「N 字符」描述的是那份**被替换掉的**原始
            报文（例如一段被包在信封里的 JSON），用户根本看不到它——留着只会让人
            去找一段不存在的长文本。 */}
        {!showFailureCard && view.resultSizeLabel.length > 0 && (
          <span className="tool-call-run-code-result-size" title="结论体量">
            {view.resultSizeLabel}
          </span>
        )}
        {view.result.kind !== 'json' && <CopyBtn text={view.result.text} title="复制结论" />}
        {/* 被裁剪过才给入口：结论完整时按钮只会点了看到同一段文本。 */}
        {canLoadFull && fullResult?.status !== 'ready' && (
          <button
            type="button"
            className="tool-call-run-code-load-full"
            onClick={onLoadFullResult}
            disabled={fullResult?.status === 'loading'}
            title="结论被裁剪，可从网关取回完整全文"
          >
            {fullResult?.status === 'loading' ? '加载中…' : '查看完整结论'}
          </button>
        )}
      </div>
      {/* 「这次执行」说明排在结论正文之前：结论本身是一串没有主语的值，先给一句
          「跑了什么、结论有哪些字段」，用户才知道下面那些数字在说什么。 */}
      {view.resultContext.length > 0 && (
        <p className="tool-call-run-code-result-context">{view.resultContext}</p>
      )}
      {view.recoveredFromTruncation && (
        <p className="tool-call-run-code-recovered">
          输出在落库时被体积上限截断，以下是从截断内容中还原的字段（尾部可能缺失）。
        </p>
      )}
      {view.resultRecovered && (
        <p className="tool-call-run-code-recovered">
          结论超过长度上限，尾部的字段没能保留；下面是按最后一个完整值还原出来的部分。
        </p>
      )}
      {showFailureCard ? (
        <ToolFailurePreview output={view.failureCandidate} />
      ) : view.result.kind === 'json' ? (
        <RunCodeJsonResult value={view.result.value} text={view.result.text} />
      ) : view.result.diff ? (
        /*
         * unified diff 结论：`+` / `-` 的增删语义只有 diff 视图能表达。
         *
         * 判据在 view-model（`result.diff`，由 `looksLikeDiff` 算出）而不是这里：
         * 渲染期每帧扫一遍全文找 `@@` 是白花开销，而结论文本长度不可控。
         *
         * `unified` 而不是 `auto`：结论区嵌在消息列里，宽度有限，split 在窄屏会退化成
         * 两栏挤压；`minimal` chrome 去掉多余外框，与相邻的 markdown / 文本结论齐平。
         */
        <div className="tool-call-run-code-diff">
          <UnifiedCodeDiff
            diffText={view.result.text}
            chrome="minimal"
            maxHeight={360}
            viewMode="unified"
          />
        </div>
      ) : view.result.kind === 'markdown' ? (
        <div className="tool-call-run-code-markdown chat-markdown">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{view.result.text}</ReactMarkdown>
        </div>
      ) : (
        <pre className="tool-call-run-code-pre">{view.result.text}</pre>
      )}
      {/*
       * 完整结论追加在正文**之后**，不替换正文。
       *
       * 正文是「模型当时看到的那份」——它已经按形态渲染成 markdown / diff / 键值树，
       * 而落盘的全文是原始序列化串（未美化）。替换会把渲染质量拉回去，并存两份又
       * 浪费版面；追加则同时保留「模型依据什么下结论」与「完整数据长什么样」。
       */}
      {canLoadFull && fullResult?.status === 'missing' && (
        <p className="tool-call-run-code-result-empty">
          完整结论已过保留期（7 天）或未落盘，只能看到上面这段头部。
        </p>
      )}
      {canLoadFull && fullResult?.status === 'error' && (
        <p className="tool-call-run-code-result-empty">
          完整结论拉取失败，可点「查看完整结论」重试。
        </p>
      )}
      {canLoadFull && fullResult?.status === 'ready' && (
        <div className="tool-call-run-code-full-result">
          <div className="tool-call-run-code-result-label">
            <span>完整结论（{view.resultTruncatedChars} 字符）</span>
            <CopyBtn text={fullResult.text} title="复制完整结论" />
          </div>
          <pre className="tool-call-run-code-pre">{fullResult.text}</pre>
        </div>
      )}
    </section>
  );
}
