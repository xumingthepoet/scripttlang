/**
 * Canonical evaluator core — implementation.
 *
 * The evaluate() function is the single semantic kernel shared by compile, macro,
 * and runtime phases.  It dispatches on QAST node kind using only:
 *   - ctx.phase        (to branch on phase-specific behaviour)
 *   - ctx.capabilities (to enforce which nodes are legal per phase)
 *   - ctx.handlers     (to perform side-effects)
 *   - ctx.env          (the canonical Env from §6.3)
 *
 * All other logic — scope management, value binding, control flow — is
 * identical across phases.
 *
 * Per goal.txt §22.3, compile block uses "last value" semantics:
 *   - code: last expression in block is the block value
 *   - if: last value of the taken branch, or null
 *   - while: always null (side effects only)
 *   - break/continue/return/end: control-flow signal, not a value
 *   - file/module body: final value is ignored
 */

import type { QAst } from "../qast/types.js";
import {
  isCompileBlock,
  isModule,
  isScript,
  isFunction,
  isMacro,
  isAttr,
  isVar,
  isTemp,
  isIf,
  isWhile,
  isForEach,
  isBreak,
  isContinue,
  isReturn,
  isEnd,
  isText,
  isInput,
  isCall,
  isGoto,
  isCode,
  isAlias,
  isImport,
  isRequire,
  isUse,
  isGroup,
  isQuote,
  isUnquote,
} from "../qast/types.js";
import { QAST_KIND } from "../qast/types.js";

import type { Env } from "../env/types.js";
import {
  PHASE,
  setTemp,
  setAttr,
  setVar,
  registerFunction,
  registerScript,
  registerMacro,
  registerModule,
  registerAlias,
  registerImportedFunction,
  requireModule,
  recordUse,
  enterModule,
  enterFunction,
  enterScript,
  enterLoop,
  isInsideLoop,
  enterCompileBlock,
  envForPhase,
  FRAME_TYPE,
  isValueBound,
  currentFrame,
  isCallableBound,
  getScript,
  getScriptDefiningModule,
  setModuleContext,
} from "../env/index.js";

import type { Value } from "../value/types.js";
import {
  vNull,
  vString,
  vAst,
  vFunctionRef,
  vScriptRef,
  getValueType,
} from "../value/types.js";
import { isFRef, isScriptRef } from "../qast/types.js";
import { evalCodeWithSpan } from "./code-resolution.js";
import { lowerQuote } from "./quote.js";
import {
  EvalCodeError,
  advanceRuntimePc,
  applyInputTransform,
  buildAutosaveSnapshot,
  buildCallStack,
  buildScriptStack,
  currentScriptId,
  emitRuntimeEvent,
  emitRuntimeTrace,
  exitCurrentRuntimeScript,
  pushRuntimeFrame,
  runtimeScriptBodyNodes,
  unresolvedScriptLookupMessage,
  withPendingInput,
} from "./runtime.js";

import type { EvalCtx, EvalSignal, EvalHandlers } from "./types.js";
import { isSignal } from "./types.js";
export {
  isSignal,
  signalValue,
  COMPILE_CAPABILITIES,
  MACRO_CAPABILITIES,
  RUNTIME_CAPABILITIES,
} from "./types.js";
// PHASE comes from env (not re-exported from types.ts)
export { PHASE } from "../env/index.js";

import { COMPILE_CAPABILITIES, MACRO_CAPABILITIES } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Capability checking
// ─────────────────────────────────────────────────────────────────────────────

/** Throw if the given node kind is not in ctx.capabilities. */
function requireCapability(ctx: EvalCtx, kind: string, label?: string): void {
  if (!ctx.capabilities.has(kind)) {
    const where = label ? ` at "${label}"` : "";
    throw new Error(
      `[${ctx.phase}] Node kind "${kind}"${where} is not permitted in the ${ctx.phase} phase`,
    );
  }
}

function visibleCallableVariant(
  env: Env,
  name: string,
): "function" | "macro" | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    const local = frame.locals.get(name);
    if (local !== undefined) {
      return local.variant === "macro" ? "macro" : "function";
    }
    if (frame.imports.get(name) !== undefined) {
      return "function";
    }
    if (
      env.currentModule !== null &&
      frameDefinesCurrentModule(frame, env.currentModule.absoluteName)
    ) {
      return undefined;
    }
  }
  return undefined;
}

function hasVisibleScript(env: Env, name: string): boolean {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.scripts.has(name)) {
      return true;
    }
    if (
      env.currentModule !== null &&
      frameDefinesCurrentModule(frame, env.currentModule.absoluteName)
    ) {
      return false;
    }
  }
  return false;
}

function frameDefinesCurrentModule(
  frame: Env["frames"][number],
  moduleAbsoluteName: string,
): boolean {
  return (
    frame.frameType === FRAME_TYPE.MODULE &&
    frame.modules.get(frame.name ?? "") !== undefined &&
    "node" in frame.modules.get(frame.name ?? "")! &&
    (frame.modules.get(frame.name ?? "")! as { absoluteName: string })
      .absoluteName === moduleAbsoluteName
  );
}

/** True when a name is bound as a value but NOT as a var (temps / args / attrs only).
 *  Used to detect namespace collisions between var declarations and other value bindings. */
function hasNonVarValueBound(env: Env, name: string): boolean {
  // Check temps
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.temps.has(name)) return true;
  }
  // Check compileTemps (compile/macro phase only)
  if (env.phase !== PHASE.RUNTIME) {
    if (env.compileTemps.has(name)) return true;
    for (const outer of env.compileTempsStack) {
      if (outer.has(name)) return true;
    }
  }
  // Check args
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.args.has(name)) return true;
  }
  // Check attrs (FILE/MODULE frames only)
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (
      (frame.frameType === FRAME_TYPE.FILE ||
        frame.frameType === FRAME_TYPE.MODULE) &&
      frame.attrs.has(name)
    )
      return true;
  }
  return false;
}

function hasVisibleVarBound(env: Env, name: string): boolean {
  if (env.currentModule !== null) {
    for (let i = env.frames.length - 1; i >= 0; i--) {
      const frame = env.frames[i]!;
      if (frameDefinesCurrentModule(frame, env.currentModule.absoluteName)) {
        return frame.vars.has(name);
      }
    }
    return false;
  }
  const fileFrame = env.frames[0];
  return fileFrame?.vars.has(name) ?? false;
}

/**
 * Extract the source span from a QAst node for use in error context.
 *
 * Per goal.txt §29.3 and Task 105: compile-phase errors must carry the source
 * span of the node where the error originated, so that diagnostics can point
 * to the exact line/column of the problem.
 *
 * Task 104: also capture the enclosing script id, source file, and call stack
 * for full runtime context.
 */
function nodeSpan(node: QAst): { line: number; col: number; offset: number } {
  const line = node.meta.span.start.line;
  const col = node.meta.span.start.col;
  const offset =
    (node.meta.span as { offsets?: { start: number } }).offsets?.start ?? 0;
  return { line, col, offset };
}

// ─────────────────────────────────────────────────────────────────────────────
// Core eval function
// ─────────────────────────────────────────────────────────────────────────────

function beginSiblingScope(ctx: EvalCtx): {
  readonly ctx: EvalCtx;
  readonly parentFrameIndex: number;
} {
  const parentFrameIndex = ctx.env.frames.length - 1;
  const activeFrame = ctx.env.frames[parentFrameIndex] ?? ctx.env.frames[0]!;
  return {
    parentFrameIndex,
    ctx: {
      ...ctx,
      env: Object.freeze({
        ...ctx.env,
        frames: Object.freeze([...ctx.env.frames, activeFrame]),
      }),
    },
  };
}

function keepSiblingScopeActive(
  ctx: EvalCtx,
  activeFrameIndex: number,
): EvalCtx {
  const frames = [...ctx.env.frames];
  const [activeFrame] = frames.splice(activeFrameIndex, 1);
  if (activeFrame !== undefined) {
    frames.push(activeFrame);
  }
  return {
    ...ctx,
    env: Object.freeze({
      ...ctx.env,
      frames: Object.freeze(frames),
    }),
  };
}

function endSiblingScope(ctx: EvalCtx, parentFrameIndex: number): EvalCtx {
  const frames = [...ctx.env.frames];
  const activeFrame = frames.pop();
  if (activeFrame !== undefined && parentFrameIndex >= 0) {
    frames[parentFrameIndex] = activeFrame;
  }
  return {
    ...ctx,
    env: Object.freeze({
      ...ctx.env,
      frames: Object.freeze(frames),
    }),
  };
}

/**
 * Evaluate a QAST node in the given context and environment.
 *
 * This is the SINGLE canonical evaluator core.  It is called identically from
 * compile, macro, and runtime entrypoints; the only differences flow from
 * ctx.phase, ctx.capabilities, and ctx.handlers.
 *
 * Named `evaluate` (not `eval`) because `eval` is a restricted identifier
 * in strict-mode JavaScript and cannot be used as a function name.
 *
 * @returns { value, ctx } where value is a Value, EvalSignal, or vNull()
 *          and ctx carries any accumulated env changes for use by callers.
 */
export async function evaluate(
  node: QAst,
  ctx: EvalCtx,
): Promise<{ value: Value | EvalSignal; ctx: EvalCtx }> {
  // ── Sync env phase with ctx phase ──────────────────────────────────────────
  // Per goal.txt §6.4 and Task 58: compile temps must stay out of runtime state.
  // When the same evaluator core is reused across phases (e.g. REPL), the env's
  // phase must track ctx.phase so that setTemp/getValue route correctly.
  // envForPhase is a no-op when the phase is already correct.
  const env = envForPhase(ctx.env, ctx.phase);
  ctx = { ...ctx, env };

  // ── File / root ─────────────────────────────────────────────────────────
  if (node.kind === QAST_KIND.FILE) {
    // Per goal.txt §7.4: file-top temps do NOT automatically enter module bodies.
    //
    // Strategy:
    //   Phase 1: attrs + file-scope vars → stored directly in FILE frame
    //   Phase 2: compile-time items (temp, code, if, while, etc.) → evaluated in a
    //             COMPILE_BLOCK frame, which is DISCARDED after Phase 2. This
    //             prevents file-top temps from leaking into module bodies.
    //   Phase 3: module-defining items (module, function, macro, script, alias,
    //             import, require, use) → evaluated in FILE frame, persist in compileEnv.
    //
    // File-scope vars persist in the FILE frame. Module-scope vars are stored
    // in their own MODULE frame when module bodies are evaluated.
    const compileBlock = node.children[0];
    if (!compileBlock) return { value: vNull(), ctx };

    const attrNodes: QAst[] = [];
    const varNodes: QAst[] = [];
    const moduleDefiningItems: QAst[] = [];
    const compileTimeItems: QAst[] = [];

    for (const child of compileBlock.children) {
      if (isAttr(child)) {
        attrNodes.push(child);
      } else if (isVar(child)) {
        // File-scope vars persist in the FILE frame.
        varNodes.push(child);
      } else if (
        isModule(child) ||
        isFunction(child) ||
        isMacro(child) ||
        isScript(child) ||
        isAlias(child) ||
        isImport(child) ||
        isRequire(child) ||
        isUse(child)
      ) {
        moduleDefiningItems.push(child);
      } else {
        compileTimeItems.push(child);
      }
    }

    // Phase 1a: evaluate attrs directly in FILE frame.
    for (const attrNode of attrNodes) {
      const { value: av, ctx: attrCtx } = await evaluate(attrNode, ctx);
      ctx = attrCtx;
      if (isSignal(av)) return { value: av, ctx };
    }

    // Phase 1b: evaluate file-scope var declarations directly in FILE frame.
    for (const varNode of varNodes) {
      const { value: vv, ctx: varCtx } = await evaluate(varNode, ctx);
      ctx = varCtx;
      if (isSignal(vv)) return { value: vv, ctx };
    }

    // Phase 2: wrap compile-time items in a COMPILE_BLOCK frame and evaluate.
    // Discard the COMPILE_BLOCK frame afterward (isolates file-top temps).
    if (compileTimeItems.length > 0) {
      const blockFrameEnv = enterCompileBlock(ctx.env);
      const blockCtx = { ...ctx, env: blockFrameEnv };
      const { value: blockResult, ctx: blockResultCtx } = await evalSeq(
        compileTimeItems,
        blockCtx,
      );
      if (isSignal(blockResult)) return { value: blockResult, ctx };
      // Discard COMPILE_BLOCK frame (frames[1] of blockResultCtx.env) while
      // preserving Phase 1's FILE frame and Phase 3's MODULE frames.
      // Phase 3 already updated ctx.env with any MODULE frames.
      const blockFrames = blockResultCtx.env.frames;
      if (blockFrames.length >= 2) {
        const preservedFrames = Object.freeze([
          blockFrames[0]!,
          ...ctx.env.frames.slice(1),
        ]);
        ctx = {
          ...ctx,
          env: Object.freeze({
            ...ctx.env,
            frames: preservedFrames,
          }),
        };
      }
    }

    // Phase 3a: register all module-defining items in the FILE frame.
    // Callable bodies are NOT evaluated here in runtime phase (capability not allowed).
    // In compile/macro phase, function/macro bodies ARE evaluated here (null return).
    // In runtime phase, this step is skipped — compileEnv already has all callables
    // registered; Phase 3b handles body evaluation directly.
    const fileScope = beginSiblingScope(ctx);
    let fileCtx = fileScope.ctx;

    if (ctx.phase !== PHASE.RUNTIME) {
      for (const item of moduleDefiningItems) {
        const activeFrameIndex = fileCtx.env.frames.length - 1;
        const { value: iv, ctx: itemCtx } = await evaluate(item, fileCtx);
        fileCtx = keepSiblingScopeActive(itemCtx, activeFrameIndex);
        if (isSignal(iv)) return { value: iv, ctx };
      }
    }

    // Phase 3b: evaluate callable bodies (function, macro, script) in source order.
    // In compile/macro phase: function/macro bodies are evaluated here (via evaluate).
    //   Script bodies: evaluate (pushes SCRIPT frame, evaluates in runtime).
    // In runtime phase: script bodies use evaluate; function/macro bodies use evalSeq
    //   directly to bypass the function-node capability check (functions are pre-
    //   registered in compileEnv and invoked via call nodes, not evaluate(fn, ctx)).
    //
    // NOTE: previously, re-registering was idempotent (overwrote the existing entry).
    // With Task 71 duplicate checks, we must skip re-registration when the callable
    // is already registered. We still evaluate the body to maintain compile-time effects.
    for (const item of moduleDefiningItems) {
      if (isFunction(item) || isMacro(item)) {
        const name = item.attrs.get("name") as string | undefined;
        const alreadyRegistered = name && isCallableBound(fileCtx.env, name);
        if (ctx.phase === PHASE.RUNTIME) {
          const activeFrameIndex = fileCtx.env.frames.length - 1;
          // In runtime phase, function/macro nodes are not runtime-capable.
          // Directly evaluate the body via evalSeq (the callable is pre-registered
          // in compileEnv from the compile phase).
          const { value: lv, ctx: bodyCtx } = await evalSeq(
            item.children,
            fileCtx,
          );
          fileCtx = keepSiblingScopeActive(bodyCtx, activeFrameIndex);
          if (isSignal(lv)) return { value: lv, ctx };
        } else if (alreadyRegistered) {
          const activeFrameIndex = fileCtx.env.frames.length - 1;
          // Callable already registered in Phase 3a; skip re-registration but
          // still evaluate the body to maintain compile-time effects.
          const bodyCtx = { ...fileCtx, env: fileCtx.env };
          const { value: lv, ctx: bodyResultCtx } = await evalSeq(
            item.children,
            bodyCtx,
          );
          fileCtx = keepSiblingScopeActive(bodyResultCtx, activeFrameIndex);
          if (isSignal(lv)) return { value: lv, ctx };
        } else {
          const activeFrameIndex = fileCtx.env.frames.length - 1;
          // First registration — call evaluate which will register the callable.
          const { value: iv, ctx: itemCtx } = await evaluate(item, fileCtx);
          fileCtx = keepSiblingScopeActive(itemCtx, activeFrameIndex);
          if (isSignal(iv)) return { value: iv, ctx };
        }
      } else if (isScript(item)) {
        if (ctx.phase === PHASE.RUNTIME) {
          const activeFrameIndex = fileCtx.env.frames.length - 1;
          const { value: iv, ctx: itemCtx } = await evaluate(item, fileCtx);
          fileCtx = keepSiblingScopeActive(itemCtx, activeFrameIndex);
          if (isSignal(iv)) return { value: iv, ctx };
        }
      }
    }

    ctx = endSiblingScope(fileCtx, fileScope.parentFrameIndex);

    return { value: vNull(), ctx };
  }

  // ── Compile block (file-top, module body, macro body) ────────────────────
  if (isCompileBlock(node)) {
    requireCapability(ctx, node.kind);
    return await evalSeq(node.children, ctx);
  }

  // ── Module declaration ───────────────────────────────────────────────────
  if (isModule(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <module> missing name attribute");

    // Namespace separation (goal.txt §12.1, Task 63): module names must not
    // collide with value names in the same scope to avoid author confusion.
    if (isValueBound(ctx.env, name)) {
      throw new Error(
        `[eval] cannot define module "${name}"; a value with this name ` +
          `already exists in the current scope`,
      );
    }

    // Per goal.txt and Task 71: report duplicate module definitions with
    // namespace-aware errors. Check if a module/alias with this name already
    // exists in the module namespace.
    if (currentFrame(ctx.env).modules.has(name)) {
      const existing = (() => {
        const entry = currentFrame(ctx.env).modules.get(name);
        return entry && "node" in entry ? "module" : "alias";
      })();
      throw new Error(
        `[eval] cannot define module "${name}"; a ${existing} with this name ` +
          `already exists in the current scope`,
      );
    }

    const loc = node.meta.span.start;
    const parentAbsoluteName = ctx.env.currentModule?.absoluteName;
    const absoluteName =
      parentAbsoluteName !== undefined ? `${parentAbsoluteName}.${name}` : name;
    const moduleRef = {
      node,
      name,
      absoluteName,
      loc: { line: loc.line, col: loc.col },
    };

    // Register the module definition in the current (FILE) frame's namespace.
    // This makes the module visible to frame-chain lookups from child scopes.
    // enterModule will additionally push a MODULE frame for the module body's scope.
    const withModuleDef = registerModule(ctx.env, moduleRef);
    const innerEnv = enterModule(withModuleDef, moduleRef);
    const innerCtx = { ...ctx, env: innerEnv };

    // Two-phase evaluation of module children:
    //
    // Phase 1 (attrs): attr nodes → stored in MODULE frame.
    //
    // Phase 2 (register all): ALL moduleDefiningItems are evaluated in
    //   MODULE frame. This includes nested MODULEs (which get their own
    //   MODULE frame pushed), and all other items (alias, import, require,
    //   use, function, macro, script). Callable bodies are NOT evaluated
    //   (function/macro handlers skip body eval in compile phase).
    //
    // Phase 3a (non-callable FILE-level items): ONLY non-MODULE, non-callable
    //   items (alias, import, require, use) are evaluated in the FILE frame.
    //   MODULE items are SKIPPED here because Phase 2 already entered them
    //   and processed their children. This prevents double-frame creation.
    //
    // Phase 3b (callable bodies): function/macro/script bodies are evaluated
    //   in source order. In compile/macro phase, function/macro bodies are
    //   NOT evaluated (null); script bodies ARE evaluated in runtime phase.
    //
    // This ordering ensures:
    //   - All callables in a scope are registered before any body is resolved.
    //   - Module-level compile-time items (temp, code) see all callables.
    //   - Forward references within a scope always work.
    //   - No double-MODULE-frame creation for nested modules.
    const attrNodes: QAst[] = [];
    const compileTimeItems: QAst[] = [];
    const moduleDefiningItems: QAst[] = [];

    for (const child of node.children) {
      if (isAttr(child)) {
        attrNodes.push(child);
      } else if (
        isTemp(child) ||
        isCode(child) ||
        isIf(child) ||
        isWhile(child) ||
        isForEach(child) ||
        isBreak(child) ||
        isContinue(child) ||
        isGroup(child) ||
        isCompileBlock(child)
      ) {
        compileTimeItems.push(child);
      } else if (isVar(child)) {
        // var is a module-level runtime global — evaluate and store in MODULE frame.
        compileTimeItems.push(child);
      } else {
        // isModule | isFunction | isMacro | isScript | isAlias | isImport |
        // isRequire | isUse
        moduleDefiningItems.push(child);
      }
    }

    const moduleScope = beginSiblingScope(innerCtx);
    let scopedModuleCtx = moduleScope.ctx;

    // Phase 1: attrs in MODULE frame.
    for (const attrNode of attrNodes) {
      const activeFrameIndex = scopedModuleCtx.env.frames.length - 1;
      const { value: av, ctx: attrCtx } = await evaluate(
        attrNode,
        scopedModuleCtx,
      );
      if (isSignal(av)) return { value: av, ctx };
      scopedModuleCtx = keepSiblingScopeActive(attrCtx, activeFrameIndex);
    }

    // Phase 2: register all moduleDefiningItems (including nested MODULEs) in
    // MODULE frame. Callable bodies are NOT evaluated (compile phase skips them).
    for (const item of moduleDefiningItems) {
      const activeFrameIndex = scopedModuleCtx.env.frames.length - 1;
      const { value: iv, ctx: itemCtx } = await evaluate(item, scopedModuleCtx);
      if (isSignal(iv)) return { value: iv, ctx };
      scopedModuleCtx = keepSiblingScopeActive(itemCtx, activeFrameIndex);
    }

    // Phase 3: compile-time items in MODULE frame (persist; callable bodies see them).
    for (const ctItem of compileTimeItems) {
      const activeFrameIndex = scopedModuleCtx.env.frames.length - 1;
      const { value: cv, ctx: ctCtx } = await evaluate(ctItem, scopedModuleCtx);
      if (isSignal(cv)) return { value: cv, ctx };
      scopedModuleCtx = keepSiblingScopeActive(ctCtx, activeFrameIndex);
    }

    const finishedModuleCtx = endSiblingScope(
      scopedModuleCtx,
      moduleScope.parentFrameIndex,
    );

    // Propagate the completed MODULE frame back to the parent scope while
    // restoring the parent module context for subsequent sibling evaluation.
    return {
      value: vNull(),
      ctx: {
        ...ctx,
        env: Object.freeze({
          ...finishedModuleCtx.env,
          currentModule: ctx.env.currentModule,
        }),
      },
    };
  }

  // ── Script declaration ────────────────────────────────────────────────────
  if (isScript(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <script> missing name attribute");

    // Namespace separation (goal.txt §12.1, Task 63): script names must not
    // collide with value names in the same scope to avoid author confusion.
    if (isValueBound(ctx.env, name)) {
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[eval] cannot define script "${name}"; a value with this name ` +
          `already exists in the current scope`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }

    const scriptAlreadyVisible = hasVisibleScript(ctx.env, name);
    if (scriptAlreadyVisible && ctx.phase !== PHASE.RUNTIME) {
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[eval] cannot define script "${name}"; a script with this name already exists in the current scope`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }

    const callableEnv = scriptAlreadyVisible
      ? ctx.env
      : registerScript(ctx.env, name, node);
    const bodyEnv = enterScript(callableEnv, name);
    const scriptCtx = { ...ctx, env: bodyEnv };

    if (ctx.phase === PHASE.COMPILE || ctx.phase === PHASE.MACRO) {
      return {
        value: vNull(),
        ctx: { ...ctx, env: callableEnv },
      };
    }
    const { value: lv, ctx: scriptResultCtx } = await evalSeq(
      runtimeScriptBodyNodes(node),
      scriptCtx,
    );
    return {
      value: lv,
      ctx: { ...ctx, env: scriptResultCtx.env },
    };
  }

  // ── Function declaration ──────────────────────────────────────────────────
  if (isFunction(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <function> missing name attribute");

    // Namespace separation (goal.txt §12.1, Task 63): function names must not
    // collide with value names in the same scope to avoid author confusion.
    // Task 105: wrap as EvalCodeError with span and compile-phase context.
    if (isValueBound(ctx.env, name)) {
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[eval] cannot define function "${name}"; a value with this name ` +
          `already exists in the current scope`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }

    // Per goal.txt and Task 71: report duplicate function definitions with
    // namespace-aware errors. Check if a callable with this name already exists.
    const existingCallable = visibleCallableVariant(ctx.env, name);
    if (existingCallable !== undefined) {
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[eval] cannot define function "${name}"; a ${existingCallable} with this name ` +
          `already exists in the current scope`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }

    const callableEnv = registerFunction(ctx.env, name, node);
    const fnCtx = {
      ...ctx,
      env: enterFunction(callableEnv, name),
    };
    const bodyChildren =
      node.children.length > 0 && node.children[0]!.kind === QAST_KIND.CODE
        ? [node.children[0]!]
        : [];
    const { value: lv } = await evalSeq(bodyChildren, fnCtx);
    return { value: lv, ctx: { ...ctx, env: callableEnv } };
  }

  // ── Macro declaration ───────────────────────────────────────────────────
  if (isMacro(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <macro> missing name attribute");

    // Namespace separation (goal.txt §12.1, Task 63): macro names must not
    // collide with value names in the same scope to avoid author confusion.
    // Task 105: wrap as EvalCodeError with span and compile-phase context.
    if (isValueBound(ctx.env, name)) {
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[eval] cannot define macro "${name}"; a value with this name ` +
          `already exists in the current scope`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }

    // Per goal.txt and Task 71: report duplicate macro definitions with
    // namespace-aware errors. Check if a callable with this name already exists.
    const existingCallable = visibleCallableVariant(ctx.env, name);
    if (existingCallable !== undefined) {
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[eval] cannot define macro "${name}"; a ${existingCallable} with this name ` +
          `already exists in the current scope`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }

    const callableEnv = registerMacro(ctx.env, name, node);
    const macCtx = { ...ctx, env: callableEnv };
    if (ctx.phase === PHASE.COMPILE) {
      return { value: vNull(), ctx: macCtx };
    }
    // Task 111: Evaluate macro body during registration EXCEPT for <quote> nodes.
    // Quote nodes contain <unquote> which require macro arguments (bound to __arg_N__
    // at invoke time). Evaluating quote during registration would process unquote
    // with no args bound → null.  Quote/unquote are correctly handled when the
    // macro is invoked during the expand phase.
    // Other body elements (<code>, <if>, <temp>, etc.) are still evaluated here.
    const nonQuoteChildren = node.children.filter(
      (c) => !isQuote(c) && !isUnquote(c),
    );
    const { value: lv, ctx: macResultCtx } = await evalSeq(
      nonQuoteChildren,
      macCtx,
    );
    return { value: lv, ctx: macResultCtx };
  }

  // ── attr declaration ─────────────────────────────────────────────────────
  if (isAttr(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) return { value: vNull(), ctx };
    const valueExpr = (node.attrs.get("value") as string | undefined) ?? "null";
    const attrValue = await evalCodeWithSpan(valueExpr, ctx, node);
    const newEnv = setAttr(ctx.env, name, attrValue);
    return { value: vNull(), ctx: { ...ctx, env: newEnv } };
  }

  // ── var declaration ──────────────────────────────────────────────────────
  // Per goal.txt §11.3: var is a module-level mutable runtime variable.
  // It is registered in the current (module/file) frame during compile-time
  // evaluation so that code can reference it and the IR can emit globals.
  if (isVar(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <var> missing name attribute");

    // Namespace separation (goal.txt §12.1, Task 63): var names must not
    // collide with value names (temp / args / attr) in the same scope.
    // isValueBound includes vars, so we check temps/args/attrs separately.
    if (hasNonVarValueBound(ctx.env, name)) {
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[eval] cannot define var "${name}"; a value with this name ` +
          `already exists in the current scope`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }

    // Per goal.txt §11.3 and Task 168: vars are isolated to the current file
    // or current module scope. Nested and sibling modules may reuse the same
    // var names without colliding.
    if (hasVisibleVarBound(ctx.env, name)) {
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[eval] cannot define var "${name}"; a var with this name ` +
          `already exists in the current scope`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }

    const newEnv = setVar(ctx.env, name, vNull());
    return { value: vNull(), ctx: { ...ctx, env: newEnv } };
  }

  // ── temp declaration ─────────────────────────────────────────────────────
  if (isTemp(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <temp> missing name attribute");
    const newEnv = setTemp(ctx.env, name, vNull());
    const tempCtx = { ...ctx, env: newEnv };
    const { value: lv, ctx: tempResultCtx } = await evalSeq(
      node.children,
      tempCtx,
    );
    return { value: lv, ctx: tempResultCtx };
  }

  // ── code evaluation ──────────────────────────────────────────────────────
  if (isCode(node)) {
    requireCapability(ctx, node.kind);
    const text = (node.attrs.get("text") as string | undefined) ?? "";
    const result = await evalCodeWithSpan(text, ctx, node);
    return { value: result, ctx };
  }

  // ── if (compile and runtime) ────────────────────────────────────────────
  if (isIf(node)) {
    requireCapability(ctx, node.kind);
    const when = node.attrs.get("when") as string | undefined;
    if (when !== undefined) {
      const cond = await evalCodeWithSpan(when, ctx, node);
      if (cond !== null && cond !== false) {
        return await evalSeq(node.children, ctx);
      }
    }
    return { value: vNull(), ctx };
  }

  // ── while loop ──────────────────────────────────────────────────────────
  if (isWhile(node)) {
    requireCapability(ctx, node.kind);
    const when = node.attrs.get("when") as string | undefined;
    if (!when) return { value: vNull(), ctx };

    const loopEnv = enterLoop(ctx.env);
    let loopCtx = { ...ctx, env: loopEnv };

    while (true) {
      const cond = await evalCodeWithSpan(when, loopCtx, node);
      if (cond === null || cond === false) break;

      const { value: bodyResult, ctx: bodyCtx } = await evalSeq(
        node.children,
        loopCtx,
      );
      loopCtx = bodyCtx;
      if (bodyResult !== null && isSignal(bodyResult)) {
        if (bodyResult.type === "break") break;
        if (bodyResult.type === "continue") continue;
        if (bodyResult.type === "return" || bodyResult.type === "end") {
          return { value: bodyResult, ctx: loopCtx };
        }
      }
    }
    return { value: vNull(), ctx: loopCtx };
  }

  // ── for_each loop ───────────────────────────────────────────────────────
  if (isForEach(node)) {
    requireCapability(ctx, node.kind);
    const as = node.attrs.get("as") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (!as || !from) return { value: vNull(), ctx };

    const collection = await evalCodeWithSpan(from, ctx, node);
    let items: unknown[];
    if (Array.isArray(collection)) {
      items = collection;
    } else if (
      collection !== null &&
      typeof collection === "object" &&
      "elements" in collection
    ) {
      items = (
        collection as unknown as {
          elements: readonly unknown[];
        }
      ).elements as unknown[];
    } else {
      // Task 131: for_each 'from' expression must be a list.
      // Non-list values (int, float, string, bool, null, map, etc.) are
      // rejected rather than silently treated as empty.
      const gotType = getValueType(collection);
      throw new Error(
        `[eval] for_each 'from' expression must be a list; got: ${gotType}`,
      );
    }
    if (items.length === 0) return { value: vNull(), ctx };

    const loopEnv = enterLoop(ctx.env);
    let loopCtx = { ...ctx, env: loopEnv };

    for (const item of items) {
      const itemVal = item as Value;
      const iterEnv = setTemp(loopCtx.env, as, itemVal);
      loopCtx = { ...loopCtx, env: iterEnv };

      const { value: bodyResult, ctx: bodyCtx } = await evalSeq(
        node.children,
        loopCtx,
      );
      loopCtx = bodyCtx;
      if (bodyResult !== null && isSignal(bodyResult)) {
        if (bodyResult.type === "break") break;
        if (bodyResult.type === "continue") continue;
        if (bodyResult.type === "return" || bodyResult.type === "end") {
          return { value: bodyResult, ctx: loopCtx };
        }
      }
    }
    return { value: vNull(), ctx: loopCtx };
  }

  // ── break ───────────────────────────────────────────────────────────────
  if (isBreak(node)) {
    requireCapability(ctx, node.kind);
    if (!isInsideLoop(ctx.env)) {
      // Task 105: wrap as EvalCodeError with span and compile-phase context.
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[${ctx.phase}] break outside of loop`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }
    const label = node.attrs.get("label") as string | undefined;
    return { value: { type: "break", label }, ctx };
  }

  // ── continue ───────────────────────────────────────────────────────────
  if (isContinue(node)) {
    requireCapability(ctx, node.kind);
    if (!isInsideLoop(ctx.env)) {
      // Task 105: wrap as EvalCodeError with span and compile-phase context.
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[${ctx.phase}] continue outside of loop`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }
    const label = node.attrs.get("label") as string | undefined;
    return { value: { type: "continue", label }, ctx };
  }

  // ── return ──────────────────────────────────────────────────────────────
  if (isReturn(node)) {
    requireCapability(ctx, node.kind);
    const code = node.attrs.get("code") as string | undefined;
    const value: Value =
      code !== undefined ? await evalCodeWithSpan(code, ctx, node) : vNull();
    return { value: { type: "return", value }, ctx };
  }

  // ── end ─────────────────────────────────────────────────────────────────
  if (isEnd(node)) {
    requireCapability(ctx, node.kind);
    return { value: { type: "end" }, ctx };
  }

  // ── text output (runtime only) — supports interpolation via mixed QTEXT+QCODE children ─
  if (isText(node)) {
    requireCapability(ctx, node.kind);
    // Per goal.txt §14.3 and §19.6: text content may be a literal in the `text`
    // attr (simple case, no interpolations) or mixed QTEXT+QCODE children
    // (interpolation case).  Handle both forms.
    // Per goal.txt §27 and Task 87: emit a text runtime event with the exact text
    // payload and tag preserved from the normalized AST.
    let textValue: string;
    if (node.children.length === 0) {
      // Simple literal text — use the `text` attr directly.
      textValue = (node.attrs.get("text") as string | undefined) ?? "";
    } else {
      // Has interpolation children: evaluate CODE children and concatenate with
      // literal TEXT children.
      textValue = "";
      for (const child of node.children) {
        if (isCode(child)) {
          const code = (child.attrs.get("text") as string | undefined) ?? "";
          const codeVal = await evalCodeWithSpan(code, ctx, child);
          textValue += String(codeVal ?? "");
        } else {
          // Literal text segment — use the `text` attr value.
          const literal = (child.attrs.get("text") as string | undefined) ?? "";
          textValue += literal;
        }
      }
    }
    // Per goal.txt §27: emit Text { text, tag } runtime event.
    // The tag (e.g. "autosave") is preserved from the normalized AST and passed
    // to the host handler so it can interpret the tag (e.g. trigger save API).
    const tag = node.attrs.get("tag") as string | undefined;
    if (ctx.handlers.emitRuntimeEvent !== undefined) {
      await emitRuntimeEvent(ctx, { type: "text", text: textValue, tag });
    } else {
      ctx.handlers.emitText?.(textValue, tag, ctx.env);
    }
    return { value: vString(textValue), ctx };
  }

  // ── input (runtime only) ───────────────────────────────────────────────
  if (isInput(node)) {
    requireCapability(ctx, node.kind);
    const bind = (node.attrs.get("bind") as string | undefined) ?? "";
    const prompt = (node.attrs.get("prompt") as string | undefined) ?? "";

    // Per goal.txt §27 and Task 88: two input paths exist.
    //
    // Path 1 — Host-provided input (emitInput):
    //   If the runtime handler provides emitInput, call it to collect input from the
    //   host. The host applies the optional transform and returns the input text.
    //   This path supports async suspension for real user interaction.
    //
    // Path 2 — Transform fallback (evalSeq):
    //   If emitInput is not provided, fall back to evaluating children via evalSeq.
    //   The children represent the transform expression (e.g. <input>name.to_upper()</input>).
    //   This provides a synchronous transform path when no host input handler exists.
    let inputValue: Value;
    if (ctx.handlers.emitRuntimeEvent != null) {
      const transform =
        (node.attrs.get("transform") as string | undefined) ?? null;
      const hostInput = await emitRuntimeEvent(ctx, {
        type: "input",
        prompt,
      });
      if (typeof hostInput === "string") {
        inputValue = await applyInputTransform(hostInput, transform, ctx);
      } else {
        return {
          value: { type: "input_waiting", prompt },
          ctx: withPendingInput(ctx, prompt, bind, transform),
        };
      }
    } else if (ctx.handlers.emitInput != null) {
      const transform =
        (node.attrs.get("transform") as string | undefined) ?? null;
      const rawInput = await ctx.handlers.emitInput(prompt, transform, ctx.env);
      inputValue = vString(rawInput);
    } else {
      // No emitInput: fall back to evaluating children as transform.
      // Per goal.txt: children represent the transform expression.
      if (node.children.length > 0) {
        const { value: transformed, ctx: inputCtx } = await evalSeq(
          node.children,
          ctx,
        );
        // Propagate control-flow signals; otherwise use the transformed value.
        if (isSignal(transformed)) return { value: transformed, ctx: inputCtx };
        inputValue = transformed;
        ctx = inputCtx;
      } else {
        // No children and no emitInput: return null.
        inputValue = vNull();
      }
    }

    // Bind the input value to the named variable.
    if (bind) {
      const newEnv = setTemp(ctx.env, bind, inputValue);
      ctx = { ...ctx, env: newEnv };
    }
    return { value: inputValue, ctx };
  }

  // ── call (runtime only) ──────────────────────────────────────────────────
  if (isCall(node)) {
    requireCapability(ctx, node.kind);
    const script = node.attrs.get("script") as string | undefined;
    if (!script) return { value: vNull(), ctx };
    // Task 71: report undefined script lookups at the call node's source span.
    // Task 104: include script id and call stack for full runtime context.
    if (!getScript(ctx.env, script)) {
      const line = node.meta.span.start.line;
      const col = node.meta.span.start.col;
      const offset =
        (node.meta.span as { offsets?: { start: number } }).offsets?.start ?? 0;
      throw new EvalCodeError(
        unresolvedScriptLookupMessage(script, "call", ctx.env),
        { line, col, offset },
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
        buildScriptStack(ctx),
      );
    }

    // Look up the callable entry to retrieve the script's QAST node.
    const scriptNode = getScript(ctx.env, script);
    if (!scriptNode) return { value: vNull(), ctx };
    const scriptModuleRef = getScriptDefiningModule(ctx.env, scriptNode);

    // Push a SCRIPT frame for the call, then evaluate the script body.
    // Per goal.txt: call preserves the call stack; script body executes and
    // returns its last value as a Value-level computation.
    const callEnv = enterScript(
      setModuleContext(ctx.env, scriptModuleRef),
      script,
    );
    const callerAdvancedCtx = advanceRuntimePc(
      ctx,
      (ctx._runtimeFrames?.at(-1)?.pc ?? 0) + 1,
    );
    const callCtx = pushRuntimeFrame(
      { ...callerAdvancedCtx, env: callEnv },
      script,
    );
    await emitRuntimeTrace(callCtx, {
      type: "script_enter",
      scriptId: script,
      depth: callCtx._runtimeFrames?.length ?? 0,
    });
    const { value: callResult, ctx: callResultCtx } = await evalSeq(
      runtimeScriptBodyNodes(scriptNode),
      callCtx,
    );
    if (isSignal(callResult) && callResult.type === "input_waiting") {
      return {
        value: callResult,
        ctx: callResultCtx,
      };
    }
    await emitRuntimeTrace(callResultCtx, {
      type: "script_exit",
      scriptId: script,
      depth: callResultCtx._runtimeFrames?.length ?? 1,
      outcome: isSignal(callResult)
        ? callResult.type === "end"
          ? "end"
          : "return"
        : "value",
    });
    const callExitedCtx = exitCurrentRuntimeScript(callResultCtx);
    return {
      value: callResult,
      ctx: {
        ...callExitedCtx,
        env: setModuleContext(callExitedCtx.env, ctx.env.currentModule),
      },
    };
  }

  // ── goto (runtime only) ──────────────────────────────────────────────────
  if (isGoto(node)) {
    requireCapability(ctx, node.kind);
    const script = node.attrs.get("script") as string | undefined;
    if (!script) return { value: vNull(), ctx };
    // Task 71: report undefined script lookups at the goto node's source span.
    // Task 104: include script id and call stack for full runtime context.
    if (!getScript(ctx.env, script)) {
      const line = node.meta.span.start.line;
      const col = node.meta.span.start.col;
      const offset =
        (node.meta.span as { offsets?: { start: number } }).offsets?.start ?? 0;
      throw new EvalCodeError(
        unresolvedScriptLookupMessage(script, "goto", ctx.env),
        { line, col, offset },
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
        buildScriptStack(ctx),
      );
    }
    return { value: { type: "end" }, ctx };
  }

  // ── alias directive (compile-time only) ─────────────────────────────────
  if (isAlias(node)) {
    requireCapability(ctx, node.kind);
    const as = node.attrs.get("as") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (!as || !from) return { value: vNull(), ctx };

    // Per goal.txt and Task 71: report duplicate alias definitions with
    // namespace-aware errors. Check if a module or alias with this name
    // already exists in the module namespace.
    // Task 105: wrap as EvalCodeError with span and compile-phase context.
    if (currentFrame(ctx.env).modules.has(as)) {
      const existing = (() => {
        const entry = currentFrame(ctx.env).modules.get(as);
        return entry && "node" in entry ? "module" : "alias";
      })();
      const span = nodeSpan(node);
      throw new EvalCodeError(
        `[eval] cannot register alias "${as}"; a ${existing} with this name ` +
          `already exists in the current scope`,
        span,
        node.meta.sourceFile,
        currentScriptId(ctx.env),
        buildCallStack(ctx.env),
      );
    }

    const newEnv = registerAlias(ctx.env, as, from);
    return { value: vNull(), ctx: { ...ctx, env: newEnv } };
  }

  // ── import directive (compile-time only) ─────────────────────────────────
  if (isImport(node)) {
    requireCapability(ctx, node.kind);
    const fn = node.attrs.get("function") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (!fn || !from) return { value: vNull(), ctx };
    const resolved = ctx.handlers.resolveModule(from, ctx.env) ?? from;
    const entry =
      ctx.handlers.lookupCallable(`${resolved}.${fn}`, ctx.env) ??
      ctx.handlers.lookupCallable(fn, ctx.env);
    if (entry) {
      const newEnv = registerImportedFunction(
        ctx.env,
        fn,
        fn,
        (entry as { node: QAst }).node,
        resolved,
      );
      return { value: vNull(), ctx: { ...ctx, env: newEnv } };
    }
    // Import failed to resolve: silently continue without registering.
    // The compile pipeline uses no-op handlers so lookupCallable returns undefined
    // for all lookups.  Function existence is validated at runtime when the
    // importing module is actually loaded, or by the validator for deferred checks.
    return { value: vNull(), ctx };
  }

  // ── require directive (compile-time only) ────────────────────────────────
  if (isRequire(node)) {
    requireCapability(ctx, node.kind);
    const moduleName = node.attrs.get("module") as string | undefined;
    if (!moduleName) return { value: vNull(), ctx };
    const newEnv = requireModule(ctx.env, moduleName);
    return { value: vNull(), ctx: { ...ctx, env: newEnv } };
  }

  // ── use directive (compile-time only) ───────────────────────────────────
  if (isUse(node)) {
    requireCapability(ctx, node.kind);
    const moduleName = node.attrs.get("module") as string | undefined;
    if (!moduleName) return { value: vNull(), ctx };

    // Per goal.txt §17.4 and Task 68: use M requires immediate resolution.
    // Unlike forward references (QFRef/QScriptRef) which defer resolution to
    // validation, use targets are resolved immediately during expansion.
    // Call resolveModule to verify the module is available right now.
    // The resolved name (or undefined on failure) is available for diagnostics.
    ctx.handlers.resolveModule(moduleName, ctx.env);

    // Record the module as "used" in the compile env so later items see the
    // correct lexical state.  The __using__ macro invocation is handled in
    // the expand phase, not here.
    const newEnv = recordUse(ctx.env, moduleName);
    return { value: vNull(), ctx: { ...ctx, env: newEnv } };
  }

  // ── group ───────────────────────────────────────────────────────────────
  if (isGroup(node)) {
    requireCapability(ctx, node.kind);
    return await evalSeq(node.children, ctx);
  }

  // ── quote ───────────────────────────────────────────────────────────────
  // Per goal.txt §20.4: <quote> captures its children as an Ast value.
  // Inside the quoted AST, <unquote> nodes splice in evaluated expressions.
  if (isQuote(node)) {
    requireCapability(ctx, node.kind);
    // Task 118: Prefer __CALLER_SITE__ (outermost call site, preserved across
    // nested macro expansions) over __CALL_SITE__ (immediate call site).
    // This ensures that when macro A expands to a <call> of macro B, the TEXT
    // nodes from B are attributed to the original outer call site (A's call site).
    const callerSiteBinding = ctx.env.compileTemps.get("__CALLER_SITE__");
    const immediateSiteBinding = ctx.env.compileTemps.get("__CALL_SITE__");
    let effectiveMeta: QMeta;
    const siteBinding =
      callerSiteBinding !== undefined && callerSiteBinding !== null
        ? callerSiteBinding
        : immediateSiteBinding;
    if (
      siteBinding !== undefined &&
      siteBinding !== null &&
      typeof siteBinding === "object" &&
      "meta" in (siteBinding as object)
    ) {
      // Use the call node's meta as the effective meta (call site attribution).
      effectiveMeta = (siteBinding as QAst).meta;
    } else {
      // Normal case: use the quote node's own meta.
      effectiveMeta = node.meta;
    }
    const quoted = await lowerQuote(node.children, ctx, effectiveMeta);
    return { value: vAst(quoted), ctx };
  }

  // ── unquote ─────────────────────────────────────────────────────────────
  // Per goal.txt §20.4: <unquote> is only valid inside <quote>.
  // It evaluates its code expression and returns the result as a value.
  // This case should normally only be reached from within lowerQuote().
  if (isUnquote(node)) {
    requireCapability(ctx, node.kind);
    const code = (node.attrs.get("code") as string | undefined) ?? "null";
    const value = await evalCodeWithSpan(code, ctx, node);
    return { value, ctx };
  }

  // ── fref: literal function reference (#m.f) — forward reference ───────────
  // Per goal.txt §11.6 and Task 67: QFRef nodes represent forward references
  // to remote functions. They are NOT executable code — they are literal data.
  // The evaluator converts QFRef → vFunctionRef without requiring the target
  // to exist at compile time. Resolution is deferred to the validation phase.
  if (isFRef(node)) {
    const name = (node.attrs.get("name") as string | undefined) ?? "";
    const dot = name.lastIndexOf(".");
    const module = dot >= 0 ? name.slice(0, dot) : "";
    const funcName = dot >= 0 ? name.slice(dot + 1) : name;
    return { value: vFunctionRef(module, funcName), ctx };
  }

  // ── script_ref: literal script reference (@m.s) — forward reference ─────────
  // Per goal.txt §11.6 and Task 67: QScriptRef nodes represent forward references
  // to remote scripts. They are NOT executable code — they are literal data.
  // The evaluator converts QScriptRef → vScriptRef without requiring the target
  // to exist at compile time. Resolution is deferred to the validation phase.
  if (isScriptRef(node)) {
    const name = (node.attrs.get("name") as string | undefined) ?? "";
    const dot = name.lastIndexOf(".");
    const module = dot >= 0 ? name.slice(0, dot) : "";
    const scriptName = dot >= 0 ? name.slice(dot + 1) : name;
    return { value: vScriptRef(module, scriptName), ctx };
  }

  // Fallback: unknown node kind — return null
  return { value: vNull(), ctx };
}

// ─────────────────────────────────────────────────────────────────────────────
// Sequence evaluation (last-value semantics)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Evaluate a sequence of QAST nodes in order, returning the last value
 * and the updated ctx (with env reflecting all accumulated bindings).
 *
 * Per goal.txt §22.3 and Task 84: this is the shared sequence evaluator used by
 * both script control-flow execution and value-level callable bodies.
 */
export async function evalSeq(
  nodes: readonly QAst[],
  ctx: EvalCtx,
): Promise<{ value: Value | EvalSignal; ctx: EvalCtx }> {
  let last: Value | EvalSignal = vNull();
  const runtimePcBase =
    ctx.phase === PHASE.RUNTIME ? (ctx._runtimeFrames?.at(-1)?.pc ?? 0) : 0;
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]!;
    if (ctx.phase === PHASE.RUNTIME && ctx._runtimeFrames?.length) {
      const active = ctx._runtimeFrames.at(-1)!;
      await emitRuntimeTrace(ctx, {
        type: "step",
        scriptId: active.scriptId,
        pc: runtimePcBase + index,
        nodeKind: node.kind,
        ...(node.meta.sourceFile !== undefined
          ? { sourceFile: node.meta.sourceFile }
          : {}),
        ...(node.meta.span !== undefined
          ? {
              line: node.meta.span.start.line,
              col: node.meta.span.start.col,
            }
          : {}),
      });
    }
    const { value: nv, ctx: nextCtx } = await evaluate(node, ctx);
    // Unwrap VAst: <quote> returns a GROUP as a VAst value.  Returning
    // VAst(GROUP) here would cause expandNode to skip GROUP's children
    // (VAst.children = [], so expandChildren([]) = []).  By returning the
    // inner GROUP directly, the macro invocation result correctly expands
    // GROUP's children in the expand phase.
    if (
      typeof nv === "object" &&
      nv !== null &&
      (nv as { _tag?: string })._tag === "Ast"
    ) {
      last = (nv as { value: Value }).value;
    } else {
      last = nv;
    }
    ctx = nextCtx;
    if (!isSignal(last)) {
      ctx = advanceRuntimePc(ctx, index + 1);
      if (
        ctx.phase === PHASE.RUNTIME &&
        isText(node) &&
        (node.attrs.get("tag") as string | undefined) === "autosave"
      ) {
        const active = ctx._runtimeFrames?.at(-1);
        if (active !== undefined) {
          await emitRuntimeTrace(ctx, {
            type: "autosave",
            scriptId: active.scriptId,
            pc: active.pc,
          });
        }
        const snapshot = buildAutosaveSnapshot(ctx);
        if (snapshot !== undefined) {
          ctx.handlers.emitAutosave?.(snapshot, ctx.env);
        }
      }
    }
    if (isSignal(last)) return { value: last, ctx };
  }
  return { value: last, ctx };
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry-point factories
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create the compile-time evaluation context.
 *
 * Differences from runtime only in:
 *   - phase: "compile"
 *   - capabilities: no runtime nodes (text/input/call/goto/end)
 *   - handlers: compile-time code evaluation and module resolution
 */
export function makeCompileCtx(env: Env, handlers: EvalHandlers): EvalCtx {
  return {
    phase: PHASE.COMPILE,
    capabilities: COMPILE_CAPABILITIES,
    handlers,
    env,
  };
}

/**
 * Create the macro-phase evaluation context.
 *
 * Same capabilities as compile, but the macro transformer treats
 * the result as an AST fragment rather than a runtime value.
 */
export function makeMacroCtx(env: Env, handlers: EvalHandlers): EvalCtx {
  // Task 117: Create a hygienic macro context with a fresh compileTemps map.
  // Macro bodies must not pollute the outer scope's compileTemps.
  // Per goal.txt §8.4 hygiene: macro-local bindings are scoped to the macro invocation.
  // Strategy: copy outer compileTemps into a new map (so macro can READ outer bindings)
  // but all writes go to the fresh map (so macro-local bindings don't pollute outer).
  // Also push outer compileTemps onto a fresh stack so the macro can access
  // lexical compile block temps from the outer scope.
  const outerCompileTemps = env.compileTemps;
  const hygienicCompileTemps = new Map(outerCompileTemps);
  const hygienicStack: readonly ReadonlyMap<string, Value>[] = [
    outerCompileTemps, // Top of stack = the outer compileTemps (readable from macro)
    ...env.compileTempsStack,
  ];
  const hygienicEnv: Env = Object.freeze({
    ...env,
    compileTemps: Object.freeze(hygienicCompileTemps),
    compileTempsStack: Object.freeze(hygienicStack),
  });
  return {
    phase: PHASE.MACRO,
    capabilities: MACRO_CAPABILITIES,
    handlers,
    env: hygienicEnv,
  };
}

/**
 * Create the runtime evaluation context.
 *
 * Differences from compile only in:
 *   - phase: "runtime"
 *   - capabilities: no compile directives (alias/import/require/use)
 *   - handlers: runtime code evaluation, VM interaction, event emission
 */
// ─────────────────────────────────────────────────────────────────────────────
// Convenience: create a minimal compile handler (no-op for tests)
// ─────────────────────────────────────────────────────────────────────────────

/** A no-op EvalHandlers suitable for tests that only check capability checks. */
export function makeNoopHandlers(): EvalHandlers {
  return Object.freeze({
    evalCode: () => vNull(),
    lookupCallable: () => undefined,
    resolveModule: () => undefined,
  });
}
