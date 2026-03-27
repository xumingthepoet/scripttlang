/**
 * Canonical evaluator core — implementation.
 *
 * The eval() function is the single semantic kernel shared by compile, macro,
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
} from "../qast/types.js";
import { QAST_KIND } from "../qast/types.js";

import type { Env } from "../env/types.js";
import {
  PHASE,
  setValue,
  registerFunction,
  registerMacro,
  registerAlias,
  registerImportedFunction,
  requireModule,
  enterModule,
  enterScript,
  enterLoop,
  isInsideLoop,
  enterCompileBlock,
} from "../env/index.js";

import type { Value } from "../value/types.js";
import { vNull } from "../value/types.js";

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

import {
  COMPILE_CAPABILITIES,
  MACRO_CAPABILITIES,
  RUNTIME_CAPABILITIES,
} from "./types.js";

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

// ─────────────────────────────────────────────────────────────────────────────
// Core eval function
// ─────────────────────────────────────────────────────────────────────────────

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
 * @param node  The QAST node to evaluate.
 * @param ctx   The phase-aware evaluation context.
 * @returns An EvalSignal (break/continue/return/end) or a Value.
 */
export function evaluate(node: QAst, ctx: EvalCtx): Value | EvalSignal {
  // ── File / root ─────────────────────────────────────────────────────────
  if (node.kind === QAST_KIND.FILE) {
    // Per goal.txt §7.4: file-top temps do NOT automatically enter module bodies.
    //
    // Strategy: attrs are stored in the FILE frame (they must be visible to
    // modules per goal.txt §7.4). All other file-top items (temp, code, if, etc.)
    // are wrapped in a fresh COMPILE_BLOCK frame, which is a sibling of any
    // module scope — modules push their own MODULE frame on top of the FILE
    // frame and cannot see into the COMPILE_BLOCK frame.
    //
    // This means:
    //   - FILE frame: contains module/function/macro/script registrations and attrs
    //   - COMPILE_BLOCK frame: contains file-top temps, code, if, while, etc.
    //   - MODULE frame: pushed on top of FILE frame; cannot see into COMPILE_BLOCK
    //
    // Frame chain during FILE evaluation:
    //   [FILE] → evalSeq attrs in FILE frame
    //   [FILE, COMPILE_BLOCK] → evalSeq remaining items in COMPILE_BLOCK frame
    //   After FILE evaluation: ctx.env = [FILE] (COMPILE_BLOCK is popped)
    //
    // When a module is entered (separate evaluate() call):
    //   ctx.env = [FILE, COMPILE_BLOCK]; enterModule → [FILE, COMPILE_BLOCK, MODULE]
    //   MODULE frame can see FILE frame (attrs, modules, functions) but NOT
    //   COMPILE_BLOCK frame (temps).
    const compileBlock = node.children[0];
    if (!compileBlock) return vNull();

    // Separate file-top items into three categories:
    //
    //  1. attrs → stored in FILE frame (must be visible to modules per goal.txt §7.4)
    //  2. module-defining items (module, alias, import, require, use) → evaluated in FILE frame
    //     These affect module visibility and must NOT be inside COMPILE_BLOCK (or their
    //     frames are lost when we discard COMPILE_BLOCK after Phase 2).
    //  3. compile-time items (temp, code, if, while, for_each, break, continue, group) →
    //     wrapped in COMPILE_BLOCK frame to isolate them from module bodies.
    const attrNodes: QAst[] = [];
    const moduleDefiningItems: QAst[] = [];
    const compileTimeItems: QAst[] = [];

    for (const child of compileBlock.children) {
      if (isAttr(child)) {
        attrNodes.push(child);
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

    // Phase 1: evaluate attrs directly in FILE frame.
    for (const attrNode of attrNodes) {
      const result = evaluate(attrNode, ctx);
      if (isSignal(result)) return result;
    }

    // Phase 2: wrap compile-time items in a COMPILE_BLOCK frame and evaluate.
    // This isolates temps from module bodies (goal.txt §7.4).
    if (compileTimeItems.length > 0) {
      const blockFrameEnv = enterCompileBlock(ctx.env);
      const blockCtx = { ...ctx, env: blockFrameEnv };
      const blockResult = evalSeq(compileTimeItems, blockCtx);
      if (isSignal(blockResult)) return blockResult;
      // Discard the COMPILE_BLOCK frame; temps are compile-time only.
      const frames = blockCtx.env.frames;
      if (frames.length >= 2) {
        // frames[0] = FILE frame, frames[1] = COMPILE_BLOCK frame
        // Keep FILE frame + everything from frames[2] onward.
        const preservedFrames = Object.freeze([frames[0]!, ...frames.slice(2)]);
        ctx.env = Object.freeze({
          ...blockCtx.env,
          frames: preservedFrames,
        });
      }
    }

    // Phase 3: evaluate module-defining items (module, alias, import, require, use)
    // in the FILE frame. These must be in the FILE frame so their effects persist
    // in compileEnv (discarding COMPILE_BLOCK in Phase 2 would lose them otherwise).
    for (const item of moduleDefiningItems) {
      const result = evaluate(item, ctx);
      if (isSignal(result)) return result;
    }

    return vNull();
  }

  // ── Compile block (file-top, module body, function body, macro body) ─────
  if (isCompileBlock(node)) {
    requireCapability(ctx, node.kind);
    return evalSeq(node.children, ctx);
  }

  // ── Module declaration ───────────────────────────────────────────────────
  if (isModule(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <module> missing name attribute");

    const loc = node.meta.span.start;
    const moduleRef = {
      node,
      name,
      loc: { line: loc.line, col: loc.col },
    };

    const innerEnv = enterModule(ctx.env, moduleRef);
    const innerCtx = { ...ctx, env: innerEnv };
    evalSeq(node.children, innerCtx);
    // Propagate any env changes from the module body back to the parent.
    ctx.env = innerCtx.env;
    return vNull();
  }

  // ── Script declaration ────────────────────────────────────────────────────
  if (isScript(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <script> missing name attribute");

    // Register the script in the CURRENT (parent) frame — not a new nested frame.
    // This matches function/macro registration: the definition lives in the
    // enclosing scope, and the body gets a fresh scope for its temps/breaks.
    const callableEnv = registerFunction(ctx.env, name, node);

    // Enter a fresh script body scope (for temps/break/continue of the script body).
    const bodyEnv = enterScript(callableEnv, name);
    const scriptCtx = { ...ctx, env: bodyEnv };

    // In compile phase, script bodies are NOT executed (stored for runtime).
    if (ctx.phase === PHASE.COMPILE || ctx.phase === PHASE.MACRO) {
      // Propagate the registration up to the parent context.
      ctx.env = callableEnv;
      return vNull();
    }
    // runtime: fall through to eval the body
    const result = evalSeq(node.children, scriptCtx);
    // Propagate env changes from the script body back.
    ctx.env = scriptCtx.env;
    return result;
  }

  // ── Function declaration ──────────────────────────────────────────────────
  if (isFunction(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <function> missing name attribute");

    // Register the function in the current scope (decl, not exec at compile time).
    ctx.env = registerFunction(ctx.env, name, node);
    return vNull();
  }

  // ── Macro declaration ────────────────────────────────────────────────────
  if (isMacro(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <macro> missing name attribute");

    ctx.env = registerMacro(ctx.env, name, node);
    return vNull();
  }

  // ── attr declaration ─────────────────────────────────────────────────────
  if (isAttr(node)) {
    requireCapability(ctx, node.kind);
    // Per goal.txt §7.4: file-top attr is visible to following top-level items
    // and following modules in the same file.
    // Store the attr value in the Env's values namespace so it is visible
    // through the frame-chain lookup (getValue searches innermost→outermost).
    const name = node.attrs.get("name") as string | undefined;
    if (!name) return vNull();
    const valueExpr = (node.attrs.get("value") as string | undefined) ?? "null";
    const attrValue = ctx.handlers.evalCode(valueExpr, ctx.env);
    ctx.env = setValue(ctx.env, name, attrValue);
    return vNull();
  }

  // ── var declaration ──────────────────────────────────────────────────────
  if (isVar(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <var> missing name attribute");
    return vNull();
  }

  // ── temp declaration ─────────────────────────────────────────────────────
  if (isTemp(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <temp> missing name attribute");
    // Declare with null initial value; code nodes inside the block assign it.
    const withTemp = setValue(ctx.env, name, vNull());
    return evalSeq(node.children, { ...ctx, env: withTemp });
  }

  // ── code evaluation ──────────────────────────────────────────────────────
  if (isCode(node)) {
    requireCapability(ctx, node.kind);
    const text = (node.attrs.get("text") as string | undefined) ?? "";
    return ctx.handlers.evalCode(text, ctx.env);
  }

  // ── if (compile and runtime) ────────────────────────────────────────────
  if (isIf(node)) {
    requireCapability(ctx, node.kind);
    const when = node.attrs.get("when") as string | undefined;
    if (when !== undefined) {
      const cond = ctx.handlers.evalCode(when, ctx.env);
      if (cond !== null && cond !== false) {
        return evalSeq(node.children, ctx);
      }
    }
    return vNull();
  }

  // ── while loop ──────────────────────────────────────────────────────────
  if (isWhile(node)) {
    requireCapability(ctx, node.kind);
    const when = node.attrs.get("when") as string | undefined;
    if (!when) return vNull();

    const loopEnv = enterLoop(ctx.env);
    const loopCtx = { ...ctx, env: loopEnv };

    while (true) {
      const cond = ctx.handlers.evalCode(when, loopCtx.env);
      if (cond === null || cond === false) break;

      const bodyResult = evalSeq(node.children, loopCtx);
      if (bodyResult !== null && isSignal(bodyResult)) {
        if (bodyResult.type === "break") break;
        if (bodyResult.type === "continue") continue;
        if (bodyResult.type === "return" || bodyResult.type === "end") {
          return bodyResult;
        }
      }
    }
    return vNull();
  }

  // ── for_each loop ───────────────────────────────────────────────────────
  if (isForEach(node)) {
    requireCapability(ctx, node.kind);
    const as = node.attrs.get("as") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (!as || !from) return vNull();

    const collection = ctx.handlers.evalCode(from, ctx.env);
    let items: unknown[];
    if (Array.isArray(collection)) {
      items = collection;
    } else if (
      collection !== null &&
      typeof collection === "object" &&
      "elements" in collection
    ) {
      items = (collection as unknown as { elements: readonly unknown[] })
        .elements as unknown[];
    } else {
      items = [];
    }
    if (items.length === 0) return vNull();

    const loopEnv = enterLoop(ctx.env);
    let loopCtx = { ...ctx, env: loopEnv };

    for (const item of items) {
      const itemVal = item as Value;
      const iterEnv = setValue(loopCtx.env, as, itemVal);
      loopCtx = { ...loopCtx, env: iterEnv };

      const bodyResult = evalSeq(node.children, loopCtx);
      if (bodyResult !== null && isSignal(bodyResult)) {
        if (bodyResult.type === "break") break;
        if (bodyResult.type === "continue") continue;
        if (bodyResult.type === "return" || bodyResult.type === "end") {
          return bodyResult;
        }
      }
    }
    return vNull();
  }

  // ── break ───────────────────────────────────────────────────────────────
  if (isBreak(node)) {
    requireCapability(ctx, node.kind);
    if (!isInsideLoop(ctx.env)) {
      throw new Error("[eval] break outside of loop");
    }
    const label = node.attrs.get("label") as string | undefined;
    return { type: "break", label };
  }

  // ── continue ────────────────────────────────────────────────────────────
  if (isContinue(node)) {
    requireCapability(ctx, node.kind);
    if (!isInsideLoop(ctx.env)) {
      throw new Error("[eval] continue outside of loop");
    }
    const label = node.attrs.get("label") as string | undefined;
    return { type: "continue", label };
  }

  // ── return ──────────────────────────────────────────────────────────────
  if (isReturn(node)) {
    requireCapability(ctx, node.kind);
    const code = node.attrs.get("code") as string | undefined;
    const value: Value =
      code !== undefined ? ctx.handlers.evalCode(code, ctx.env) : vNull();
    return { type: "return", value };
  }

  // ── end ─────────────────────────────────────────────────────────────────
  if (isEnd(node)) {
    requireCapability(ctx, node.kind);
    return { type: "end" };
  }

  // ── text output (runtime only) ────────────────────────────────────────────
  if (isText(node)) {
    requireCapability(ctx, node.kind);
    // In a full implementation this would emit a Text event through handlers.
    // For now, text nodes evaluate their interpolation children.
    return evalSeq(node.children, ctx);
  }

  // ── input (runtime only) ────────────────────────────────────────────────
  if (isInput(node)) {
    requireCapability(ctx, node.kind);
    // In a full implementation this would emit an Input event and wait.
    // Children are compile-time body expressions (result transformation).
    return evalSeq(node.children, ctx);
  }

  // ── call (runtime only) ──────────────────────────────────────────────────
  if (isCall(node)) {
    requireCapability(ctx, node.kind);
    const script = node.attrs.get("script") as string | undefined;
    if (!script) return vNull();
    // In a full implementation, call would push a return frame and eval the target script.
    return vNull();
  }

  // ── goto (runtime only) ──────────────────────────────────────────────────
  if (isGoto(node)) {
    requireCapability(ctx, node.kind);
    const script = node.attrs.get("script") as string | undefined;
    if (!script) return vNull();
    // Goto clears the call stack and jumps to the target script.
    return { type: "end" };
  }

  // ── alias directive (compile-time only) ─────────────────────────────────
  if (isAlias(node)) {
    requireCapability(ctx, node.kind);
    const as = node.attrs.get("as") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (!as || !from) return vNull();
    ctx.env = registerAlias(ctx.env, as, from);
    return vNull();
  }

  // ── import directive (compile-time only) ─────────────────────────────────
  if (isImport(node)) {
    requireCapability(ctx, node.kind);
    const fn = node.attrs.get("function") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (!fn || !from) return vNull();
    const resolved = ctx.handlers.resolveModule(from, ctx.env) ?? from;
    // Register the imported function under its short name.
    const entry = ctx.handlers.lookupCallable(fn, ctx.env);
    if (entry) {
      ctx.env = registerImportedFunction(
        ctx.env,
        fn,
        fn,
        (entry as { node: QAst }).node,
        resolved,
      );
    }
    return vNull();
  }

  // ── require directive (compile-time only) ────────────────────────────────
  if (isRequire(node)) {
    requireCapability(ctx, node.kind);
    const moduleName = node.attrs.get("module") as string | undefined;
    if (!moduleName) return vNull();
    ctx.env = requireModule(ctx.env, moduleName);
    return vNull();
  }

  // ── use directive (compile-time only) ───────────────────────────────────
  if (isUse(node)) {
    requireCapability(ctx, node.kind);
    const moduleName = node.attrs.get("module") as string | undefined;
    if (!moduleName) return vNull();
    // use M, opts → require M + M.__using__(opts)
    // In a full implementation, __using__ would be called as a macro.
    return vNull();
  }

  // ── group ────────────────────────────────────────────────────────────────
  if (isGroup(node)) {
    requireCapability(ctx, node.kind);
    return evalSeq(node.children, ctx);
  }

  // Fallback: unknown node kind — return null
  return vNull();
}

// ─────────────────────────────────────────────────────────────────────────────
// Sequence evaluation (last-value semantics)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Evaluate a sequence of QAST nodes in order, returning the last value
 * or the first control-flow signal encountered.
 *
 * Per goal.txt §22.3, the compile block uses "last value" semantics:
 *   - code / if / while: last value of the last executed child
 *   - break / continue / return / end: immediately propagate the signal
 *   - file / module body: final value is discarded by the caller
 */
function evalSeq(nodes: readonly QAst[], ctx: EvalCtx): Value | EvalSignal {
  let last: Value | EvalSignal = vNull();
  // Use a mutable shell so that env updates from directive nodes accumulate
  // and are visible to subsequent items in the same sequence.
  const seqCtx = { ...ctx };
  for (const node of nodes) {
    last = evaluate(node, seqCtx);
    if (isSignal(last)) return last;
  }
  // Propagate the final env back to the caller's context so that nested
  // evalSeq calls (e.g. module body) see the accumulated changes.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (ctx as any).env = seqCtx.env;
  return last;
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
  // Note: the context object itself is NOT frozen here because the evaluator
  // needs to mutate the env slot to propagate directive effects through a
  // sequence.  The Env object itself is immutable (all operations return new
  // frozen Env instances), so there is no hidden mutable state.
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
  return {
    phase: PHASE.MACRO,
    capabilities: MACRO_CAPABILITIES,
    handlers,
    env,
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
export function makeRuntimeCtx(env: Env, handlers: EvalHandlers): EvalCtx {
  return {
    phase: PHASE.RUNTIME,
    capabilities: RUNTIME_CAPABILITIES,
    handlers,
    env,
  };
}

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
