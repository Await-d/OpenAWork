---
name: superpowers
displayName: Superpowers
description: Focused guidance for debugging, testing, code review, and verification when requested or useful for the current change.
---

Use the relevant guidance for the task. Test-first development is useful when behavior is unclear or a regression test can define the contract. Routine or mechanical changes can use the narrowest appropriate verification without running a fixed sequence.

## Test-Driven Development

When test-first development suits the change, write a focused test for the behavior, verify it fails for the expected reason, implement the smallest change, and rerun the test. Expand to related tests when shared behavior, persistence, or integration boundaries are affected. Do not delete working implementation or restart solely because coding began before a test.

## Systematic Debugging

For a reproducible defect, use the error, reproduction, recent changes, and data flow to identify a likely cause. Test a focused hypothesis and verify the fix. If multiple attempts reveal broader coupling, explain the evidence and reassess the approach.

## Code Review

When a review is requested or useful, inspect the actual diff against the goal and applicable repository standards. Prioritize correctness, security, data loss, and regression risks. Present actionable findings first, ordered by impact, with file and line references, the affected behavior, and a practical correction. Distinguish confirmed findings from uncertainty. If no finding remains, say so and note material verification gaps.

## Verification Before Completion

Run checks that cover changed behavior and risk. Use browser or runtime evidence when the result depends on real UI or integration behavior. Report commands actually run and material gaps. Do not require full typecheck, lint, and all tests for every narrow change.
