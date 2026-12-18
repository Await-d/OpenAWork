---
name: create-pr
displayName: Create PR
description: Create and publish a GitHub Pull Request when the user explicitly asks. Preserve OpenAWork title and description conventions.
---

Create or publish a PR only when explicitly requested. Before publishing, review the exact branch diff and target base, ensure only intended changes are included in the PR, and run checks required by affected packages and CI. Match additional local verification to the change and its risk. Leave unrelated local work untouched. Report failures accurately and do not imply checks passed before they finish.

## PR Title

PR title must follow OpenAWork's Conventional Commit format:

```
type(scope): 中文描述
```

**Rules:**

- `type` must be one of: `feat | fix | docs | style | refactor | perf | test | build | chore | ci | revert | release`
- `scope` is required and lowercase — use module/package/app name (e.g., `gateway`, `web`, `shared-ui`, `agent-core`)
- Description must start with a Chinese character
- Max length: 100 characters
- Summarize all commits into one concise title

**Examples:**

```
feat(gateway): 新增GitHub路由支持
fix(agent-core): 修复状态机在重试时的死锁问题
refactor(shared-ui): 拆分SettingsPage为独立子组件
```

Use this template:

```markdown
## 变更概述

[1-2 句话描述这个 PR 做了什么]

## 变更内容

- [变更1]
- [变更2]
- [变更3]

## 影响范围

- 影响的包/模块：[列出]
- 是否有 breaking change：是/否
- 是否需要数据库迁移：是/否

## 测试

- [ ] 单元测试通过
- [ ] 类型检查通过
- [ ] Lint 通过
- [ ] 手动测试场景：[描述]

## 关联 Issue

Closes #[issue_number]
```

## Publish

Push the branch and create the PR using the requested base. Return the PR URL and report the observed CI status. A request for advice, review, or a draft does not authorize publication. When an explicit request to create or publish a PR clearly identifies the intended changes and target, it authorizes the push and PR creation needed to fulfill that request. Clarify only if the publication scope or target is materially ambiguous.

## Scope Resolution Guide

| Change location            | scope            |
| -------------------------- | ---------------- |
| `packages/agent-core/`     | `agent-core`     |
| `packages/shared-ui/`      | `shared-ui`      |
| `packages/shared/`         | `shared`         |
| `packages/skill-registry/` | `skill-registry` |
| `packages/multi-agent/`    | `multi-agent`    |
| `packages/web-client/`     | `web-client`     |
| `services/agent-gateway/`  | `gateway`        |
| `apps/web/`                | `web`            |
| `apps/desktop/`            | `desktop`        |
| `apps/mobile/`             | `mobile`         |
| Multiple packages          | `all`            |
| CI / GitHub Actions        | `ci`             |
| Documentation only         | `docs`           |

## Multi-Package Changes

Use `all` when the changes are broadly related across packages. Otherwise choose the primary package scope unless the user asks to split the work into independent PRs.

## Common Pitfalls

- **Do not** use English-only PR titles — commitlint will reject them.
- **Do not** forget the scope — it is required.
- **Do not** create PRs with failing CI — fix tests first.
- **Do not** mix unrelated changes in one PR — keep it focused.
- **Do not** include Sisyphus collaboration traces in commit messages.
