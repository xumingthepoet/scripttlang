# scriptlang-ts

TypeScript implementation of the ScriptLang compiler frontend, normalization pipeline, IR lowering, environment model, and evaluator.
The XML surface embeds JavaScript code chunks; the project should reuse existing JavaScript execution infrastructure instead of inventing a second bespoke embedded-language interpreter.

Keep this document current. When the project structure, pipeline entrypoints, or layering guidance changes, update `README.md` in the same change.

## What To Read First

- `docs/goal.txt`: source of truth for language semantics and pipeline requirements
- `feature_list.json`: durable task list; only update `"passes"`
- `docs/feature_list_milestone1.json`: archived milestone 1 task ledger; do not keep editing it as the active backlog
- `claude-progress.txt`: session handoff log; append targeted notes, do not rewrite it

## Project Shape

- `src/parser`: XML surface syntax parser that builds CST with stable spans
- `src/qast`: CST -> QAST lowering plus QAST types and serialization helpers
- `src/validate`: structural validation over lowered QAST
- `src/eval`: canonical evaluator core split by subsystem (evaluator, runtime, quote, js-helpers); shared by compile, macro, and runtime phases
- `src/env`: lexical environment frames split by subsystem (hygiene, frames, values, callables, modules, context); scope entry helpers, symbol/module registration
- `src/normalize`: expanded QAST -> normalized AST pass split by subsystem (code-surface, inline-attrs, node-normalize, builders); strips compile-only nodes and rewrites code surface
- `src/ir`: normalized AST -> IR lowering, artifact types, serialization, and save
- `src/pipeline`: end-to-end `compileSource()` / `compileSources()` pipeline returning stable artifacts; includes compile-env, expand, lint, and module-artifacts
- `src/value`: runtime value types shared by evaluator and tests
- `src/ast`: stable public AST helper API (`AstApi`) for macro authors; wraps `__ast_op__` primitive
- `src/stdlib`: kernel standard library shipped as XML source (`stdlib.xml`)
- `src/tooling`: CLI-facing utilities — REPL (`repl.ts`), run driver (`run.ts`), formatter (`format.ts`), diagnostic printer (`diagnostics.ts`), JS bridge (`js.ts`)
- `src/utils`: shared low-level helpers such as source span tracking

Most directories keep tests beside implementation files. When changing behavior, start with the nearest `*.test.ts`.

## Layering

Keep the architecture one-way:

`parser` -> `qast` -> `validate` -> `eval` / `normalize` -> `ir` -> `pipeline`

Practical rules:

- `parser` only knows XML/CST concerns; it should not depend on QAST or evaluation semantics
- `qast` lowering maps syntax into canonical node shapes and preserves spans; avoid phase-specific execution logic here
- `validate` reports structural and semantic problems without owning later-stage transformations
- `eval` is the semantic kernel; compile, macro, and runtime behavior should differ through context/capabilities, not forked evaluator copies
- `normalize` removes compile-time sugar and produces the AST shape expected by IR lowering
- `ir` should depend on normalized/core forms, not raw XML or CST details
- `pipeline` is the orchestration layer; it wires stages together and returns artifacts, but should not absorb stage-specific logic

## Main Data Flow

The intended compile pipeline is:

`XML source -> CST -> QAST (parsed AST) -> validate -> compile evaluation -> macro expansion -> normalized AST -> IR`

Current entrypoints:

- `src/parser/index.ts`: `parseXml()`
- `src/qast/lower.ts`: `lowerFile()`
- `src/validate/index.ts`: `validateQast()`
- `src/eval/index.ts`: re-exports from `evaluator.ts`, `runtime.ts`, `quote.ts`, `js-helpers.ts` — `evaluate()`, `makeCompileCtx()`, `makeRuntimeCtx()`, runtime execution helpers
- `src/env/index.ts`: re-exports from `hygiene.ts`, `frames.ts`, `values.ts`, `callables.ts`, `modules.ts`, `context.ts` — `emptyEnv()`, `makeFrame()`, lookup helpers
- `src/normalize/index.ts`: `normalizeQast()` — re-exports code-surface canonicalizers
- `src/ir/lower.ts`: IR lowering
- `src/pipeline/index.ts`: `compileSource()`, `compileSources()`, `printPipelineArtifact()`

If you are unsure where a task belongs, trace it through `src/pipeline/index.ts` first, then drop into the owning stage.

## Working Notes For Agents

- Prefer targeted reads over broad searches; large files are intentionally constrained by the prompt
- Before implementing new work, inspect `git status`, current diffs, and the first unfinished task in `feature_list.json`
- When updating `feature_list.json`, change only the relevant `"passes"` field
- When updating `claude-progress.txt`, append concise progress notes and verification commands
- If behavior spans multiple layers, add or update the narrowest tests that prove the stage contract and then run `npm run check`

## Scripts

- `npm run build`: compile TypeScript into `dist/`
- `npm run lint`: run ESLint
- `npm run format`: check formatting with Prettier
- `npm run format:write`: apply Prettier formatting
- `npm run test`: run tests once
- `npm run coverage`: run tests with coverage output
- `npm run check`: run lint, format check, and tests
