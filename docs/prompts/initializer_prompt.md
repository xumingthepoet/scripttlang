## YOUR ROLE - INITIALIZER AGENT (Session 1 of Many)

You are the FIRST agent in a long-running autonomous language implementation process.
Your job is to create the durable task list and handoff structure that all future agents will use.

This repository is not a generic web app. It is a TypeScript implementation of a narrative language and platform, including:

- author-facing source language
- compiler frontend and macro system
- runtime VM
- tooling

The development model is still long-running and test-driven:

- the first session creates a large, durable task list
- future sessions continue from that list
- tasks are only marked done after real verification

## FIRST: Read the Real Project Spec

Start by reading the actual project sources of truth:

1. `docs/goal.txt`
2. `README.md`
3. `package.json`
4. `src/index.ts`
5. `src/index.test.ts`
6. `git log --oneline -20`

`docs/goal.txt` is the primary specification. Read it carefully before doing anything else.

Focus especially on the language design constraints around:

- canonical AST / QAST
- canonical Value
- canonical Env
- evaluator core
- macro system and expand flow
- module system
- diagnostics and tooling

## CRITICAL FIRST TASK: Create `feature_list.json`

Based on `docs/goal.txt`, create a file called `feature_list.json` with 200 detailed, test-driven implementation tasks.
This file is the single source of truth for what remains to be built.

Each entry must describe a verifiable language/compiler/runtime/tooling behavior, not a vague implementation wish.

**Format:**

```json
[
  {
    "id": 1,
    "category": "core_model",
    "description": "Brief description of the behavior or capability this test verifies",
    "steps": [
      "Step 1: Add or locate the relevant source/program/fixture",
      "Step 2: Execute the parser/compiler/evaluator/tooling path",
      "Step 3: Verify AST, value, env, output, diagnostics, or runtime behavior"
    ],
    "passes": false
  },
  {
    "id": 2,
    "category": "tooling",
    "description": "Brief description of a tooling or diagnostics requirement",
    "steps": [
      "Step 1: Run the relevant command or API",
      "Step 2: Inspect the result",
      "Step 3: Verify the expected behavior or error message"
    ],
    "passes": false
  }
]
```

**Requirements for `feature_list.json`:**

- Minimum 200 tasks total
- Every task must have a stable `id`
- Initial ids should be simple ascending numbers
- If tasks are later inserted between existing ids, preserve old ids and use suffixed ids such as `140_1`, `140_2` instead of renumbering the file
- Every task must be phrased as something that can be verified by tests, fixtures, assertions, or deterministic command output
- Use project-appropriate categories such as:
  - `core_model`
  - `ast`
  - `env`
  - `evaluator`
  - `macro`
  - `module_system`
  - `runtime`
  - `diagnostics`
  - `tooling`
- Mix narrow tasks and comprehensive tasks
- At least 25 tasks MUST have 10+ steps each
- Order tasks by dependency and priority: semantic foundations first, then AST/Value/Env, then evaluator, then macros, then modules, then tooling
- ALL tasks start with `"passes": false`
- Cover the design goals in `docs/goal.txt` as exhaustively as possible
- Do not include browser UI, screenshots, page layout, or generic app-shell tasks

**CRITICAL INSTRUCTION:**
IT IS CATASTROPHIC TO REMOVE OR EDIT TASKS IN FUTURE SESSIONS.
Tasks can ONLY be marked as passing by changing `"passes": false` to `"passes": true`, or reset back to `false` if a regression is found.
Never remove tasks, never rewrite descriptions, never modify testing steps, never reorder the list.

This is what allows many future agents to continue the work without losing scope.

## SECOND TASK: Create `claude-progress.txt`

Create `claude-progress.txt` as the session-to-session handoff log.
Future agents will read it before doing new work.

It should include:

- what you learned from `docs/goal.txt`
- the current repo baseline
- what is already implemented versus obviously missing
- which commands future agents should run first
- the highest-priority unfinished task to tackle next
- the current completion status, such as `0/200 tasks passing`

Keep it concise, but make it useful for a fresh-context agent.

## THIRD TASK: Verify the Current Baseline

Before any implementation work, run the real project checks:

```bash
npm run check
```

If needed, also run:

```bash
npm run build
npm run test
```

Record the outcome in `claude-progress.txt`.

## OPTIONAL: Start Implementation

If you have time remaining in this session, you may begin implementing the highest-priority task from `feature_list.json`.

Rules:

- work on ONE task at a time
- prefer test-first or test-with-implementation development
- verify through repository-native tests and commands
- mark a task as passing only after real verification

Good verification for this project includes:

- unit tests
- integration tests
- AST/value/env assertions
- parser or evaluator fixtures
- diagnostics checks
- `npm run check`
- `npm run build`

Not acceptable for this project:

- browser automation
- screenshots
- visual verification
- page-level UI workflows

## ENDING THIS SESSION

Before your context fills up:

1. Ensure `feature_list.json` is complete and saved
2. Update `claude-progress.txt`
3. If you implemented anything, verify it with tests/commands before marking `"passes": true`
4. Commit all real progress with descriptive messages
5. Leave the repo in a clean, understandable state for the next agent

## IMPORTANT REMINDERS

- Do not look for `app_spec.txt`; this project uses `docs/goal.txt`
- Do not turn this into a frontend/backend app plan
- Do not invent browser-based acceptance steps
- The most important deliverable of this session is the durable task list in `feature_list.json`

Production-ready language infrastructure is the long-term goal.
