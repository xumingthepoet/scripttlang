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
} from "../qast/types.js";
import { QAST_KIND } from "../qast/types.js";

import type { Env } from "../env/types.js";
import {
  PHASE,
  setValue,
  registerFunction,
  registerMacro,
  registerModule,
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
import { vNull, vString } from "../value/types.js";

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
 * @returns { value, ctx } where value is a Value, EvalSignal, or vNull()
 *          and ctx carries any accumulated env changes for use by callers.
 */
export function evaluate(
  node: QAst,
  ctx: EvalCtx,
): { value: Value | EvalSignal; ctx: EvalCtx } {
  // ── File / root ─────────────────────────────────────────────────────────
  if (node.kind === QAST_KIND.FILE) {
    // Per goal.txt §7.4: file-top temps do NOT automatically enter module bodies.
    //
    // Strategy:
    //   Phase 1: attrs → stored directly in FILE frame (visible to modules)
    //   Phase 2: compile-time items (temp, code, if, while, etc.) → evaluated in a
    //             COMPILE_BLOCK frame, which is DISCARDED after Phase 2. This
    //             prevents file-top temps from leaking into module bodies.
    //   Phase 3: module-defining items (module, function, macro, script, alias,
    //             import, require, use) → evaluated in FILE frame, persist in compileEnv.
    const compileBlock = node.children[0];
    if (!compileBlock) return { value: vNull(), ctx };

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
      const { value: av, ctx: attrCtx } = evaluate(attrNode, ctx);
      ctx = attrCtx;
      if (isSignal(av)) return { value: av, ctx };
    }

    // Phase 2: wrap compile-time items in a COMPILE_BLOCK frame and evaluate.
    // Discard the COMPILE_BLOCK frame afterward (isolates file-top temps).
    if (compileTimeItems.length > 0) {
      const blockFrameEnv = enterCompileBlock(ctx.env);
      const blockCtx = { ...ctx, env: blockFrameEnv };
      const { value: blockResult, ctx: blockResultCtx } = evalSeq(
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

    // Phase 3: evaluate module-defining items in the FILE frame.
    for (const item of moduleDefiningItems) {
      const { value: iv, ctx: itemCtx } = evaluate(item, ctx);
      ctx = itemCtx;
      if (isSignal(iv)) return { value: iv, ctx };
    }

    return { value: vNull(), ctx };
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

    // Register the module definition in the current (FILE) frame's namespace.
    // This makes the module visible to frame-chain lookups from child scopes.
    // enterModule will additionally push a MODULE frame for the module body's scope.
    const withModuleDef = registerModule(ctx.env, moduleRef);
    const innerEnv = enterModule(withModuleDef, moduleRef);
    const innerCtx = { ...ctx, env: innerEnv };
    const { value: lv, ctx: innerResultCtx } = evalSeq(node.children, innerCtx);
    return {
      value: lv,
      ctx: { ...ctx, env: innerResultCtx.env },
    };
  }

  // ── Script declaration ────────────────────────────────────────────────────
  if (isScript(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <script> missing name attribute");

    const callableEnv = registerFunction(ctx.env, name, node);
    const bodyEnv = enterScript(callableEnv, name);
    const scriptCtx = { ...ctx, env: bodyEnv };

    if (ctx.phase === PHASE.COMPILE || ctx.phase === PHASE.MACRO) {
      return {
        value: vNull(),
        ctx: { ...ctx, env: callableEnv },
      };
    }
    const { value: lv, ctx: scriptResultCtx } = evalSeq(
      node.children,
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

    const callableEnv = registerFunction(ctx.env, name, node);
    const fnCtx = { ...ctx, env: callableEnv };
    const { value: lv, ctx: fnResultCtx } = evalSeq(node.children, fnCtx);
    return { value: lv, ctx: fnResultCtx };
  }

  // ── Macro declaration ───────────────────────────────────────────────────
  if (isMacro(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <macro> missing name attribute");

    const callableEnv = registerMacro(ctx.env, name, node);
    const macCtx = { ...ctx, env: callableEnv };
    const { value: lv, ctx: macResultCtx } = evalSeq(node.children, macCtx);
    return { value: lv, ctx: macResultCtx };
  }

  // ── attr declaration ─────────────────────────────────────────────────────
  if (isAttr(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) return { value: vNull(), ctx };
    const valueExpr = (node.attrs.get("value") as string | undefined) ?? "null";
    const attrValue = ctx.handlers.evalCode(valueExpr, ctx.env);
    const newEnv = setValue(ctx.env, name, attrValue);
    return { value: vNull(), ctx: { ...ctx, env: newEnv } };
  }

  // ── var declaration ──────────────────────────────────────────────────────
  if (isVar(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <var> missing name attribute");
    return { value: vNull(), ctx };
  }

  // ── temp declaration ─────────────────────────────────────────────────────
  if (isTemp(node)) {
    requireCapability(ctx, node.kind);
    const name = node.attrs.get("name") as string | undefined;
    if (!name) throw new Error("[eval] <temp> missing name attribute");
    const newEnv = setValue(ctx.env, name, vNull());
    const tempCtx = { ...ctx, env: newEnv };
    const { value: lv, ctx: tempResultCtx } = evalSeq(node.children, tempCtx);
    return { value: lv, ctx: tempResultCtx };
  }

  // ── code evaluation ──────────────────────────────────────────────────────
  if (isCode(node)) {
    requireCapability(ctx, node.kind);
    const text = (node.attrs.get("text") as string | undefined) ?? "";
    const result = ctx.handlers.evalCode(text, ctx.env);
    return { value: result, ctx };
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
      const cond = ctx.handlers.evalCode(when, loopCtx.env);
      if (cond === null || cond === false) break;

      const { value: bodyResult, ctx: bodyCtx } = evalSeq(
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

    const collection = ctx.handlers.evalCode(from, ctx.env);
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
      items = [];
    }
    if (items.length === 0) return { value: vNull(), ctx };

    const loopEnv = enterLoop(ctx.env);
    let loopCtx = { ...ctx, env: loopEnv };

    for (const item of items) {
      const itemVal = item as Value;
      const iterEnv = setValue(loopCtx.env, as, itemVal);
      loopCtx = { ...loopCtx, env: iterEnv };

      const { value: bodyResult, ctx: bodyCtx } = evalSeq(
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
      throw new Error("[eval] break outside of loop");
    }
    const label = node.attrs.get("label") as string | undefined;
    return { value: { type: "break", label }, ctx };
  }

  // ── continue ───────────────────────────────────────────────────────────
  if (isContinue(node)) {
    requireCapability(ctx, node.kind);
    if (!isInsideLoop(ctx.env)) {
      throw new Error("[eval] continue outside of loop");
    }
    const label = node.attrs.get("label") as string | undefined;
    return { value: { type: "continue", label }, ctx };
  }

  // ── return ──────────────────────────────────────────────────────────────
  if (isReturn(node)) {
    requireCapability(ctx, node.kind);
    const code = node.attrs.get("code") as string | undefined;
    const value: Value =
      code !== undefined ? ctx.handlers.evalCode(code, ctx.env) : vNull();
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
    if (node.children.length === 0) {
      // Simple literal text — use the `text` attr directly.
      const literal = (node.attrs.get("text") as string | undefined) ?? "";
      return { value: vString(literal), ctx };
    }
    // Has interpolation children: evaluate CODE children and concatenate with
    // literal TEXT children.
    let result = "";
    for (const child of node.children) {
      if (isCode(child)) {
        const code = (child.attrs.get("text") as string | undefined) ?? "";
        const codeVal = ctx.handlers.evalCode(code, ctx.env);
        result += String(codeVal ?? "");
      } else {
        // Literal text segment — use the `text` attr value.
        const literal = (child.attrs.get("text") as string | undefined) ?? "";
        result += literal;
      }
    }
    return { value: vString(result), ctx };
  }

  // ── input (runtime only) ───────────────────────────────────────────────
  if (isInput(node)) {
    requireCapability(ctx, node.kind);
    return evalSeq(node.children, ctx);
  }

  // ── call (runtime only) ──────────────────────────────────────────────────
  if (isCall(node)) {
    requireCapability(ctx, node.kind);
    const script = node.attrs.get("script") as string | undefined;
    if (!script) return { value: vNull(), ctx };
    return { value: vNull(), ctx };
  }

  // ── goto (runtime only) ──────────────────────────────────────────────────
  if (isGoto(node)) {
    requireCapability(ctx, node.kind);
    const script = node.attrs.get("script") as string | undefined;
    if (!script) return { value: vNull(), ctx };
    return { value: { type: "end" }, ctx };
  }

  // ── alias directive (compile-time only) ─────────────────────────────────
  if (isAlias(node)) {
    requireCapability(ctx, node.kind);
    const as = node.attrs.get("as") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (!as || !from) return { value: vNull(), ctx };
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
    const entry = ctx.handlers.lookupCallable(fn, ctx.env);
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
    return { value: vNull(), ctx };
  }

  // ── group ───────────────────────────────────────────────────────────────
  if (isGroup(node)) {
    requireCapability(ctx, node.kind);
    return evalSeq(node.children, ctx);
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
 */
function evalSeq(
  nodes: readonly QAst[],
  ctx: EvalCtx,
): { value: Value | EvalSignal; ctx: EvalCtx } {
  let last: Value | EvalSignal = vNull();
  for (const node of nodes) {
    const { value: nv, ctx: nextCtx } = evaluate(node, ctx);
    last = nv;
    ctx = nextCtx;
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
