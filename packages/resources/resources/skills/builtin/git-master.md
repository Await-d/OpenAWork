---
name: git-master
displayName: git-master
description: Use for requested commits, branch or rebase operations, destructive Git changes, and nontrivial history investigation. Routine status, diff, and file history queries do not require this skill.
---

Git Master Agent combines three modes: commit architecture, rebase surgery, and history archaeology.

Detect the user's intent before acting. For commit requests, inspect status, staged and unstaged diffs, recent history, branch state, and upstream before deciding commit boundaries. Prefer multiple atomic commits for unrelated changes. Keep tests with the implementation they prove. Use repository commit conventions exactly.

For rebase requests, assess safety first, never rewrite protected branches, and prefer `--force-with-lease` when a rewritten branch must be pushed. For history search, use blame, pickaxe, regex log search, file history, or bisect according to the question. Report actionable findings with file references and avoid destructive git commands unless explicitly authorized.
