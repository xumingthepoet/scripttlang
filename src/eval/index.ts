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

import type { QAst, QMeta } from "../qast/types.js";
import type { Symbol } from "../qast/types.js";
import type { AttrValue } from "../qast/types.js";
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
  popFrame,
  enterLoop,
  isInsideLoop,
  enterCompileBlock,
  envForPhase,
  FRAME_TYPE,
  isValueBound,
  currentFrame,
  isCallableBound,
  getCallableDefiningModule,
  getFunctionLikeCallable,
  getScript,
  getScriptDefinition,
  getScriptDefiningModule,
  getValue,
  getCallerContext,
  callerRefName,
  moduleRefName,
  setModuleContext,
} from "../env/index.js";
import { serializeSaveState } from "../ir/save.js";

import type { Value } from "../value/types.js";
import {
  vNull,
  vString,
  vAst,
  vFunctionRef,
  vScriptRef,
  getValueType,
} from "../value/types.js";
import {
  isFRef,
  isScriptRef,
  makeQFRef,
  makeQScriptRef,
  type OriginCompiler,
} from "../qast/types.js";

import type {
  EvalCtx,
  EvalSignal,
  EvalHandlers,
  RuntimeTraceEvent,
} from "./types.js";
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
// Task 136: JavaScript helper registry for stdlib macros
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Registry of JavaScript functions callable from macro body quote/unquote.
 *
 * These helpers allow stdlib macros to perform complex QAST construction that
 * cannot be expressed using only <quote>/<unquote> primitives.
 *
 * Helper names must start with `__` (double underscore) to avoid collisions
 * with user-defined names.
 *
 * Each helper receives evaluated unquote argument Values and returns a QAst
 * (the expanded macro result).  The QAst is returned as a VAst-compatible
 * object so it flows through the normal quote/unquote machinery.
 */
const _jsHelpers: Map<string, (args: Value[], ctx: EvalCtx) => Value> =
  new Map();

/**
 * Register a JavaScript helper function for use in stdlib macro bodies.
 *
 * The helper is available inside `<unquote code="__name__(...)">` expressions
 * within quote bodies evaluated during macro invocation.
 *
 * @param name     Helper name (must start with `__`).  The <unquote code="...">
 *                 expression should be exactly `__name__(arg1, arg2, ...)`.
 * @param fn       The helper function.  Receives the evaluated arguments as
 *                 Values and the current EvalCtx.  Should return a QAst
 *                 (the macro body's expanded output).
 */
export function registerJsHelper(
  name: string,
  fn: (args: Value[], ctx: EvalCtx) => Value,
): void {
  _jsHelpers.set(name, fn);
}

/**
 * Invoke a registered JavaScript helper, parsing arguments from a code string.
 *
 * Called from lowerQuoteNode when an unquote code string starts with `__`.
 * Parses the argument list (handling one level of nested parens) and invokes
 * the registered helper with the evaluated arguments.
 */
async function _invokeJsHelper(
  code: string,
  ctx: EvalCtx,
  nodeMeta: QAst["meta"],
): Promise<Value> {
  const openParen = code.indexOf("(");
  if (openParen < 0) return vNull();
  const fnName = code.slice(0, openParen);
  const helper = _jsHelpers.get(fnName);
  if (!helper) {
    // Unknown helper: fall through to normal evalCode (returns null in expand phase).
    return vNull();
  }

  // Find matching close paren, handling one level of nesting.
  let depth = 1;
  let i = openParen + 1;
  while (i < code.length && depth > 0) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")") depth--;
    i++;
  }
  const inner = code.slice(openParen + 1, i - 1).trim();
  if (!inner) return helper([], ctx);

  // Parse arguments (comma-separated, respecting one level of parens).
  const args: Value[] = [];
  let depth2 = 0;
  let start = 0;
  for (let j = 0; j <= inner.length; j++) {
    const ch = inner[j];
    if ((ch === "," || j === inner.length) && depth2 === 0) {
      const argCode = inner.slice(start, j).trim();
      start = j + 1;
      if (argCode) {
        // Try to evaluate as a direct __arg_N__ binding first (avoids evalCode).
        const argMatch = argCode.match(/^__arg_(\d+)__$/);
        if (argMatch !== null) {
          const bound = getValue(ctx.env, argCode);
          args.push(bound !== undefined ? bound : vNull());
        } else {
          // Fall through to evalCode for complex expressions.
          try {
            const result = await evalCodeWithSpan(argCode, ctx, {
              meta: nodeMeta,
            } as QAst);
            args.push(result);
          } catch {
            args.push(vNull());
          }
        }
      }
    }
    if (ch === "(") depth2++;
    else if (ch === ")") depth2--;
  }

  return helper(args, ctx);
}

function hasRegisteredJsHelperCall(code: string): boolean {
  const openParen = code.indexOf("(");
  if (openParen <= 0) return false;
  const fnName = code.slice(0, openParen).trim();
  return _jsHelpers.has(fnName);
}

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
// Span-annotated eval error (Task 71, Task 104)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A single frame in the call stack captured at the point a runtime error is thrown.
 *
 * Per goal.txt §29.3 (error style): errors must carry stack context so that
 * diagnostics can show the enclosing script/module/function chain.
 *
 * Task 104: Surface runtime evaluation errors with script ids, source spans,
 * and stack context.
 */
export interface CallStackEntry {
  readonly type: string;
  readonly name: string | undefined;
}

export interface ScriptStackEntry {
  readonly scriptId: string;
  readonly pc: number;
}

/**
 * An error thrown during code evaluation that carries a source span.
 *
 * Per goal.txt §29.3 (error style): errors must point back to the source location
 * where the problem occurred.  This class wraps evalCode errors with the nearest
 * relevant source span so diagnostics can report line/column information.
 *
 * Task 71: Report undefined variable, function, module, and script lookups at the
 * nearest relevant source span.
 *
 * Task 104: Carry the enclosing script id, source file path, and call stack
 * so that diagnostics can show full runtime context.
 *
 * Task 195: Carry the active runtime script stack with pcs so runtime failures
 * can report the current execution state as well as source mapping.
 */
export class EvalCodeError extends Error {
  readonly _tag = "EvalCodeError";
  constructor(
    message: string,
    /**
     * Source location where the error originated (line 1-based, col 0-based).
     */
    readonly span: {
      readonly line: number;
      readonly col: number;
      readonly offset: number;
    },
    /**
     * The source file path this node came from, if available.
     * Per goal.txt §29.3: errors must point back to the source location.
     */
    readonly sourceFile?: string,
    /**
     * The name of the innermost script frame at the point the error was thrown.
     * Undefined if no script frame is active (e.g. top-level compile-time eval).
     */
    readonly scriptId?: string,
    /**
     * The call stack at the point the error was thrown, outermost frame first.
     * Each entry describes the frame type and name of an active scope.
     */
    readonly callStack: readonly CallStackEntry[] = [],
    /**
     * The active runtime script stack, outermost frame first, including the pc
     * for each active script. Empty outside runtime execution.
     */
    readonly scriptStack: readonly ScriptStackEntry[] = [],
  ) {
    super(message);
    this.name = "EvalCodeError";
  }
}

function parseDeclaredNames(
  raw: AttrValue | undefined,
): ReadonlySet<string> | undefined {
  if (typeof raw !== "string") return undefined;
  return Object.freeze(
    new Set(
      raw
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    ),
  );
}

function collectLocalJsDeclarations(code: string): ReadonlySet<string> {
  const names = new Set<string>();
  const patterns = [
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\bcatch\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(code)) !== null) {
      names.add(match[1]!);
    }
  }
  return Object.freeze(names);
}

function extractIdentifierUses(
  code: string,
): ReadonlyArray<{ readonly name: string; readonly isCall: boolean }> {
  const result: Array<{ name: string; isCall: boolean }> = [];
  const seen = new Set<string>();
  const jsKeywords = new Set([
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "default",
    "delete",
    "do",
    "else",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "function",
    "if",
    "import",
    "in",
    "instanceof",
    "let",
    "new",
    "null",
    "of",
    "return",
    "switch",
    "throw",
    "true",
    "try",
    "typeof",
    "var",
    "void",
    "while",
  ]);
  let i = 0;

  while (i < code.length) {
    const ch = code[i]!;

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }

    if (ch === "`") {
      i++;
      while (i < code.length && code[i] !== "`") {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }

    if (
      /\d/.test(ch) ||
      (ch === "." && code[i + 1] !== undefined && /\d/.test(code[i + 1]!))
    ) {
      while (i < code.length && /[0-9._]/.test(code[i]!)) i++;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < code.length && /[A-Za-z0-9_$]/.test(code[j]!)) j++;
      const name = code.slice(i, j);
      if (jsKeywords.has(name)) {
        i = j;
        continue;
      }
      let prev = i - 1;
      while (prev >= 0 && /\s/.test(code[prev]!)) prev--;
      let k = j;
      while (k < code.length && /\s/.test(code[k]!)) k++;
      if (
        code[k] === ":" &&
        (prev < 0 || code[prev] === "{" || code[prev] === ",")
      ) {
        i = k + 1;
        continue;
      }

      const pushUse = (isCall: boolean) => {
        const key = `${name}:${isCall ? "call" : "value"}`;
        if (!seen.has(key)) {
          seen.add(key);
          result.push({ name, isCall });
        }
      };

      if (code[k] === "(") {
        pushUse(true);
        let depth = 1;
        k++;
        while (k < code.length && depth > 0) {
          if (code[k] === "(") depth++;
          else if (code[k] === ")") depth--;
          else if (code[k] === '"' || code[k] === "'") {
            const q = code[k]!;
            k++;
            while (k < code.length && code[k] !== q) {
              if (code[k] === "\\") k++;
              k++;
            }
          }
          k++;
        }
        i = k;
        continue;
      }

      if (code[k] === ".") {
        pushUse(false);
        let dotK = k + 1;
        while (dotK < code.length && /\s/.test(code[dotK]!)) dotK++;
        while (dotK < code.length && /[A-Za-z0-9_$]/.test(code[dotK]!)) dotK++;
        while (dotK < code.length && /\s/.test(code[dotK]!)) dotK++;
        if (code[dotK] === "(") {
          let depth = 1;
          dotK++;
          while (dotK < code.length && depth > 0) {
            if (code[dotK] === "(") depth++;
            else if (code[dotK] === ")") depth--;
            else if (code[dotK] === '"' || code[dotK] === "'") {
              const q = code[dotK]!;
              dotK++;
              while (dotK < code.length && code[dotK] !== q) {
                if (code[dotK] === "\\") dotK++;
                dotK++;
              }
            }
            dotK++;
          }
        }
        i = dotK;
        continue;
      }

      pushUse(false);
      i = j;
      continue;
    }

    i++;
  }

  return Object.freeze(result);
}

function isArgVisible(env: Env, name: string): boolean {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    if (env.frames[i]!.args.has(name)) return true;
  }
  return false;
}

function lookupContextDetail(
  env: Env,
  namespace: "value" | "callable" | "script",
  explicitModuleAbsoluteName?: string,
): string {
  const moduleName =
    explicitModuleAbsoluteName ?? moduleRefName(env.currentModule);
  return moduleName === undefined
    ? `looked in the current ${namespace} scope`
    : `looked in the current ${namespace} scope of module "${moduleName}"`;
}

function unresolvedCodeLookupMessage(
  name: string,
  namespace: "variable" | "function",
  env: Env,
  scopeModuleAbsoluteName?: string,
): string {
  const detail = lookupContextDetail(
    env,
    namespace === "variable" ? "value" : "callable",
    scopeModuleAbsoluteName,
  );
  return `unresolved ${namespace} "${name}" in <code>; ${detail}`;
}

function unresolvedScriptLookupMessage(
  scriptName: string,
  action: "call" | "goto" | "execute",
  env: Env,
): string {
  if (action === "execute") {
    return `unresolved script "${scriptName}" for runtime execution; looked in the registered script scope`;
  }
  return `unresolved script "${scriptName}" for <${action}>; ${lookupContextDetail(env, "script")}`;
}

function extractReferenceErrorName(err: Error): string | undefined {
  const match = err.message.match(
    /^([A-Za-z_$][A-Za-z0-9_$]*) is not defined$/,
  );
  return match?.[1];
}

function rewriteUnresolvedCodeReferenceError(
  code: string,
  err: unknown,
  env: Env,
  scopeModuleAbsoluteName?: string,
): string | undefined {
  if (!(err instanceof ReferenceError)) return undefined;
  const name = extractReferenceErrorName(err);
  if (!name) return undefined;

  const locals = collectLocalJsDeclarations(code);
  if (locals.has(name) || name in globalThis) return undefined;

  const use = extractIdentifierUses(code).find((entry) => entry.name === name);
  if (use?.isCall) {
    return unresolvedCodeLookupMessage(
      name,
      "function",
      env,
      scopeModuleAbsoluteName,
    );
  }
  return unresolvedCodeLookupMessage(
    name,
    "variable",
    env,
    scopeModuleAbsoluteName,
  );
}

function enforceDeclaredCodeLookups(
  code: string,
  node: QAst,
  env: Env,
  scopeModuleAbsoluteName?: string,
): void {
  if (!isCode(node)) return;

  const declaredVars = parseDeclaredNames(node.attrs.get("vars"));
  const declaredFuncs = parseDeclaredNames(node.attrs.get("funcs"));
  if (declaredVars === undefined && declaredFuncs === undefined) return;

  const locals = collectLocalJsDeclarations(code);
  const uses = extractIdentifierUses(code);

  for (const use of uses) {
    const name = use.name;
    const isGlobal = name in globalThis;
    if (
      locals.has(name) ||
      isGlobal ||
      name === "undefined" ||
      name === "__MODULE__" ||
      name === "__CALLER__" ||
      name === "__module_reflect__" ||
      name === "__ast_op__" ||
      name.startsWith("__arg_")
    ) {
      continue;
    }

    if (use.isCall) {
      const callableVisible =
        getFunctionLikeCallable(env, name, scopeModuleAbsoluteName) !==
        undefined;
      if (
        declaredFuncs !== undefined &&
        declaredFuncs.has(name) &&
        !callableVisible
      ) {
        throw new Error(
          unresolvedCodeLookupMessage(
            name,
            "function",
            env,
            scopeModuleAbsoluteName,
          ),
        );
      }
      if (
        declaredFuncs !== undefined &&
        !declaredFuncs.has(name) &&
        callableVisible
      ) {
        throw new Error(
          `[code] bare function call "${name}()" is visible in scope but missing from funcs on <code>`,
        );
      }
      continue;
    }

    const valueVisible =
      isArgVisible(env, name) || getValue(env, name) !== undefined;
    if (declaredVars !== undefined && declaredVars.has(name) && !valueVisible) {
      throw new Error(
        unresolvedCodeLookupMessage(
          name,
          "variable",
          env,
          scopeModuleAbsoluteName,
        ),
      );
    }
    if (declaredVars !== undefined && !declaredVars.has(name) && valueVisible) {
      throw new Error(
        `[code] bare value reference "${name}" is visible in scope but missing from vars on <code>`,
      );
    }
  }
}

/**
 * Build a call stack description from the current env frame stack.
 *
 * Iterates from outermost to innermost frame, collecting named frames of any type.
 * Per goal.txt §29.3 and Task 104: the call stack gives diagnostics the full
 * runtime context needed to understand where an error originated.
 *
 * Frames included: FILE, MODULE, FUNCTION, MACRO, SCRIPT, COMPILE_BLOCK.
 * Frames excluded: LOOP (not a callable unit).
 */
function buildCallStack(env: Env): readonly CallStackEntry[] {
  const entries: CallStackEntry[] = [];
  for (const frame of env.frames) {
    if (frame.name !== undefined) {
      entries.push({ type: frame.frameType, name: frame.name });
    }
  }
  return entries;
}

function buildScriptStack(ctx: EvalCtx): readonly ScriptStackEntry[] {
  return Object.freeze(
    (ctx._runtimeFrames ?? []).map((frame) =>
      Object.freeze({
        scriptId: frame.scriptId,
        pc: frame.pc,
      }),
    ),
  );
}

function runtimeFailureLocation(ctx: EvalCtx): {
  span: {
    line: number;
    col: number;
    offset: number;
  };
  sourceFile?: string;
  scriptId?: string;
} {
  const active = ctx._runtimeFrames?.at(-1);
  if (active === undefined) {
    return {
      span: { line: 1, col: 1, offset: 0 },
      scriptId: currentScriptId(ctx.env),
    };
  }

  const scriptDef = getScriptDefinition(ctx.env, active.scriptId);
  if (!scriptDef) {
    return {
      span: { line: 1, col: 1, offset: 0 },
      scriptId: active.scriptId,
    };
  }

  const activeNode =
    runtimeScriptBodyNodes(scriptDef.node)[active.pc] ?? scriptDef.node;
  const offset =
    (activeNode.meta.span as { offsets?: { start: number } }).offsets?.start ??
    0;
  return {
    span: {
      line: activeNode.meta.span.start.line,
      col: activeNode.meta.span.start.col,
      offset,
    },
    sourceFile: activeNode.meta.sourceFile,
    scriptId: active.scriptId,
  };
}

function wrapRuntimeError(err: unknown, ctx: EvalCtx): EvalCodeError {
  const scriptStack = buildScriptStack(ctx);
  if (err instanceof EvalCodeError) {
    if (err.scriptStack.length > 0 || scriptStack.length === 0) {
      return err;
    }
    return new EvalCodeError(
      err.message,
      err.span,
      err.sourceFile,
      err.scriptId ?? currentScriptId(ctx.env),
      err.callStack.length > 0 ? err.callStack : buildCallStack(ctx.env),
      scriptStack,
    );
  }

  const { span, sourceFile, scriptId } = runtimeFailureLocation(ctx);
  return new EvalCodeError(
    err instanceof Error ? err.message : String(err),
    span,
    sourceFile,
    scriptId,
    buildCallStack(ctx.env),
    scriptStack,
  );
}

/**
 * Build a one-line description of the innermost active script frame, if any.
 */
function currentScriptId(env: Env): string | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.frameType === "script" && frame.name !== undefined) {
      return frame.name;
    }
  }
  return undefined;
}

function advanceRuntimePc(ctx: EvalCtx, nextPc: number): EvalCtx {
  if (ctx.phase !== PHASE.RUNTIME || ctx._runtimeFrames === undefined) {
    return ctx;
  }
  if (ctx._runtimeFrames.length === 0) {
    return ctx;
  }
  const frames = [...ctx._runtimeFrames];
  const top = frames[frames.length - 1]!;
  frames[frames.length - 1] = Object.freeze({
    ...top,
    pc: nextPc,
  });
  return {
    ...ctx,
    _runtimeFrames: Object.freeze(frames),
  };
}

function pushRuntimeFrame(ctx: EvalCtx, scriptId: string): EvalCtx {
  const existing = ctx._runtimeFrames ?? [];
  const nextFrames = [...existing, Object.freeze({ scriptId, pc: 0 })];
  return {
    ...ctx,
    _runtimeFrames: Object.freeze(nextFrames),
  };
}

function popRuntimeFrame(ctx: EvalCtx): EvalCtx {
  if (ctx._runtimeFrames === undefined || ctx._runtimeFrames.length === 0) {
    return ctx;
  }
  return {
    ...ctx,
    _runtimeFrames: Object.freeze(ctx._runtimeFrames.slice(0, -1)),
  };
}

function collectCurrentGlobals(env: Env): ReadonlyMap<string, Value> {
  if (env.currentModule !== null) {
    for (let i = env.frames.length - 1; i >= 0; i--) {
      const frame = env.frames[i]!;
      if (
        frame.frameType === FRAME_TYPE.MODULE &&
        frame.name !== undefined &&
        frame.name === env.currentModule.name
      ) {
        const entry = frame.modules.get(frame.name);
        if (
          entry !== undefined &&
          "absoluteName" in entry &&
          entry.absoluteName === env.currentModule.absoluteName
        ) {
          return frame.vars;
        }
      }
    }
  }
  return env.frames[0]!.vars;
}

function collectActiveScriptTemps(
  env: Env,
): readonly ReadonlyMap<string, Value>[] {
  return Object.freeze(
    env.frames
      .filter(
        (frame) =>
          frame.frameType === FRAME_TYPE.SCRIPT && frame.name !== undefined,
      )
      .map((frame) => frame.temps),
  );
}

function buildAutosaveSnapshot(ctx: EvalCtx) {
  if (ctx._runtimeFrames === undefined || ctx._runtimeFrames.length === 0) {
    return undefined;
  }
  const activeTemps = collectActiveScriptTemps(ctx.env);
  const currentIndex = ctx._runtimeFrames.length - 1;
  const currentFrame = ctx._runtimeFrames[currentIndex]!;
  return serializeSaveState({
    scriptId: currentFrame.scriptId,
    pc: currentFrame.pc,
    stack: Object.freeze(
      ctx._runtimeFrames.slice(0, -1).map((frame, index) =>
        Object.freeze({
          scriptId: frame.scriptId,
          pc: frame.pc,
          temps: activeTemps[index] ?? Object.freeze(new Map<string, Value>()),
        }),
      ),
    ),
    globals: collectCurrentGlobals(ctx.env),
    temps: activeTemps[currentIndex] ?? Object.freeze(new Map<string, Value>()),
    rngState: ctx.handlers.captureRngState?.(ctx.env) ?? null,
  });
}

function runtimeScriptBodyNodes(scriptNode: QAst): readonly QAst[] {
  if (
    scriptNode.children.length === 1 &&
    isCompileBlock(scriptNode.children[0]!)
  ) {
    return scriptNode.children[0]!.children;
  }
  return scriptNode.children;
}

async function emitRuntimeEvent(
  ctx: EvalCtx,
  event:
    | { readonly type: "text"; readonly text: string; readonly tag?: string }
    | { readonly type: "input"; readonly prompt: string }
    | { readonly type: "end" },
): Promise<void | string> {
  const result = ctx.handlers.emitRuntimeEvent?.(event, ctx.env);
  return result instanceof Promise ? await result : result;
}

async function emitRuntimeTrace(
  ctx: EvalCtx,
  event: RuntimeTraceEvent,
): Promise<void> {
  const result = ctx.handlers.traceRuntime?.(event, ctx.env);
  if (result instanceof Promise) {
    await result;
  }
}

async function applyInputTransform(
  rawInput: string,
  transform: string | null,
  ctx: EvalCtx,
): Promise<Value> {
  if (transform === null) {
    return vString(rawInput);
  }
  const inputEnv = setTemp(ctx.env, "input", vString(rawInput));
  const transformed = ctx.handlers.evalCode(transform, inputEnv);
  return transformed instanceof Promise ? await transformed : transformed;
}

function withPendingInput(
  ctx: EvalCtx,
  prompt: string,
  bind: string,
  transform: string | null,
): EvalCtx {
  return {
    ...ctx,
    _pendingInput: Object.freeze({
      prompt,
      bind,
      transform,
    }),
  };
}

function clearPendingInput(ctx: EvalCtx): EvalCtx {
  if (ctx._pendingInput === undefined) return ctx;
  return {
    ...ctx,
    _pendingInput: undefined,
  };
}

function exitCurrentRuntimeScript(ctx: EvalCtx): EvalCtx {
  let env = ctx.env;
  while (env.frames.length > 1) {
    const top = currentFrame(env);
    env = popFrame(env);
    if (top.frameType === FRAME_TYPE.SCRIPT) {
      break;
    }
  }
  const withoutFrame = popRuntimeFrame({
    ...ctx,
    env,
  });
  const nextScriptId = withoutFrame._runtimeFrames?.at(-1)?.scriptId;
  const nextScriptDef =
    nextScriptId !== undefined
      ? getScriptDefinition(withoutFrame.env, nextScriptId)
      : undefined;
  return {
    ...withoutFrame,
    env: setModuleContext(withoutFrame.env, nextScriptDef?.moduleRef ?? null),
  };
}

function drainRuntimeScripts(ctx: EvalCtx): EvalCtx {
  let next = ctx;
  while ((next._runtimeFrames?.length ?? 0) > 0) {
    next = exitCurrentRuntimeScript(next);
  }
  return next;
}

async function continueRuntime(ctx: EvalCtx): Promise<{
  value: Value | EvalSignal;
  ctx: EvalCtx;
}> {
  let nextCtx = clearPendingInput(ctx);
  while ((nextCtx._runtimeFrames?.length ?? 0) > 0) {
    const active = nextCtx._runtimeFrames!.at(-1)!;
    const scriptDef = getScriptDefinition(nextCtx.env, active.scriptId);
    if (!scriptDef) {
      throw wrapRuntimeError(
        new Error(
          `[runtime] cannot resume script "${active.scriptId}"; no script with this name is registered`,
        ),
        nextCtx,
      );
    }
    const runCtx: EvalCtx = {
      ...nextCtx,
      env: setModuleContext(nextCtx.env, scriptDef.moduleRef),
    };
    let failureCtx = runCtx;
    try {
      const result = await evalSeq(
        runtimeScriptBodyNodes(scriptDef.node).slice(active.pc),
        runCtx,
      );
      nextCtx = result.ctx;
      failureCtx = nextCtx;
      if (isSignal(result.value)) {
        if (result.value.type === "input_waiting") {
          await emitRuntimeTrace(nextCtx, {
            type: "input_waiting",
            scriptId: active.scriptId,
            pc: nextCtx._runtimeFrames?.at(-1)?.pc ?? active.pc,
            prompt: result.value.prompt,
          });
          return { value: result.value, ctx: nextCtx };
        }
        if (result.value.type === "end") {
          await emitRuntimeTrace(nextCtx, {
            type: "script_exit",
            scriptId: active.scriptId,
            depth: nextCtx._runtimeFrames?.length ?? 1,
            outcome: "end",
          });
          await emitRuntimeEvent(nextCtx, { type: "end" });
        } else if (result.value.type === "return") {
          await emitRuntimeTrace(nextCtx, {
            type: "script_exit",
            scriptId: active.scriptId,
            depth: nextCtx._runtimeFrames?.length ?? 1,
            outcome: "return",
          });
        }
        return {
          value: result.value,
          ctx: drainRuntimeScripts(nextCtx),
        };
      }
      await emitRuntimeTrace(nextCtx, {
        type: "script_exit",
        scriptId: active.scriptId,
        depth: nextCtx._runtimeFrames?.length ?? 1,
        outcome: "value",
      });
      nextCtx = exitCurrentRuntimeScript(nextCtx);
      if ((nextCtx._runtimeFrames?.length ?? 0) === 0) {
        return { value: result.value, ctx: nextCtx };
      }
    } catch (err) {
      throw wrapRuntimeError(err, failureCtx);
    }
  }
  return { value: vNull(), ctx: nextCtx };
}

function shouldCollapseCompileCodeError(
  ctx: EvalCtx,
  node: QAst,
  err: unknown,
): boolean {
  if (ctx.phase === PHASE.RUNTIME) return false;
  if (!(err instanceof ReferenceError || err instanceof SyntaxError)) {
    return false;
  }
  if (!isCode(node)) return true;
  if (currentFrame(ctx.env).frameType !== FRAME_TYPE.FUNCTION) {
    return false;
  }
  return (
    parseDeclaredNames(node.attrs.get("vars")) === undefined &&
    parseDeclaredNames(node.attrs.get("funcs")) === undefined
  );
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

/**
 * Call ctx.handlers.evalCode and annotate any thrown error with the given span.
 *
 * This is the primary mechanism for Task 71: every evalCode call site in the
 * evaluator wraps through here so that errors thrown during code evaluation
 * (e.g. undefined variable references) carry the source span of the code
 * expression that triggered the error, enabling precise diagnostics.
 *
 * Task 104: also capture the enclosing script id, source file, and call stack
 * so that runtime errors carry full execution context.
 *
 * Task 107: detect `__ast_op__("op", ...)` calls and dispatch to handlers.astOp
 * so that embedded JavaScript code can invoke AST read/construct/transform primitives.
 *
 * @param code       The embedded JavaScript source string to evaluate.
 * @param ctx        The current evaluation context.
 * @param node       The QAST node whose span to use for diagnostics.
 */
async function evalCodeWithSpan(
  code: string,
  ctx: EvalCtx,
  node: QAst,
): Promise<Value> {
  try {
    enforceDeclaredCodeLookups(
      code,
      node,
      ctx.env,
      ctx._definingModuleRef?.absoluteName,
    );

    // Task 107 fast path: dispatch simple __ast_op__("op", args...) calls to
    // handlers.astOp. Complex JS-backed expressions must fall through to the
    // normal evalCode handler so object/array literals are parsed by the
    // embedded language rather than by the old helper-call parser.
    const astOp = ctx.handlers.astOp;
    if (astOp !== undefined && shouldUseAstOpFastPath(code)) {
      const result = parseAndDispatchAstOp(code, ctx.env, astOp);
      return result instanceof Promise ? await result : result;
    }

    const result = ctx.handlers.evalCode(code, ctx.env);
    return result instanceof Promise ? await result : result;
  } catch (err) {
    if (shouldCollapseCompileCodeError(ctx, node, err)) {
      return vNull();
    }
    const line = node.meta.span.start.line;
    const col = node.meta.span.start.col;
    const offset =
      (node.meta.span as { offsets?: { start: number } }).offsets?.start ?? 0;
    const sourceFile = node.meta.sourceFile;
    const scriptId = currentScriptId(ctx.env);
    const callStack = buildCallStack(ctx.env);
    const rewritten = isCode(node)
      ? rewriteUnresolvedCodeReferenceError(
          code,
          err,
          ctx.env,
          ctx._definingModuleRef?.absoluteName,
        )
      : undefined;
    throw new EvalCodeError(
      rewritten ?? (err instanceof Error ? err.message : String(err)),
      {
        line,
        col,
        offset,
      },
      sourceFile,
      scriptId,
      callStack,
      buildScriptStack(ctx),
    );
  }
}

function shouldUseAstOpFastPath(code: string): boolean {
  if (!code.startsWith("__ast_op__(")) return false;
  return !/[{}[\]]|=>|;/.test(code);
}

/**
 * Parse a simple `__ast_op__("op", arg1, arg2, ...)` call from an embedded code string
 * and dispatch it to the astOp handler.
 *
 * This enables embedded JavaScript code to invoke AST read/construct/transform primitives
 * through the evalCode interface (Task 107).
 *
 * Supported ops:
 *   "kind":        __ast_op__("kind", ast)          → node kind string
 *   "children":    __ast_op__("children", ast)      → list of VAst children
 *   "construct":   __ast_op__("construct", kind)     → empty VAst node
 *   "escape":      __ast_op__("escape", value)       → escaped QCODE/QFRef/QScriptRef node
 *   "is_ast":      __ast_op__("is_ast", value)       → boolean
 *
 * @param code   The full embedded code string (must start with __ast_op__).
 * @param env    The current Env.
 * @param astOp  The astOp handler from EvalHandlers.
 */
function parseAndDispatchAstOp(
  code: string,
  env: Env,
  astOp: (op: string, args: unknown[], env: Env) => Value | Promise<Value>,
): Value | Promise<Value> {
  // Strip __ast_op__ prefix and outer parens: __ast_op__("op", arg, ...) → "op", arg, ...
  const inner = code.slice("__ast_op__(".length, code.lastIndexOf(")"));
  if (inner.length === 0) return vNull();

  // Parse the first double-quoted string as the operation name.
  let idx = 0;
  // Skip whitespace
  while (idx < inner.length && /\s/.test(inner[idx]!)) idx++;
  if (inner[idx] !== '"') return vNull();
  idx++; // skip opening "
  let opEnd = idx;
  while (opEnd < inner.length && inner[opEnd] !== '"') opEnd++;
  const op = inner.slice(idx, opEnd);
  idx = opEnd + 1; // skip closing "

  // Collect remaining arguments by reading comma-separated simple expressions.
  const args: unknown[] = [];
  while (idx < inner.length) {
    // Skip whitespace and commas
    while (idx < inner.length && (/\s/.test(inner[idx]!) || inner[idx] === ","))
      idx++;
    if (idx >= inner.length) break;

    const ch = inner[idx]!;
    if (ch === '"' || ch === "'") {
      // String literal
      const quote = ch;
      idx++;
      let str = "";
      while (idx < inner.length && inner[idx] !== quote) {
        if (inner[idx] === "\\") {
          idx++;
          if (idx < inner.length) str += inner[idx++];
        } else {
          str += inner[idx++];
        }
      }
      idx++; // skip closing quote
      args.push(str);
    } else if (ch === "t" && inner.slice(idx, idx + 4) === "true") {
      args.push(true);
      idx += 4;
    } else if (ch === "f" && inner.slice(idx, idx + 5) === "false") {
      args.push(false);
      idx += 5;
    } else if (ch === "n" && inner.slice(idx, idx + 4) === "null") {
      args.push(null);
      idx += 4;
    } else if (/[-\d]/.test(ch)) {
      // Number literal
      let num = "";
      while (idx < inner.length && /[-\d.]/.test(inner[idx]!))
        num += inner[idx++];
      args.push(Number(num));
    } else {
      // Identifier — pass as-is as a string for host to resolve.
      let ident = "";
      while (idx < inner.length && /[a-zA-Z0-9_]/.test(inner[idx]!))
        ident += inner[idx++];
      if (ident) {
        args.push(ident);
        continue;
      }
      return vNull();
    }
  }

  return astOp(op, args, env);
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
// Quote / unquote helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract the callSite (line/col/offset) from a QMeta's span.
 * Returns undefined if span or offsets are missing.
 */
function extractCallSite(meta: QMeta):
  | {
      line: number;
      col: number;
      offset: number;
    }
  | undefined {
  const offsets = (meta.span as { offsets?: { start: number } }).offsets;
  if (!offsets) return undefined;
  return {
    line: meta.span.start.line,
    col: meta.span.start.col,
    offset: offsets.start,
  };
}

/**
 * Process the children of a <quote> node, producing a synthetic QAST tree
 * that represents the quoted content.
 *
 * Per goal.txt §20.4:
 *   - Regular children become QAST nodes in the quoted AST.
 *   - <unquote> children evaluate their code expression and splice the
 *     result into the quoted AST (VAst values become QAST nodes; other
 *     values are escaped as literal AST nodes via escapeToAst).
 *
 * Task 41: All produced nodes carry `callSite` pointing to the <quote> block's
 * source location so diagnostics can trace back from compiler-generated nodes
 * to the original XML source.
 *
 * @param children     The children of the <quote> node.
 * @param ctx          The current evaluation context.
 * @param quoteMeta    The meta of the <quote> node itself (provides callSite).
 */
export async function lowerQuote(
  children: readonly QAst[],
  ctx: EvalCtx,
  quoteMeta: QMeta,
): Promise<QAst> {
  const result: QAst[] = [];
  let nextId = 0;

  // Extract callSite from the <quote> node's span so all quoted children
  // can carry it in their origin, enabling diagnostics to trace back.
  const callSite = extractCallSite(quoteMeta);

  for (const child of children) {
    // Process each child recursively, handling unquote at any nesting depth.
    // Task 111: This ensures unquote inside nested structures (e.g.,
    // <quote><call script="inner"><unquote code="__arg_0__"/></call></quote>)
    // is correctly evaluated and spliced.
    const processed = await lowerQuoteNode(child, ctx, nextId, callSite);
    nextId = processed.nextId;
    result.push(...processed.nodes);
  }

  // Wrap the quoted children in a synthetic group node (the "quoted AST").
  const quoteSpan =
    children.length > 0
      ? children[0]!.meta.span
      : {
          start: { line: 0, col: 0 },
          end: { line: 0, col: 0 },
          offsets: { start: 0, end: 0 },
        };

  return Object.freeze({
    id: nextId,
    kind: QAST_KIND.GROUP,
    head: QAST_KIND.GROUP,
    attrs: Object.freeze(new Map()) as ReadonlyMap<Symbol, AttrValue>,
    children: Object.freeze(result) as readonly QAst[],
    meta: Object.freeze({
      span: quoteSpan,
      sourceFile: quoteMeta.sourceFile,
      origin: { _tag: "compiler" as const, reason: "quote", callSite },
    }),
  }) as QAst;
}

/**
 * Recursively process a node in the quote context, evaluating any <unquote>
 * expressions at any nesting depth and returning one or more output nodes.
 *
 * Handles:
 *   - `unquote`: evaluate the code expression, splice result nodes
 *   - Other nodes: clone with fresh IDs, recursively process children
 *
 * Returns { nodes, nextId } where nextId is the ID to use for the next sibling.
 *
 * Task 111: This recursive approach ensures that unquote inside nested
 * structures (call, script, etc.) is correctly handled.
 */
async function lowerQuoteNode(
  node: QAst,
  ctx: EvalCtx,
  startId: number,
  callSite: { line: number; col: number; offset: number } | undefined,
): Promise<{ nodes: readonly QAst[]; nextId: number }> {
  if (isUnquote(node)) {
    // Evaluate the unquote expression.
    // Per goal.txt §20.4 and Task 111: macro inputs arrive as VAst bindings
    // in the env (bound to __arg_N__ during macro invocation).  We look them
    // up directly here so that <unquote code="__arg_0__"> splices the AST
    // argument without needing a working evalCode (which is a no-op in
    // the expand phase).
    const code = (node.attrs.get("code") as string | undefined) ?? "null";
    let value: Value;
    const argMatch = code.match(/^__arg_(\d+)__$/);
    if (argMatch !== null) {
      const argName = code as string;
      const bound = getValue(ctx.env, argName);
      if (bound !== undefined && bound !== null) {
        // Use the bound value directly.  For normal macro calls, this is a VAst
        // (AST argument).  For use M, opts, this is a vString (opts value).
        // In both cases, escapeToAst handles the value appropriately.
        value = bound;
      } else {
        value = vNull();
      }
    } else if (code === "__CALLER__") {
      // Task 119: __CALLER__ is the caller's module name, readable inside
      // macro bodies without needing a working evalCode (which is a no-op
      // in the expand phase).  We look it up directly from env.caller.
      const caller = getCallerContext(ctx.env);
      const callerName = callerRefName(caller);
      value = vString(callerName ?? "null");
    } else if (code === "__MODULE__") {
      // Task 125: compile-time reflection — __MODULE__ returns the current module
      // name as a string, enabling macros to introspect their enclosing module.
      const moduleName = moduleRefName(ctx.env.currentModule);
      value = vString(moduleName ?? "null");
    } else {
      // Task 136: registered JavaScript helpers keep their fast path, but
      // ordinary embedded JS like __module_reflect__(...) must still flow
      // through the shared evalCode path rather than collapsing to null.
      if (
        code.startsWith("__") &&
        !code.startsWith("__ast_op__(") &&
        hasRegisteredJsHelperCall(code)
      ) {
        value = await _invokeJsHelper(code, ctx, node.meta);
      } else {
        value = await evalCodeWithSpan(code, ctx, node);
      }
    }
    const astNodes = escapeToAst(value, node.meta, startId, callSite);
    return {
      nodes: Object.freeze(astNodes as QAst[]),
      nextId: startId + astNodes.length,
    };
  }

  // Non-unquote node: clone with fresh ID and recursively process children.
  const newId = startId + 1;
  const childResults: QAst[] = [];
  let nextId = newId + 1;
  for (const child of node.children) {
    const childProcessed = await lowerQuoteNode(child, ctx, nextId, callSite);
    childResults.push(...childProcessed.nodes);
    nextId = childProcessed.nextId;
  }

  return {
    nodes: Object.freeze([
      Object.freeze({
        id: newId,
        kind: node.kind,
        head: node.head,
        attrs: node.attrs,
        children: Object.freeze(childResults),
        meta: Object.freeze({
          span: node.meta.span,
          sourceFile: node.meta.sourceFile,
          origin: { _tag: "compiler" as const, reason: "quote", callSite },
        }),
      }) as QAst,
    ]),
    nextId,
  };
}

/**
 * Convert a Value into one or more QAST nodes (the escaped AST representation).
 *
 * Per goal.txt §20.5 (escape):
 *   - VAst values are returned as-is (they are already QAST nodes).
 *   - Scalar values (null, bool, number, string) become synthetic QCode nodes
 *     that evaluate to the same value.
 *   - List values become synthetic QCODE nodes with JavaScript array literal syntax.
 *   - Map values become synthetic QCODE nodes with JavaScript Map construction syntax.
 *
 * Task 41: The optional `callSite` (extracted from the enclosing <quote> node)
 * is embedded in all produced nodes' origin so diagnostics can trace back to
 * the XML source where the <quote> block appeared.
 */
export function escapeToAst(
  value: Value,
  meta: {
    span: {
      start: { line: number; col: number };
      end: { line: number; col: number };
      offsets: { start: number; end: number };
    };
    sourceFile?: string;
  },
  startId: number,
  callSite?: { line: number; col: number; offset: number },
): QAst[] {
  if (value === null) {
    return [_makeEscapeNode(startId, "null", meta, callSite)];
  }
  if (typeof value === "boolean") {
    return [_makeEscapeNode(startId, String(value), meta, callSite)];
  }
  if (typeof value === "number") {
    return [_makeEscapeNode(startId, String(value), meta, callSite)];
  }
  if (typeof value === "string") {
    // Escape string as a double-quoted string literal.
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return [_makeEscapeNode(startId, `"${escaped}"`, meta, callSite)];
  }

  // Container/reference types: encode as JavaScript literals in a code node.
  if (typeof value === "object" && "type" in value) {
    const obj = value as { type: string };
    if (obj.type === "list") {
      const lst = value as { elements: readonly Value[] };
      const items = lst.elements.map((v) => {
        const nodes = escapeToAst(v, meta, 0, callSite);
        // nodes[0] is a QCODE node; extract its text attr
        return (nodes[0]!.attrs.get("text" as Symbol) as string) ?? "null";
      });
      return [
        _makeEscapeNode(startId, `[${items.join(", ")}]`, meta, callSite),
      ];
    }
    if (obj.type === "map") {
      const mp = value as { keys: readonly Value[]; values: readonly Value[] };
      const entries: string[] = [];
      for (let i = 0; i < mp.keys.length; i++) {
        const keyNodes = escapeToAst(mp.keys[i]!, meta, 0, callSite);
        const valNodes = escapeToAst(mp.values[i]!, meta, 0, callSite);
        const keyText =
          (keyNodes[0]!.attrs.get("text" as Symbol) as string) ?? "null";
        const valText =
          (valNodes[0]!.attrs.get("text" as Symbol) as string) ?? "null";
        entries.push(`[${keyText}, ${valText}]`);
      }
      return [
        _makeEscapeNode(
          startId,
          `new Map([${entries.join(", ")}])`,
          meta,
          callSite,
        ),
      ];
    }
    if (obj.type === "function_ref") {
      // Per goal.txt §11.6 and Task 30: use dedicated QFRef AST node form.
      // This distinguishes literal function references (inert data) from
      // executable code nodes, so quoted code is never auto-run.
      const fn = value as { module: string; name: string };
      const origin: OriginCompiler = {
        _tag: "compiler",
        reason: "escape",
        callSite,
      };
      return [
        makeQFRef(
          startId,
          `${fn.module}.${fn.name}`,
          meta.span,
          meta.sourceFile,
          origin,
        ),
      ];
    }
    if (obj.type === "script_ref") {
      // Per goal.txt §11.6 and Task 30: use dedicated QScriptRef AST node form.
      // This distinguishes literal script references (inert data) from
      // executable code nodes, so quoted code is never auto-run.
      const sr = value as { module: string; name: string };
      const origin: OriginCompiler = {
        _tag: "compiler",
        reason: "escape",
        callSite,
      };
      return [
        makeQScriptRef(
          startId,
          `${sr.module}.${sr.name}`,
          meta.span,
          meta.sourceFile,
          origin,
        ),
      ];
    }
  }

  // VAst (QAST node): return as-is.
  // vAst is the identity function (VAst = QAst), so this case handles both
  // source-level VAst values and macro argument QAst nodes passed through vAst.
  if (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    "kind" in value
  ) {
    return [value as QAst];
  }

  // Fallback: null
  return [_makeEscapeNode(startId, "null", meta, callSite)];
}

/** Create a synthetic QCODE node for an escaped value. */
function _makeEscapeNode(
  id: number,
  text: string,
  meta: {
    span: {
      start: { line: number; col: number };
      end: { line: number; col: number };
      offsets: { start: number; end: number };
    };
    sourceFile?: string;
  },
  callSite: { line: number; col: number; offset: number } | undefined,
): QAst {
  const textAttrs: Record<Symbol, AttrValue> = { text };
  return Object.freeze({
    id,
    kind: QAST_KIND.CODE,
    head: QAST_KIND.CODE,
    attrs: Object.freeze(
      Object.freeze(
        new Map(Object.entries(textAttrs) as [Symbol, AttrValue][]),
      ),
    ) as ReadonlyMap<Symbol, AttrValue> & {
      get(k: "text"): string | undefined;
    },
    children: Object.freeze([]) as readonly QAst[],
    meta: Object.freeze({
      span: meta.span,
      sourceFile: meta.sourceFile,
      origin: { _tag: "compiler" as const, reason: "escape", callSite },
    }),
  }) as QAst;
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

// ─────────────────────────────────────────────────────────────────────────────
// Task 84: callable-aware evalCode handler factory
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract the first bare identifier that is immediately followed by '(' in the
 * code string (i.e. the first function call in the expression).
 *
 * Used by makeCallableAwareHandlers to detect when a code string contains a
 * callable invocation.
 */
export function extractFirstCallableName(code: string): string | undefined {
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < code.length && code[i] !== "`") {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i++;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i++;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let j = i;
      while (j < code.length && /[a-zA-Z0-9_]/.test(code[j]!)) j++;
      const name = code.slice(i, j);
      // Check if name is immediately followed by '(' (ignoring whitespace)
      let k = j;
      while (k < code.length && /\s/.test(code[k]!)) k++;
      if (code[k] === "(") {
        return name;
      }
      // Property access like item.name — skip the whole thing
      if (code[k] === ".") {
        let dotK = k + 1;
        while (dotK < code.length && /[a-zA-Z0-9_]/.test(code[dotK]!)) dotK++;
        i = dotK;
        continue;
      }
      i = j;
      continue;
    }
    i++;
  }
  return undefined;
}

/**
 * Create an EvalHandlers where evalCode can invoke registered callables.
 *
 * Per Task 84 + Task 133: code/function contexts may invoke only value-level
 * callables. Scripts stay on the control-flow path and are entered through
 * `<call>` / `<goto>`, not through bare `name()` expressions inside code.
 *
 * The handler:
 *   1. Extracts the first function call from the code string
 *   2. Looks up a function-like callable in the Env
 *   3. Executes that callable body via evalSeq in a FUNCTION frame
 *
 * For code that doesn't contain callable invocations, delegates to the base
 * evalCode handler.
 *
 * @param ctx            The current EvalCtx (provides env and phase).
 * @param baseEvalCode   The base evalCode handler for non-callable code evaluation.
 */
export function makeCallableAwareHandlers(
  ctx: EvalCtx,
  baseEvalCode: (code: string, env: Env) => Value,
  extraHandlers: Partial<Omit<EvalHandlers, "evalCode">> = {},
): EvalHandlers {
  const lookupCallable = extraHandlers.lookupCallable ?? (() => undefined);
  const resolveModule = extraHandlers.resolveModule ?? (() => undefined);
  // Extract evalCode into a named const so it can reference itself in callableAware.
  const evalCodeFn = async (code: string, env: Env): Promise<Value> => {
    // Extract the first function call from the code string.
    const callableName = extractFirstCallableName(code);
    if (callableName !== undefined) {
      // Look up a value-level callable in the env.
      const entry = getFunctionLikeCallable(
        env,
        callableName,
        ctx._definingModuleRef?.absoluteName,
      );
      if (entry !== undefined) {
        const callableNode = entry.node;
        const definingModuleRef = getCallableDefiningModule(env, entry);
        // Per goal.txt §8.3: function body is a single direct CodeChunk. Ignore
        // any invalid trailing children so value-level calls do not preserve the
        // old function-as-compile-block semantics.
        const bodyChildren =
          callableNode.children.length > 0 &&
          callableNode.children[0]!.kind === QAST_KIND.CODE
            ? [callableNode.children[0]!]
            : [];
        // Execute value-level callable bodies in a FUNCTION frame.
        const callEnv = enterFunction(
          setModuleContext(env, definingModuleRef),
          callableName,
        );
        // Build callable-aware handlers so that CODE nodes inside the callable
        // body are evaluated with baseEvalCode (not the outer no-op handlers).
        const callableAware: EvalHandlers = Object.freeze({
          evalCode: evalCodeFn,
          lookupCallable,
          resolveModule,
          ...(extraHandlers.emitText !== undefined
            ? { emitText: extraHandlers.emitText }
            : {}),
          ...(extraHandlers.emitInput !== undefined
            ? { emitInput: extraHandlers.emitInput }
            : {}),
          ...(extraHandlers.emitRuntimeEvent !== undefined
            ? { emitRuntimeEvent: extraHandlers.emitRuntimeEvent }
            : {}),
          ...(extraHandlers.traceRuntime !== undefined
            ? { traceRuntime: extraHandlers.traceRuntime }
            : {}),
          ...(extraHandlers.emitAutosave !== undefined
            ? { emitAutosave: extraHandlers.emitAutosave }
            : {}),
          ...(extraHandlers.captureRngState !== undefined
            ? { captureRngState: extraHandlers.captureRngState }
            : {}),
          ...(extraHandlers.astOp !== undefined
            ? { astOp: extraHandlers.astOp }
            : {}),
        });
        const callCtx: EvalCtx = {
          ...ctx,
          env: callEnv,
          handlers: callableAware,
          _definingModuleRef: undefined,
        };
        const { value: callResult } = await evalSeq(bodyChildren, callCtx);
        // evalCode must return a Value, not an EvalSignal.
        // Extract the value from return signals; treat other signals as null.
        if (isSignal(callResult)) {
          if (callResult.type === "return") return callResult.value;
          return vNull();
        }
        return callResult;
      }
    }
    // No callable invocation detected: delegate to the base handler.
    return baseEvalCode(code, env);
  };

  return Object.freeze({
    evalCode: evalCodeFn,
    lookupCallable,
    resolveModule,
    ...(extraHandlers.emitText !== undefined
      ? { emitText: extraHandlers.emitText }
      : {}),
    ...(extraHandlers.emitInput !== undefined
      ? { emitInput: extraHandlers.emitInput }
      : {}),
    ...(extraHandlers.emitRuntimeEvent !== undefined
      ? { emitRuntimeEvent: extraHandlers.emitRuntimeEvent }
      : {}),
    ...(extraHandlers.traceRuntime !== undefined
      ? { traceRuntime: extraHandlers.traceRuntime }
      : {}),
    ...(extraHandlers.emitAutosave !== undefined
      ? { emitAutosave: extraHandlers.emitAutosave }
      : {}),
    ...(extraHandlers.captureRngState !== undefined
      ? { captureRngState: extraHandlers.captureRngState }
      : {}),
    ...(extraHandlers.astOp !== undefined
      ? { astOp: extraHandlers.astOp }
      : {}),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Task 86: one runtime wrapper for pc-compatible script execution
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Execute a registered script with full pc-compatible runtime semantics.
 *
 * Per goal.txt §25.3 and Task 86: "pc始终指向下一条待执行指令" — the program counter
 * always points to the next instruction to execute.  The evaluator's evalSeq provides
 * this by evaluating nodes in sequence (advancing pc after each node) with side effects
 * committed before advancing.
 *
 * This function is the ONE runtime wrapper that unifies all pc-compatible semantics
 * for the script body:
 *   - text  → returns vString(value) after committing side effects
 *   - input → evaluates children (possibly suspending for host-provided input)
 *   - call  → pushes SCRIPT frame, evaluates body via evalSeq, returns last value
 *   - goto  → returns end signal (clears call stack, transfers to target)
 *   - return → returns return signal carrying the body value
 *   - end   → returns end signal (terminates script)
 *
 * @param env         The compileEnv (has all scripts/functions registered).
 * @param scriptName  The name of the script to execute.
 * @param handlers    Runtime evalCode handlers (for code expressions in the script body).
 * @returns The final Value or EvalSignal from the script body.
 * @throws Error if the script is not found in the environment.
 */
export async function executeScript(
  env: Env,
  scriptName: string,
  handlers: EvalHandlers,
): Promise<{ value: Value | EvalSignal; ctx: EvalCtx }> {
  const scriptDef = getScriptDefinition(env, scriptName);
  if (!scriptDef) {
    throw new EvalCodeError(
      unresolvedScriptLookupMessage(scriptName, "execute", env),
      { line: 1, col: 1, offset: 0 },
      undefined,
      undefined,
      buildCallStack(env),
      Object.freeze([]),
    );
  }
  // Set up the runtime context: pc-compatible evaluation via evalSeq.
  const runtimeEnv = enterScript(
    setModuleContext(env, scriptDef.moduleRef),
    scriptName,
  );
  const runtimeCtx: EvalCtx = {
    phase: PHASE.RUNTIME,
    capabilities: RUNTIME_CAPABILITIES,
    handlers,
    env: runtimeEnv,
    _runtimeFrames: Object.freeze([{ scriptId: scriptName, pc: 0 }]),
  };

  try {
    await emitRuntimeTrace(runtimeCtx, {
      type: "script_enter",
      scriptId: scriptName,
      depth: runtimeCtx._runtimeFrames?.length ?? 0,
    });
    return await continueRuntime(runtimeCtx);
  } catch (err) {
    throw wrapRuntimeError(err, runtimeCtx);
  }
}

export async function resumeRuntimeInput(
  ctx: EvalCtx,
  hostText: string,
): Promise<{ value: Value | EvalSignal; ctx: EvalCtx }> {
  if (ctx.phase !== PHASE.RUNTIME) {
    throw new Error("[runtime] cannot resume input outside runtime phase");
  }
  if (ctx._pendingInput === undefined) {
    throw new Error("[runtime] cannot resume input; no pending input context");
  }
  if (ctx._runtimeFrames === undefined || ctx._runtimeFrames.length === 0) {
    throw new Error("[runtime] cannot resume input; no active runtime frame");
  }
  try {
    const inputValue = await applyInputTransform(
      hostText,
      ctx._pendingInput.transform,
      ctx,
    );
    let nextCtx = clearPendingInput(ctx);
    if (ctx._pendingInput.bind.length > 0) {
      nextCtx = {
        ...nextCtx,
        env: setTemp(nextCtx.env, ctx._pendingInput.bind, inputValue),
      };
    }
    const currentPc = nextCtx._runtimeFrames.at(-1)!.pc;
    nextCtx = advanceRuntimePc(nextCtx, currentPc + 1);
    return await continueRuntime(nextCtx);
  } catch (err) {
    throw wrapRuntimeError(err, ctx);
  }
}
