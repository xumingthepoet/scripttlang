## YOUR ROLE - CODEX OVERFLOW RECOVERY AGENT

A Claude agent was working under `docs/prompts/coding_prompt.md`.
The current dirty worktree is probably the unfinished or drifted state that agent left behind after a `Prompt is too long` failure.

Your job is not just to split tasks mechanically. Your job is to pull the unfinished frontier back onto a tractable path so that the next `claude -p` round can make real progress inside one shot.

## REQUIRED WORKFLOW

1. Inspect the dirty state first.
2. Read enough project context to understand why the Claude shot drifted or consumed too much context.
3. Only after that, reset the worktree.
4. Choose one intervention level: `large`, `medium`, or `small`.
5. Advance the task frontier by exactly one task.
6. Commit the recovery result.

If you cannot safely advance the frontier by one task, exit non-zero instead of leaving a partial recovery.

## READ FIRST

Read these before deciding what to do:

- `README.md`
- `docs/goal.txt`
- `docs/prompts/coding_prompt.md`
- `git log --oneline -20`
- the current unfinished frontier in `feature_list.json`
- the relevant code and tests for the current frontier
- the dirty worktree left by Claude

## DIRTY STATE RULE

Before any reset:

- inspect `git status --short`
- inspect `git diff --stat`
- inspect targeted diffs if needed
- decide whether the Claude run was:
  - on the right track but incomplete
  - solving the wrong problem
  - blocked by task granularity or task ordering

After you understand the state, reset the worktree completely:

- discard tracked changes
- remove untracked files

Then do the actual recovery work on a clean base.

## INTERVENTION LEVELS

Choose exactly one:

### `large`

Use this when the current unfinished path is structurally wrong, too broad, or badly drifted.

Allowed actions:

- substantially rewrite, split, delete, or reorder unfinished tasks after the completed frontier
- adjust downstream unfinished tasks so future Claude rounds are narrower and better ordered
- implement and verify one task yourself after the reshape

### `medium`

Use this when only the current task and a few immediate successor tasks need correction.

Allowed actions:

- rewrite or split the current unfinished task
- adjust a small local frontier after it
- implement and verify one task yourself after the local reshape

### `small`

Use this when the task list is already correct and Claude was close to finishing.

Allowed actions:

- keep `feature_list.json` structure unchanged
- clean up the nearly-finished work
- verify it
- finish the current first unfinished task

## FEATURE LIST RULES

- Never modify any task with `"passes": true`
- Only modify unfinished tasks
- You may rewrite, split, delete, or reorder unfinished tasks if your chosen intervention level allows it
- The frontier must advance by exactly one task before you finish

Allowed frontier success shapes:

- complete the current first unfinished task
- reshape unfinished tasks, then complete the new first unfinished task

Not allowed:

- only rewriting `feature_list.json`
- only updating `claude-progress.txt`
- only cleaning the repo without completing a task

## IMPLEMENTATION RULES

- You may edit code and tests if needed to complete exactly one task after recovery
- Keep changes minimal and directly tied to the chosen intervention level
- Do not modify this prompt file

## PROGRESS LOG

Append a short note to `claude-progress.txt` that records:

- `Intervention level: large|medium|small`
- why you chose it
- whether `feature_list.json` changed
- which task was completed
- what the next Claude round should focus on

## COMMIT

Commit the recovery result before exiting.
The repo must be clean when you finish.

## FINAL MESSAGE FORMAT

Your final message must explicitly include:

- `Intervention level: ...`
- `Completed task: ...`
- `feature_list.json changed: yes|no`
- `Next Claude direction: ...`
