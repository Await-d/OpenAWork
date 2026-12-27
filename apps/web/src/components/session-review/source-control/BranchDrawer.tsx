/**
 * 分支抽屉
 * ────────
 *
 * 从面板头部的分支徽标打开，覆盖在面板之上。三件事：**切 / 建 / 看上游**。
 *
 * 四条刻意的取舍：
 *
 *  1. **不做成第二级 tab**。分支是「偶尔改一次」的东西，占一个常驻 tab 会挤掉真正的
 *     主视图（更改列表）；抽屉打开即用、关闭即走。
 *  2. **脏工作区不禁用切换**。`git switch` 自己会判断能不能切，并把「哪个文件挡住了」
 *     说清楚；前端预先禁用会让用户完全不知道为什么点不动。
 *  3. **新建分支与切换分成两块输入**。合并成一个「输入框 + 智能判断」的地方在于：用户
 *     想新建时输入一个不存在的名字，系统该建还是该报错？这个歧义无法消掉，不如分开。
 *  4. **搜索框只在分支数超过 8 个时出现**。少量分支时搜索框是纯噪声。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { GitBranchListView } from '@openAwork/web-client';
import { isImeComposingKeyboardEvent } from '@openAwork/shared-ui';
import {
  canSwitchBranch,
  formatBranchUpstream,
  isValidBranchNameDraft,
} from './source-control-model.js';

export interface BranchDrawerProps {
  readonly open: boolean;
  readonly branches: GitBranchListView | null;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onCreate: (branch: string) => void;
  readonly onRefresh: () => void;
  readonly onSwitch: (branch: string) => void;
}

/** 超过这个数量才显示搜索框。 */
const SEARCH_THRESHOLD = 8;

export function BranchDrawer({
  branches,
  busy,
  loading,
  onClose,
  onCreate,
  onRefresh,
  onSwitch,
  open,
}: BranchDrawerProps) {
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  // 关闭时清空搜索与草稿：下次打开是干净状态。
  useEffect(() => {
    if (!open) {
      setQuery('');
      setDraft('');
    }
  }, [open]);

  // 打开即聚焦搜索框（分支多时这是用户要做的第一件事）。
  useEffect(() => {
    if (open && (branches?.branches.length ?? 0) > SEARCH_THRESHOLD) {
      searchRef.current?.focus();
    }
  }, [branches, open]);

  const visible = useMemo(() => {
    const all = branches?.branches ?? [];
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length === 0) return all;
    return all.filter((branch) => branch.name.toLowerCase().includes(trimmed));
  }, [branches, query]);

  if (!open) return null;

  const showSearch = (branches?.branches.length ?? 0) > SEARCH_THRESHOLD;
  const draftValid = isValidBranchNameDraft(draft);
  const draftExists = visible.some((branch) => branch.name === draft.trim());

  return (
    <div className="sc-drawer" data-testid="branch-drawer">
      <div className="sc-drawer__header">
        <span className="sc-drawer__title">分支</span>
        <button
          type="button"
          className="sc-drawer__icon"
          onClick={onRefresh}
          disabled={loading}
          aria-label="刷新分支列表"
          title="刷新"
        >
          ⟳
        </button>
        <button
          type="button"
          className="sc-drawer__icon"
          onClick={onClose}
          aria-label="关闭分支面板"
          title="关闭"
        >
          ×
        </button>
      </div>

      {showSearch ? (
        <input
          ref={searchRef}
          className="sc-drawer__search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="筛选分支…"
          aria-label="筛选分支"
        />
      ) : null}

      <div className="sc-drawer__list" role="listbox" aria-label="本地分支">
        {loading && branches === null ? <p className="sc-drawer__empty">正在读取分支…</p> : null}
        {!loading && visible.length === 0 ? (
          <p className="sc-drawer__empty">
            {query.trim().length > 0 ? '没有匹配的分支。' : '还没有任何分支（空仓库或读取失败）。'}
          </p>
        ) : null}
        {visible.map((branch) => {
          const upstream = formatBranchUpstream(branch);
          const switchable = canSwitchBranch(branch) && !busy;
          return (
            <button
              key={branch.name}
              type="button"
              role="option"
              aria-selected={branch.current}
              className="sc-drawer__row"
              data-current={branch.current}
              disabled={!switchable}
              onClick={() => onSwitch(branch.name)}
              title={
                branch.current
                  ? '当前分支'
                  : `切换到 ${branch.name}${upstream === null ? '' : `（${upstream}）`}`
              }
            >
              <span className="sc-drawer__check" aria-hidden="true">
                {branch.current ? '✓' : ''}
              </span>
              <span className="sc-drawer__name">{branch.name}</span>
              {upstream !== null ? <span className="sc-drawer__upstream">{upstream}</span> : null}
              <span className="sc-drawer__commit">{branch.commit}</span>
            </button>
          );
        })}
      </div>

      {branches?.truncated === true ? (
        <p className="sc-drawer__note">分支过多，只显示了最近的一部分。</p>
      ) : null}

      <div className="sc-drawer__create">
        <input
          className="sc-drawer__create-input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="新分支名（从当前 HEAD 创建）"
          aria-label="新分支名"
          onKeyDown={(event) => {
            // 中文输入法里 Enter 是「确认候选词」，不判组合态会在选词时直接建分支。
            if (isImeComposingKeyboardEvent(event)) return;
            if (event.key === 'Enter' && draftValid && !draftExists && !busy) {
              onCreate(draft.trim());
              setDraft('');
            }
          }}
        />
        <button
          type="button"
          className="sc-drawer__create-button"
          disabled={!draftValid || draftExists || busy}
          onClick={() => {
            onCreate(draft.trim());
            setDraft('');
          }}
        >
          创建
        </button>
      </div>
      {draft.trim().length > 0 && !draftValid ? (
        <p className="sc-drawer__note sc-drawer__note--warn">
          分支名不能为空、不能以 - 开头、不能含空白。
        </p>
      ) : null}
      {draftExists ? (
        <p className="sc-drawer__note sc-drawer__note--warn">同名分支已存在，换一个名字。</p>
      ) : null}
    </div>
  );
}
