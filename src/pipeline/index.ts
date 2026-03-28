/**
 * Compile pipeline — produces stable artifacts from source text.
 *
 * Per goal.txt §23, the standard compile pipeline is:
 *
 *   XML source
 *   → parse CST
 *   → lower to QAST           ← parsed AST artifact
 *   → validate
 *   → compile evaluation        ← registers macros/functions/scripts (before expand)
 *   → macro expansion           ← expanded AST artifact (quote/unquote + macro fixpoint)
 *   → normalize                ← normalized AST artifact
 *   → lower to IR              ← Core IR artifact
 *
 * Task 108: The expand phase now runs to fixpoint, invoking macro calls and
 * expanding quote/unquote until no more expandable forms remain, all while
 * staying in QAST form per goal.txt §20.
 *
 * This module exposes a single `compileSource()` function that runs the full
 * pipeline and returns all five artifacts.  Each artifact is stable and
 * reproducible for the same source input.
 *
 * Macro expansion (§20) is not yet implemented; the expanded AST is
 * currently a structural copy of the parsed AST.  The pipeline still
 * produces all artifacts, just with macro expansion as a no-op pass.
 *
 * Design decisions:
 *   - The pipeline is pure: no mutation of input, deterministic output.
 *   - Diagnostics are accumulated at each stage and returned in the result.
 *   - Validation errors are returned as diagnostics (not thrown) so that
 *     callers can inspect partial artifacts even when validation fails.
 *   - Compile evaluation uses the canonical evaluate() core in compile phase.
 */

import {
  QAST_KIND,
  type QAst,
  type Symbol,
  type AttrValue,
  isModule,
  isAlias,
  isImport,
  isRequire,
  isUse,
  isText,
  isFunction,
  isMacro,
  isScript,
  isOption,
  isOptions,
} from "../qast/types.js";
import { STDLIB_SOURCE } from "../stdlib/index.js";
import { parseXml } from "../parser/index.js";
import { lowerFile } from "../qast/lower.js";
import { validateQast } from "../validate/index.js";
import { normalizeQast } from "../normalize/index.js";
import { lowerToIr } from "../ir/lower.js";
import type { ModuleMeta } from "../ir/types.js";
import type { PipelineArtifacts, PipelineDiagnostic } from "../ir/types.js";
import {
  emptyEnv,
  getCallable,
  getCallableInModule,
  getModuleEntry,
  getValue,
  registerAlias,
  registerImportedFunction,
  requireModule,
  recordUse,
  resolveModule,
  setCallerContext,
  setModuleContext,
  setTemp,
  type Env,
} from "../env/index.js";
import {
  evaluate,
  makeCompileCtx,
  makeMacroCtx,
  makeCallableAwareHandlers,
  lowerQuote,
  escapeToAst,
  registerJsHelper,
  EvalCodeError,
} from "../eval/index.js";
import type { EvalCtx } from "../eval/types.js";
import type { Value } from "../value/types.js";
import { vAst, vList, vNull, vString } from "../value/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Macro expansion — quote/unquote + macro invocation to fixpoint (Task 108)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Expand quote/unquote nodes and macro calls in a QAST to fixpoint.
 *
 * Per goal.txt §20:
 *   - `<quote>` captures its body as AST nodes; `<unquote>` splices results
 *   - macro = compile-phase AST transformer; expansion must stay in QAST until fixpoint
 *   - expansion loop: parse → QAST → expand → ... → normalize → IR
 *
 * This produces the `expandedAst` artifact: a QAST with no remaining macro calls
 * or quote nodes.  The expansion is repeated until a stable fixpoint is reached.
 *
 * Task 108: Implement the parse-to-QAST-to-expand-to-normalize-to-IR flow so
 * expansion always stays in QAST until fixpoint.
 */
async function expandAst(root: QAst, compileEnv: Env): Promise<QAst> {
  let current = root;
  let ctx = makeExpandCtx(compileEnv);

  // Task 136: Register __expand_choice__ JavaScript helper so stdlib.choice macro
  // can invoke expandChoiceMacroArg via <unquote code="__expand_choice__(__arg_0__)"/>
  // without needing a working Rhai evalCode in the expand phase.
  //
  // vAst is the identity function (VAst = QAst): the macro argument QAst is passed
  // through directly as the VAst value.
  registerJsHelper("__expand_choice__", (args) => {
    const choiceArg = args[0];
    // choiceArg IS the choice node QAst (vAst is the identity function: VAst = QAst)
    if (
      typeof choiceArg === "object" &&
      choiceArg !== null &&
      "kind" in choiceArg
    ) {
      // It's a QAst node — invoke expandChoiceMacroArg and wrap result in vAst
      return vAst(expandChoiceMacroArg(choiceArg as QAst));
    }
    return vNull();
  });

  let changed = true;
  let iterations = 0;
  const MAX_ITERATIONS = 100; // Guard against runaway expansion

  // Fixpoint loop: repeat until no more macro calls or quotes remain.
  while (changed && iterations < MAX_ITERATIONS) {
    iterations++;
    const prev = current;
    const result = await expandNode(current, ctx);
    // expandNode returns {nodes, ctx}; the root FILE is always a single element.
    const expanded = result.nodes.length === 1 ? result.nodes[0]! : current;
    // Thread the context forward (macro invocations may accumulate env state).
    ctx = result.ctx;
    // Check for fixpoint: did the AST change?
    changed = !astEqual(expanded, prev);
    current = expanded;
  }

  return current;
}

let _expNextId = 100000; // IDs for synthesized nodes in the expand phase

/** Generate a unique ID for a synthesized QAST node in the expand phase. */
function _nextExpId(): number {
  return _expNextId++;
}

/**
 * Create a frozen ReadonlyMap for QAST node attrs with correct Symbol/AttrValue types.
 */
function _makeAttrs(
  entries: [Symbol, AttrValue][],
): ReadonlyMap<Symbol, AttrValue> {
  return Object.freeze(Object.freeze(new Map<Symbol, AttrValue>(entries)));
}

/**
 * Check structural equality of two QAST nodes for fixpoint detection.
 * Two nodes are equal if they have the same kind, attrs, children, and span.
 */
function astEqual(a: QAst, b: QAst): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.children.length !== b.children.length) return false;
  // Shallow attr equality (same Map entries).
  if (a.attrs.size !== b.attrs.size) return false;
  for (const [k, av] of a.attrs) {
    if (b.attrs.get(k) !== av) return false;
  }
  // Compare span for fixpoint accuracy: meta.origin may be set during expansion
  // (changing the meta object), so we compare the stable span field.
  if (a.meta.span !== b.meta.span) return false;
  // Recurse on children.
  for (let i = 0; i < a.children.length; i++) {
    if (!astEqual(a.children[i]!, b.children[i]!)) return false;
  }
  return true;
}

/**
 * Propagate outer __arg_N__ bindings from one context to another.
 *
 * When a macro is invoked inside another macro's body (nested macro call),
 * the inner macro should still have access to the original caller's arguments.
 * This function copies all __arg_N__ bindings from `fromCtx` into `toCtx`.
 *
 * Per goal.txt §8.4: macro = compile-phase AST transformer.  Macro arguments
 * are part of the compile-time state that should flow through nested expansions.
 *
 * Task 111: Required for nested macro calls with arguments to work correctly.
 *
 * IMPORTANT: outer bindings are written to compileTempsStack (NOT compileTemps).
 * getValue searches compileTemps first, then compileTempsStack in order.
 * Writing to compileTemps would put outer bindings in the same map as local
 * macro bindings, causing local bindings to shadow outer ones incorrectly
 * (the outer binding would be found first by getValue's search order).
 */
function propagateOuterArgs(fromCtx: EvalCtx, toCtx: EvalCtx): EvalCtx {
  // Collect outer special bindings (__arg_N__, __CALL_SITE__, __CALLER_SITE__).
  const outerBindings: [string, Value][] = [];
  for (const [name, val] of fromCtx.env.compileTemps) {
    if (
      name.startsWith("__arg_") ||
      name === "__CALL_SITE__" ||
      name === "__CALLER_SITE__"
    ) {
      outerBindings.push([name, val]);
    }
  }
  if (outerBindings.length === 0) return toCtx;

  // Write outer bindings to compileTempsStack (above the macro's hygienic map).
  // getValue searches: compileTemps (local), then compileTempsStack[last-1..0].
  // By writing to the stack, local macro bindings in compileTemps are found first.
  const newStack: readonly ReadonlyMap<string, Value>[] = [
    new Map(outerBindings) as ReadonlyMap<string, Value>,
    ...toCtx.env.compileTempsStack,
  ];
  return {
    ...toCtx,
    env: Object.freeze({
      ...toCtx.env,
      compileTempsStack: Object.freeze(newStack),
    }),
  };
}

function expandChoiceMacroArg(choiceNode: QAst): QAst {
  const prompt = (choiceNode.attrs.get("prompt") as string | undefined) ?? "> ";
  const choiceSpan = choiceNode.meta.span;
  const callSite = {
    line: choiceSpan.start.line,
    col: choiceSpan.start.col,
    offset: choiceSpan.offsets.start,
  };

  const expanded: QAst[] = [];

  expanded.push({
    id: _nextExpId(),
    kind: QAST_KIND.TEXT,
    head: QAST_KIND.TEXT,
    attrs: _makeAttrs([["tag" as Symbol, "autosave"]]),
    children: Object.freeze([]) as readonly QAst[],
    meta: Object.freeze({
      span: choiceSpan,
      origin: {
        _tag: "macro" as const,
        macroName: "choice",
        callSite,
      },
    }),
  } as QAst);

  expanded.push({
    id: _nextExpId(),
    kind: QAST_KIND.TEXT,
    head: QAST_KIND.TEXT,
    attrs: _makeAttrs([["text" as Symbol, prompt]]),
    children: Object.freeze([]) as readonly QAst[],
    meta: Object.freeze({
      span: choiceSpan,
      origin: {
        _tag: "macro" as const,
        macroName: "choice",
        callSite,
      },
    }),
  } as QAst);

  const staticOptions: QAst[] = [];
  const dynamicOptions: QAst[] = [];
  for (const child of choiceNode.children) {
    if (isOption(child)) {
      staticOptions.push(child);
    } else if (isOptions(child)) {
      dynamicOptions.push(child);
    }
  }
  const staticCount = staticOptions.length;

  for (let i = 0; i < staticOptions.length; i++) {
    const opt = staticOptions[i]!;
    const optText =
      (opt.attrs.get("text") as string | undefined) ?? `Option ${i + 1}`;
    expanded.push({
      id: _nextExpId(),
      kind: QAST_KIND.TEXT,
      head: QAST_KIND.TEXT,
      attrs: _makeAttrs([["text" as Symbol, `${i + 1}. ${optText}`]]),
      children: Object.freeze([]) as readonly QAst[],
      meta: Object.freeze({
        span: choiceSpan,
        origin: { _tag: "macro" as const, macroName: "choice", callSite },
      }),
    } as QAst);
  }

  expanded.push({
    id: _nextExpId(),
    kind: QAST_KIND.INPUT,
    head: QAST_KIND.INPUT,
    attrs: _makeAttrs([
      ["bind" as Symbol, "__choice__"],
      ["prompt" as Symbol, "> "],
    ]),
    children: Object.freeze([]) as readonly QAst[],
    meta: Object.freeze({
      span: choiceSpan,
      origin: { _tag: "macro" as const, macroName: "choice", callSite },
    }),
  } as QAst);

  for (let i = 0; i < staticOptions.length; i++) {
    const opt = staticOptions[i]!;
    const optGoto = opt.attrs.get("goto") as string | undefined;
    const ifChildren: QAst[] = [];

    for (const optChild of opt.children) {
      if (optChild.kind === QAST_KIND.GOTO && optGoto) {
        ifChildren.push({
          id: _nextExpId(),
          kind: QAST_KIND.GOTO,
          head: QAST_KIND.GOTO,
          attrs: _makeAttrs([["script" as Symbol, optGoto]]),
          children: Object.freeze([]) as readonly QAst[],
          meta: Object.freeze({
            span: choiceSpan,
            origin: {
              _tag: "macro" as const,
              macroName: "choice",
              callSite,
            },
          }),
        } as QAst);
      } else {
        ifChildren.push(optChild);
      }
    }

    if (optGoto && ifChildren.length === 0) {
      ifChildren.push({
        id: _nextExpId(),
        kind: QAST_KIND.GOTO,
        head: QAST_KIND.GOTO,
        attrs: _makeAttrs([["script" as Symbol, optGoto]]),
        children: Object.freeze([]) as readonly QAst[],
        meta: Object.freeze({
          span: choiceSpan,
          origin: {
            _tag: "macro" as const,
            macroName: "choice",
            callSite,
          },
        }),
      } as QAst);
    }

    expanded.push({
      id: _nextExpId(),
      kind: QAST_KIND.IF,
      head: QAST_KIND.IF,
      attrs: _makeAttrs([["when" as Symbol, `__choice__ == ${i + 1}`]]),
      children: Object.freeze([
        {
          id: _nextExpId(),
          kind: QAST_KIND.COMPILE_BLOCK,
          head: QAST_KIND.COMPILE_BLOCK,
          attrs: _makeAttrs([]),
          children: Object.freeze(ifChildren),
          meta: Object.freeze({ span: choiceSpan }),
        },
      ]) as readonly QAst[],
      meta: Object.freeze({
        span: choiceSpan,
        origin: {
          _tag: "macro" as const,
          macroName: "choice",
          callSite,
        },
      }),
    } as QAst);
  }

  for (let di = 0; di < dynamicOptions.length; di++) {
    const dOpt = dynamicOptions[di]!;
    const fromExpr = (dOpt.attrs.get("from") as string | undefined) ?? "[]";
    const asName = (dOpt.attrs.get("as") as string | undefined) ?? "item";
    const dynStart = staticCount + 1;
    const offset = di;

    const itemIfChildren = [...dOpt.children];
    const ifNode: QAst = {
      id: _nextExpId(),
      kind: QAST_KIND.IF,
      head: QAST_KIND.IF,
      attrs: _makeAttrs([
        ["when" as Symbol, `__choice__ == ${dynStart + offset}`],
      ]) as ReadonlyMap<Symbol, AttrValue>,
      children: Object.freeze([
        {
          id: _nextExpId(),
          kind: QAST_KIND.COMPILE_BLOCK,
          head: QAST_KIND.COMPILE_BLOCK,
          attrs: _makeAttrs([]) as ReadonlyMap<Symbol, AttrValue>,
          children: Object.freeze(itemIfChildren),
          meta: Object.freeze({ span: choiceSpan }),
        },
      ]) as readonly QAst[],
      meta: Object.freeze({
        span: choiceSpan,
        origin: {
          _tag: "macro" as const,
          macroName: "choice",
          callSite,
        },
      }),
    } as QAst;

    const forEachBodyBlock: QAst = {
      id: _nextExpId(),
      kind: QAST_KIND.COMPILE_BLOCK,
      head: QAST_KIND.COMPILE_BLOCK,
      attrs: _makeAttrs([]) as ReadonlyMap<Symbol, AttrValue>,
      children: Object.freeze([ifNode]),
      meta: Object.freeze({ span: choiceSpan }),
    } as QAst;

    expanded.push({
      id: _nextExpId(),
      kind: QAST_KIND.FOR_EACH,
      head: QAST_KIND.FOR_EACH,
      attrs: _makeAttrs([
        ["as" as Symbol, asName],
        ["from" as Symbol, fromExpr],
      ]) as ReadonlyMap<Symbol, AttrValue>,
      children: Object.freeze([forEachBodyBlock]),
      meta: Object.freeze({
        span: choiceSpan,
        origin: {
          _tag: "macro" as const,
          macroName: "choice",
          callSite,
        },
      }),
    } as QAst);
  }

  return {
    id: _nextExpId(),
    kind: QAST_KIND.GROUP,
    head: QAST_KIND.GROUP,
    attrs: _makeAttrs([]),
    children: Object.freeze(expanded),
    meta: Object.freeze({
      span: choiceSpan,
      origin: {
        _tag: "macro" as const,
        macroName: "choice",
        callSite,
      },
    }),
  };
}

function splitTopLevelOperator(
  code: string,
  operator: string,
): [string, string] | undefined {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote: '"' | "'" | "`" | null = null;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (quote !== null) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth--;

    if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      code.startsWith(operator, i)
    ) {
      return [code.slice(0, i).trim(), code.slice(i + operator.length).trim()];
    }
  }

  return undefined;
}

function splitTopLevelCommaSeparated(code: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote: '"' | "'" | "`" | null = null;
  let start = 0;

  for (let i = 0; i <= code.length; i++) {
    const ch = i < code.length ? code[i]! : ",";
    if (quote !== null) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth--;

    if (
      ch === "," &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0
    ) {
      const part = code.slice(start, i).trim();
      if (part.length > 0) parts.push(part);
      start = i + 1;
    }
  }

  return parts;
}

function parseQuotedString(code: string): string | undefined {
  const trimmed = code.trim();
  if (trimmed.length < 2) return undefined;
  const quote = trimmed[0];
  if (
    (quote !== '"' && quote !== "'") ||
    trimmed[trimmed.length - 1] !== quote
  ) {
    return undefined;
  }
  let result = "";
  for (let i = 1; i < trimmed.length - 1; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length - 1) {
      result += trimmed[i + 1]!;
      i++;
      continue;
    }
    result += ch;
  }
  return result;
}

function valueEquals(left: Value, right: Value): boolean {
  if (left === right) return true;
  if (left === null || right === null) return left === right;
  if (typeof left !== "object" || typeof right !== "object") {
    return left === right;
  }
  if ("type" in left && "type" in right) {
    if (left.type !== right.type) return false;
    if (left.type === "list" && right.type === "list") {
      if (left.elements.length !== right.elements.length) return false;
      for (let i = 0; i < left.elements.length; i++) {
        if (!valueEquals(left.elements[i]!, right.elements[i]!)) return false;
      }
      return true;
    }
    if (left.type === "map" && right.type === "map") {
      if (left.keys.length !== right.keys.length) return false;
      for (let i = 0; i < left.keys.length; i++) {
        if (!valueEquals(left.keys[i]!, right.keys[i]!)) return false;
        if (!valueEquals(left.values[i]!, right.values[i]!)) return false;
      }
      return true;
    }
  }
  return false;
}

function resolveModuleName(env: Env, name: string): string | undefined {
  return (
    resolveModule(env, name) ?? (getModuleEntry(env, name) ? name : undefined)
  );
}

function resolveCallableReference(env: Env, name: string) {
  const direct = getCallable(env, name);
  if (direct !== undefined) return direct;
  const lastDot = name.lastIndexOf(".");
  if (lastDot > 0) {
    const moduleName = name.slice(0, lastDot);
    const callableName = name.slice(lastDot + 1);
    return getCallableInModule(env, moduleName, callableName);
  }
  return undefined;
}

function evalPipelineCode(code: string, env: Env): Value {
  const trimmed = code.trim();
  if (trimmed.length === 0 || trimmed === "null") return vNull();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;

  const eq = splitTopLevelOperator(trimmed, "==");
  if (eq !== undefined) {
    return valueEquals(
      evalPipelineCode(eq[0], env),
      evalPipelineCode(eq[1], env),
    );
  }

  const plus = splitTopLevelOperator(trimmed, "+");
  if (plus !== undefined) {
    const left = evalPipelineCode(plus[0], env);
    const right = evalPipelineCode(plus[1], env);
    if (typeof left === "number" && typeof right === "number") {
      return left + right;
    }
    return `${left ?? ""}${right ?? ""}`;
  }

  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }

  const quoted = parseQuotedString(trimmed);
  if (quoted !== undefined) {
    return quoted;
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return vList([]);
    return vList(
      splitTopLevelCommaSeparated(inner).map((part) =>
        evalPipelineCode(part, env),
      ),
    );
  }

  if (trimmed === "__MODULE__") {
    return env.currentModule?.name ?? vNull();
  }

  if (trimmed === "__CALLER__") {
    return env.caller?.name ?? vNull();
  }

  const bound = getValue(env, trimmed);
  if (bound !== undefined) {
    return bound;
  }

  return vNull();
}

function resolveAstOpArg(arg: unknown, env: Env): unknown {
  if (typeof arg === "string") {
    if (arg === "__MODULE__") return env.currentModule?.name ?? null;
    if (arg === "__CALLER__") return env.caller?.name ?? null;
    const bound = getValue(env, arg);
    if (bound !== undefined) return bound;
  }
  return arg;
}

function asAstNode(value: unknown): QAst | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    "kind" in value
  ) {
    return value as QAst;
  }
  return undefined;
}

function coerceAstChildren(value: unknown): readonly QAst[] {
  if (Array.isArray(value)) {
    return Object.freeze(
      value
        .map((item) => asAstNode(item))
        .filter((item): item is QAst => item !== undefined),
    );
  }
  if (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "list"
  ) {
    return Object.freeze(
      value.elements
        .map((item) => asAstNode(item))
        .filter((item): item is QAst => item !== undefined),
    );
  }
  const single = asAstNode(value);
  return single ? Object.freeze([single]) : Object.freeze([]);
}

function coerceConstructAttrs(value: unknown): ReadonlyMap<Symbol, AttrValue> {
  if (value instanceof Map) {
    return _makeAttrs([...value.entries()] as [Symbol, AttrValue][]);
  }
  return _makeAttrs([]);
}

function makeAstPrimitiveNode(
  kind: string,
  attrs: ReadonlyMap<Symbol, AttrValue>,
  children: readonly QAst[],
): QAst {
  const span = {
    start: { line: 0, col: 0 },
    end: { line: 0, col: 0 },
    offsets: { start: 0, end: 0 },
  };
  return Object.freeze({
    id: _nextExpId(),
    kind: kind as QAst["kind"],
    head: kind as QAst["head"],
    attrs,
    children: Object.freeze([...children]),
    meta: Object.freeze({
      span,
      origin: { _tag: "compiler" as const, reason: "ast_op" },
    }),
  }) as QAst;
}

function handlePipelineAstOp(op: string, args: unknown[], env: Env): Value {
  const resolvedArgs = args.map((arg) => resolveAstOpArg(arg, env));
  switch (op) {
    case "kind": {
      const ast = asAstNode(resolvedArgs[0]);
      return ast?.kind ?? vNull();
    }
    case "children": {
      const ast = asAstNode(resolvedArgs[0]);
      return vList(ast ? [...ast.children] : []);
    }
    case "attr": {
      const ast = asAstNode(resolvedArgs[0]);
      const attrName =
        typeof resolvedArgs[1] === "string" ? resolvedArgs[1] : undefined;
      if (!ast || attrName === undefined) return vNull();
      return (
        (ast.attrs.get(attrName as Symbol) as Value | undefined) ?? vNull()
      );
    }
    case "construct": {
      const kind =
        typeof resolvedArgs[0] === "string" ? resolvedArgs[0] : "group";
      const attrs =
        resolvedArgs.length >= 3
          ? coerceConstructAttrs(resolvedArgs[1])
          : _makeAttrs([]);
      const children =
        resolvedArgs.length >= 3
          ? coerceAstChildren(resolvedArgs[2])
          : coerceAstChildren(resolvedArgs[1]);
      return vAst(makeAstPrimitiveNode(kind, attrs, children));
    }
    case "escape": {
      const escaped = escapeToAst(
        (resolvedArgs[0] as Value | undefined) ?? vNull(),
        {
          span: {
            start: { line: 0, col: 0 },
            end: { line: 0, col: 0 },
            offsets: { start: 0, end: 0 },
          },
        },
        _nextExpId(),
      );
      return escaped.length > 0 ? vAst(escaped[0]!) : vNull();
    }
    case "is_ast":
      return asAstNode(resolvedArgs[0]) !== undefined;
    default:
      return vNull();
  }
}

function makePipelineCtx(env: Env, phase: "compile" | "macro"): EvalCtx {
  const extraHandlers = Object.freeze({
    lookupCallable: (name: string, currentEnv: Env) =>
      resolveCallableReference(currentEnv, name),
    resolveModule: (name: string, currentEnv: Env) =>
      resolveModuleName(currentEnv, name),
    astOp: (op: string, args: unknown[], currentEnv: Env) =>
      handlePipelineAstOp(op, args, currentEnv),
  });
  const seedHandlers = Object.freeze({
    evalCode: evalPipelineCode,
    ...extraHandlers,
  });
  const seedCtx =
    phase === "macro"
      ? makeMacroCtx(env, seedHandlers)
      : makeCompileCtx(env, seedHandlers);
  const handlers = makeCallableAwareHandlers(
    seedCtx,
    evalPipelineCode,
    extraHandlers,
  );
  return {
    ...seedCtx,
    handlers,
  };
}

async function ensureBuiltinModuleLoaded(
  env: Env,
  moduleName: string,
): Promise<Env> {
  if (
    moduleName !== "stdlib" ||
    getModuleEntry(env, moduleName) !== undefined
  ) {
    return env;
  }
  const stdlibCst = parseXml(STDLIB_SOURCE);
  const stdlibQast = lowerFile(stdlibCst, "/stdlib/stdlib.xml");
  const ctx = makePipelineCtx(env, "compile");
  const { ctx: finalCtx } = await evaluate(stdlibQast, ctx);
  return finalCtx.env;
}

/**
 * Create the evaluation context used during the expand phase.
 * Uses compile capabilities (quote/unquote allowed) with no-op code evaluation
 * (unquote results are escaped as null/code nodes in the no-op case).
 *
 * Task 108: Also uses compileEnv so macro lookups are available during expansion.
 */
function makeExpandCtx(compileEnv: Env): EvalCtx {
  return makePipelineCtx(compileEnv, "compile");
}

/**
 * Recursively expand a QAST node in the expand phase.
 *
 * Handles:
 *   - `quote`     → lowerQuote (unquote evaluation + splice-in)
 *   - `call`      → invoke macro if the script is registered as a macro
 *   - `alias`     → compile-env mutation (registerAlias), removed from output
 *   - `import`    → compile-env mutation (registerImportedFunction), removed
 *   - `require`   → compile-env mutation (requireModule), removed from output
 *   - `use`       → compile-env mutation (recordUse), removed from output
 *   - FILE        → expand compile block
 *   - Other nodes → recursively expand children
 *
 * Per goal.txt §20.7 and Task 110: alias/import/require/use are treated as
 * compile-env mutations during expansion (not runtime-visible nodes).
 *
 * Returns { nodes, ctx } where nodes is a QAst[] (supports splice-in) and ctx
 * carries any accumulated environment state (for macro binding accumulation).
 */
async function expandNode(
  node: QAst,
  ctx: EvalCtx,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  // ── quote: evaluate unquote expressions, splice results ────────────────────
  if (node.kind === QAST_KIND.QUOTE) {
    // lowerQuote returns the GROUP node containing the quoted+unquoted children.
    const expanded = await lowerQuote(node.children, ctx, node.meta);
    // Expand the quoted children (may contain more quotes/macros → fixpoint loop).
    return expandChildren(expanded.children, ctx);
  }

  // ── call: invoke macro if script is registered as a macro ─────────────────
  if (node.kind === QAST_KIND.CALL) {
    const scriptName = node.attrs.get("script") as string | undefined;
    const entry =
      scriptName !== undefined
        ? (ctx.handlers.lookupCallable(scriptName, ctx.env) as
            | { variant?: string; node: QAst }
            | undefined)
        : undefined;
    if (entry?.variant === "macro") {
      // Task 108: macro invocation during expand phase.
      // Per goal.txt §20: macro = compile-phase AST transformer.
      // Task 111: macro receives AST inputs (call children) and Value inputs.
      const macroNode = entry.node;

      // ── Task 111: Extract and bind macro arguments ─────────────────────────
      // Per goal.txt §8.4: macro receives AST / Value inputs.
      // Call children are passed as AST inputs: each child is wrapped as a VAst
      // and bound to __arg_N__ in the macro context.  The macro body uses
      // <unquote code="__arg_N__"> to splice the Nth argument into the output.
      const callChildren = node.children;
      let macroCtx = makeMacroCtx(ctx.env, ctx.handlers);

      // Task 111: Propagate outer __arg_N__ bindings so that nested macro
      // calls can access the original caller's arguments.  Without this, a
      // macro invoked inside another macro's body would lose access to the
      // caller's __arg_N__ bindings.
      macroCtx = propagateOuterArgs(ctx, macroCtx);

      for (let i = 0; i < callChildren.length; i++) {
        const argNode = callChildren[i]!;
        const argName = `__arg_${i}__` as string;
        macroCtx = {
          ...macroCtx,
          env: setTemp(macroCtx.env, argName, vAst(argNode)),
        };
      }

      // Task 118: Set up call site attribution for macro body evaluation.
      // __CALLER_SITE__ = outermost call site (never overwritten in nested expansions).
      //   Set only when not already established by an outer macro invocation.
      // __CALL_SITE__   = immediate call site (always updated for each macro call).
      // This dual-binding approach ensures that TEXT nodes from nested macro expansions
      // (e.g., macro A → call macro B → TEXT) are attributed to A's call site, not B's.
      const callerSiteExists =
        macroCtx.env.compileTemps.get("__CALLER_SITE__") !== undefined;
      if (!callerSiteExists) {
        macroCtx = {
          ...macroCtx,
          env: setTemp(macroCtx.env, "__CALLER_SITE__", vAst(node)),
        };
      }
      macroCtx = {
        ...macroCtx,
        env: setTemp(macroCtx.env, "__CALL_SITE__", vAst(node)),
      };

      // Task 119: Set env.caller to the module at the macro call site.
      // Per goal.txt §17.6: __CALLER__ is the compile-time caller context,
      // visible inside macro execution, read-only.  This enables macros to read
      // the caller's alias/import/require state.  env.caller is immutable, so
      // the macro cannot mutate the caller's context.
      macroCtx = {
        ...macroCtx,
        env: setCallerContext(macroCtx.env, ctx.env.currentModule),
      };

      // Determine macro body: unwrap COMPILE_BLOCK if present.
      const bodyChildren =
        macroNode.children.length > 0 &&
        macroNode.children[0]!.kind === QAST_KIND.COMPILE_BLOCK
          ? (macroNode.children[0] as QAst).children
          : macroNode.children;
      // Use current ctx.env (macros are registered in compileEnv during
      // the compile evaluation phase that ran before expand).
      // Evaluate all body children in sequence, threading the context.
      // Each evaluate() call returns an updated ctx for the next child.
      // We evaluate each child individually to capture all AST values
      // (not just the last one from a sequence function).
      // Task 113: Validate macro body before invocation.
      // During macro registration (compile phase), non-quote children are evaluated.
      // During macro invocation (expand phase), evalCode is a no-op → non-quote
      // children return null.  This means a macro body with non-quote/non-unquote
      // children silently produces empty output, which is almost certainly a bug.
      // We detect this at invocation time by checking bodyChildren.
      const nonQuoteChildren = bodyChildren.filter(
        (c) => c.kind !== QAST_KIND.QUOTE && c.kind !== QAST_KIND.UNQUOTE,
      );
      if (nonQuoteChildren.length > 0) {
        const macroName =
          (macroNode.attrs.get("name") as string | undefined) ?? scriptName;
        throw new Error(
          `Macro "${macroName}" has non-<quote> body children (${nonQuoteChildren.length}). ` +
            `Macro bodies must produce AST via <quote>. ` +
            `Did you forget to wrap output in <quote>, or use <code> instead of <quote><code>…</quote>?`,
        );
      }

      let currentCtx = macroCtx;
      const allNodes: QAst[] = [];
      for (const child of bodyChildren) {
        const { value: childVal, ctx: childCtx } = await evaluate(
          child,
          currentCtx,
        );
        currentCtx = childCtx;
        // VAst values (from quote) contribute their children to the output.
        if (
          typeof childVal === "object" &&
          childVal !== null &&
          "id" in childVal &&
          "kind" in childVal
        ) {
          const childAst = childVal as unknown as QAst;
          const { nodes: childNodes, ctx: childCtx2 } = await expandChildren(
            childAst.children,
            childCtx,
          );
          allNodes.push(...childNodes);
          currentCtx = childCtx2;
        }
      }
      return { nodes: Object.freeze(allNodes), ctx: currentCtx };
    }
    // Not a macro call (not bound, or bound but not a macro): return the
    // call node unchanged.  Script calls are runtime-only; function/script
    // refs are inert data.  In both cases the call stays in the output.
    return { nodes: [node], ctx };
  }

  // ── SCRIPT: expand macro calls in script body ─────────────────────────────
  // Per goal.txt §22.2: expansion runs to fixpoint before normalize/IR.
  // Script bodies contain runtime nodes (TEXT, INPUT, etc.) which are not
  // permitted in MACRO-phase evaluation.  We only expand:
  //   - CALL nodes bound as macros → replaced by macro output
  // Other runtime nodes are left as-is for runtime execution. Surface <choice>
  // has already been lowered to CALL stdlib.choice before this stage.
  if (node.kind === QAST_KIND.SCRIPT) {
    const result: QAst[] = [];
    let currentCtx = ctx;
    for (const child of node.children) {
      if (child.kind === QAST_KIND.CALL) {
        // Expand macro calls inline (may replace the call with macro output).
        const { nodes: expanded, ctx: childCtx } = await expandNode(
          child,
          currentCtx,
        );
        result.push(...expanded);
        currentCtx = childCtx;
      } else {
        // Runtime nodes (TEXT, INPUT, etc.) and other non-call children are
        // left as-is for runtime execution.
        result.push(child);
      }
    }
    const newScript = Object.freeze({
      ...node,
      children: Object.freeze(result),
    }) as QAst;
    return { nodes: [newScript], ctx: currentCtx };
  }

  // ── MACRO: expand children but skip quote/unquote (evaluated at invoke time)
  // Per goal.txt §8.4: macro = compile-phase AST transformer.  The macro body
  // (quote/unquote) must be evaluated when the macro is invoked, not when the
  // macro definition is encountered during expand.  Evaluating quote during expand
  // would process <unquote code="__arg_N__"> with no arguments bound (→ null),
  // corrupting the macro body.  Task 111.
  // We still process directive children (alias/import/require/use) but skip
  // quote/unquote so they are preserved for invoke-time evaluation.
  if (node.kind === QAST_KIND.MACRO) {
    const { nodes: expandedChildren, ctx: childCtx } =
      await expandMacroChildren(node.children, ctx);
    const newMacro = Object.freeze({
      ...node,
      children: Object.freeze(expandedChildren),
    }) as QAst;
    return { nodes: [newMacro], ctx: childCtx };
  }

  // ── alias: compile-time module alias — mutate env, remove from output ─────
  // Per goal.txt §20.7 and Task 110: alias is a compile-env mutation during
  // expansion.  It registers the alias in the env and disappears from the output.
  if (isAlias(node)) {
    const as = node.attrs.get("as") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (as && from) {
      const newEnv = registerAlias(ctx.env, as, from);
      return { nodes: [], ctx: { ...ctx, env: newEnv } };
    }
    return { nodes: [], ctx };
  }

  // ── import: compile-time function import — mutate env, remove from output ─
  // Per goal.txt §20.7 and Task 110: import is a compile-env mutation during
  // expansion.  The lookupCallable handler is a no-op in the expand phase, so
  // import has no effect here beyond disappearing from the output.
  if (isImport(node)) {
    const fn = node.attrs.get("function") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (fn && from) {
      // Try to resolve through the expand context's handlers (noop in expand).
      const resolved = ctx.handlers.resolveModule?.(from, ctx.env) ?? from;
      const entry =
        ctx.handlers.lookupCallable?.(`${resolved}.${fn}`, ctx.env) ??
        ctx.handlers.lookupCallable?.(fn, ctx.env);
      if (entry) {
        const newEnv = registerImportedFunction(
          ctx.env,
          fn,
          fn,
          (entry as { node: QAst }).node,
          resolved,
        );
        return { nodes: [], ctx: { ...ctx, env: newEnv } };
      }
    }
    return { nodes: [], ctx };
  }

  // ── require: compile-time module requirement — mutate env, remove from output
  // Per goal.txt §20.7 and Task 110: require is a compile-env mutation during
  // expansion.  It registers the required module in the env and disappears.
  if (isRequire(node)) {
    const moduleName = node.attrs.get("module") as string | undefined;
    if (moduleName) {
      const loadedEnv = await ensureBuiltinModuleLoaded(ctx.env, moduleName);
      const newEnv = requireModule(loadedEnv, moduleName);
      return { nodes: [], ctx: { ...ctx, env: newEnv } };
    }
    return { nodes: [], ctx };
  }

  // ── use: expand use M, opts as require M + M.__using__(opts) ───────────────
  // Per goal.txt §17.4 and Task 120: use M, opts expands to:
  //   1. require M        → registers module M in the env
  //   2. M.__using__(opts) → invokes the __using__ macro with opts
  // The AST returned by __using__ is injected at the use site.
  if (isUse(node)) {
    const moduleName = node.attrs.get("module") as string | undefined;
    if (!moduleName) {
      return { nodes: [], ctx };
    }

    // Step 1: require M — register module M in the env.
    const loadedEnv = await ensureBuiltinModuleLoaded(ctx.env, moduleName);
    const afterRequire = requireModule(loadedEnv, moduleName);

    // Step 2: look up M.__using__ in the provider module's namespace.
    const macroEntry = getCallableInModule(
      afterRequire,
      moduleName,
      "__using__",
    );
    if (!macroEntry || macroEntry.variant !== "macro") {
      // Per goal.txt §17.4 and Task 121: use M, opts requires M.__using__ to
      // be a macro. Throw with the USE node's span so diagnostics point there.
      const span = node.meta.span;
      throw {
        message: `use ${moduleName} requires module "${moduleName}" to define a \`__using__\` macro (via <macro name="__using__">), but none was found`,
        span: {
          line: span.start.line,
          col: span.start.col,
          offset: span.offsets.start,
        },
      };
    }

    const optsValue = (node.attrs.get("opts") as string | undefined) ?? "null";

    // Step 3: set up macro context with __arg_0__ = opts string value.
    // makeMacroCtx creates a hygienic context; propagateOuterArgs copies
    // __arg_0__ from ctx into macroCtx so the macro can read it.
    let macroCtx = makeMacroCtx(afterRequire, ctx.handlers);
    macroCtx = propagateOuterArgs(ctx, macroCtx);
    macroCtx = {
      ...macroCtx,
      env: setTemp(macroCtx.env, "__arg_0__", vString(optsValue)),
    };

    // __using__ should see the caller as the current module (where use appears).
    // Task 125: Also update currentModule so __MODULE__ returns the consumer module name.
    macroCtx = {
      ...macroCtx,
      env: setModuleContext(
        setCallerContext(macroCtx.env, ctx.env.currentModule),
        ctx.env.currentModule,
      ),
    };

    // Step 5: invoke the __using__ macro by evaluating its body.
    const macroNode = macroEntry.node;
    const bodyChildren =
      macroNode.children.length > 0 &&
      macroNode.children[0]!.kind === QAST_KIND.COMPILE_BLOCK
        ? (macroNode.children[0] as QAst).children
        : macroNode.children;

    const nonQuoteChildren = bodyChildren.filter(
      (c) => c.kind !== QAST_KIND.QUOTE && c.kind !== QAST_KIND.UNQUOTE,
    );
    if (nonQuoteChildren.length > 0) {
      throw new Error(
        `__using__ macro must only produce AST via <quote>; ` +
          `found ${nonQuoteChildren.length} non-quote children`,
      );
    }

    let currentCtx = macroCtx;
    const allNodes: QAst[] = [];
    for (const child of bodyChildren) {
      const { value: childVal, ctx: childCtx } = await evaluate(
        child,
        currentCtx,
      );
      currentCtx = childCtx;
      if (
        typeof childVal === "object" &&
        childVal !== null &&
        "id" in childVal &&
        "kind" in childVal
      ) {
        const childAst = childVal as unknown as QAst;
        const { nodes: childNodes, ctx: childCtx2 } = await expandChildren(
          childAst.children,
          childCtx,
        );
        allNodes.push(...childNodes);
        currentCtx = childCtx2;
      }
    }

    // Step 6: record the use and return the __using__ output at the use site.
    const newEnv = recordUse(afterRequire, moduleName);
    return { nodes: Object.freeze(allNodes), ctx: { ...ctx, env: newEnv } };
  }

  // ── MODULE: expand children and detect conflicting injected definitions ─────
  // Per Task 123: when multiple use M, opts statements in the same module
  // inject definitions (from __using__ output) with the same name, and the local
  // module does NOT define that name, it is a conflict.
  //
  // Strategy: first, collect names of actual local definitions from the source.
  // Then expand children, tracking names injected by each USE.  Finally, check for
  // conflicts (same name from multiple USE injections with no local override).
  if (isModule(node)) {
    // Collect local definition names BEFORE expanding USE injections.
    // Only names from the ORIGINAL source children count as "local".
    const preExpandedLocalNames = new Set<string>();
    for (const child of node.children) {
      const defName = getDefinitionName(child);
      if (defName !== undefined) preExpandedLocalNames.add(defName);
    }

    const result: QAst[] = [];
    let currentCtx = ctx;

    // Track all names injected by USE, keyed by name.
    // Each entry is a list of {module, span} for each USE node that injected it.
    const nameToInjections = new Map<
      string,
      {
        moduleName: string;
        span: { line: number; col: number; offset: number };
      }[]
    >();

    for (const child of node.children) {
      const { nodes: expanded, ctx: childCtx } = await expandNode(
        child,
        currentCtx,
      );

      // Detect injected definitions from USE output.
      if (isUse(child)) {
        const useModuleName =
          (child.attrs.get("module") as string | undefined) ?? "?";
        const useSpanRaw = child.meta.span;
        const useSpan = {
          line: useSpanRaw.start.line,
          col: useSpanRaw.start.col,
          offset: useSpanRaw.offsets.start,
        };
        for (const n of expanded) {
          const defName = getDefinitionName(n);
          if (defName !== undefined) {
            const injections = nameToInjections.get(defName) ?? [];
            injections.push({ moduleName: useModuleName, span: useSpan });
            nameToInjections.set(defName, injections);
          }
        }

        // Per Task 124: local definitions take priority over use-injected definitions.
        // Filter out any injected definitions from USE that would shadow a local name.
        const filtered = expanded.filter((n) => {
          const defName = getDefinitionName(n);
          return defName === undefined || !preExpandedLocalNames.has(defName);
        });
        result.push(...filtered);
      } else {
        result.push(...expanded);
      }

      currentCtx = childCtx;
    }

    // Conflict detection: any name injected by more than one USE without local override.
    // Use preExpandedLocalNames (from original source children) so that injected
    // definitions don't incorrectly shadow the conflict check.
    for (const [name, injections] of nameToInjections) {
      if (injections.length > 1 && !preExpandedLocalNames.has(name)) {
        // Report conflict at the second injection's span.
        const secondInjection = injections[1]!;
        throw {
          message:
            `conflicting injected definition \`${name}\` from multiple \`use\` expansions; ` +
            `injected by ${injections.map((i) => `"${i.moduleName}"`).join(", ")} with no local override`,
          span: {
            line: secondInjection.span.line,
            col: secondInjection.span.col,
            offset: secondInjection.span.offset,
          },
        };
      }
    }

    const newModule = Object.freeze({
      ...node,
      children: Object.freeze(result),
    }) as QAst;
    return { nodes: [newModule], ctx: currentCtx };
  }

  // ── FILE: expand compile block child ─────────────────────────────────────
  if (node.kind === QAST_KIND.FILE) {
    const [cb] = node.children as readonly [QAst];
    const { nodes: expandedCbArr, ctx: cbCtx } = await expandNode(cb, ctx);
    const expandedCb = expandedCbArr[0]!;
    const newFile = Object.freeze({
      ...node,
      children: Object.freeze([expandedCb]),
    }) as QAst;
    return { nodes: [newFile], ctx: cbCtx };
  }

  // ── default: expand children ─────────────────────────────────────────────
  // ── TEXT: expand children (quote/unquote inside TEXT from macro expansion) ─
  // Normal TEXT nodes have no children (lowering discards them).  But during
  // macro expansion, a TEXT node can have QUOTE/UNQUOTE children (from the
  // macro output).  We must expand them here so that <text><unquote code="__arg_0__"/></text>
  // inside __using__ produces the correct output.
  if (isText(node)) {
    const { nodes: expandedChildren, ctx: childCtx } = await expandChildren(
      node.children,
      ctx,
    );
    // If children are unchanged (same references), return the node as-is.
    if (
      expandedChildren.length === node.children.length &&
      expandedChildren.every((c, i) => c === node.children[i])
    ) {
      return { nodes: [node], ctx };
    }
    const newNode = Object.freeze({
      ...node,
      children: Object.freeze([...expandedChildren]),
    }) as QAst;
    return { nodes: [newNode], ctx: childCtx };
  }

  const { nodes: expandedChildren, ctx: childCtx } = await expandChildren(
    node.children,
    ctx,
  );
  const newNode = Object.freeze({
    ...node,
    children: Object.freeze(expandedChildren),
  }) as QAst;
  return { nodes: [newNode], ctx: childCtx };
}

/**
 * Expand children, threading context and flattening splice-in results.
 */
async function expandChildren(
  children: readonly QAst[],
  ctx: EvalCtx,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  const result: QAst[] = [];
  let currentCtx = ctx;
  for (const child of children) {
    const { nodes, ctx: childCtx } = await expandNode(child, currentCtx);
    result.push(...nodes);
    currentCtx = childCtx;
  }
  return { nodes: Object.freeze(result), ctx: currentCtx };
}

/**
 * Expand macro definition children, skipping quote/unquote and their containing
 * compile_block nodes.
 *
 * Per goal.txt §8.4 and Task 111: macro bodies (quote/unquote) must be evaluated
 * at invoke time, not during expand.  The COMPILE_BLOCK wrapping the body would
 * trigger recursive processing of the quote via expandChildren → expandNode → lowerQuote,
 * which would evaluate unquote with no arguments bound (→ null).  By returning
 * COMPILE_BLOCK as-is, the quote stays unprocessed until invoke time.
 *
 * Directive children (alias/import/require/use) are still processed via expandNode.
 */
async function expandMacroChildren(
  children: readonly QAst[],
  ctx: EvalCtx,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  const result: QAst[] = [];
  let currentCtx = ctx;
  for (const child of children) {
    // Skip quote/unquote directly (quote evaluation deferred to invoke time).
    if (child.kind === QAST_KIND.QUOTE || child.kind === QAST_KIND.UNQUOTE) {
      result.push(child);
      continue;
    }
    // Skip compile_block: it wraps quote/unquote which must not be processed here.
    // Returning it as-is preserves the body for invoke-time evaluation.
    if (child.kind === QAST_KIND.COMPILE_BLOCK) {
      result.push(child);
      continue;
    }
    // For other children (alias/import/require/use), use expandNode.
    const { nodes, ctx: childCtx } = await expandNode(child, currentCtx);
    result.push(...nodes);
    currentCtx = childCtx;
  }
  return { nodes: Object.freeze(result), ctx: currentCtx };
}

/**
 * Return the definition name of a node if it is a function, macro, or script.
 * If the node is a GROUP (from quote evaluation), check its first child.
 * Used by the MODULE handler to detect conflicting injected definitions.
 */
function getDefinitionName(n: QAst): string | undefined {
  if (isFunction(n) || isMacro(n) || isScript(n)) {
    return (n.attrs.get("name") as string | undefined) ?? undefined;
  }
  // GROUP nodes wrap the output of quote evaluation — unwrap to check the content.
  if (n.kind === QAST_KIND.GROUP && n.children.length > 0) {
    return getDefinitionName(n.children[0]!);
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Module metadata extraction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract module metadata (persist attrs) from a normalized QAST tree.
 *
 * Per goal.txt §24: "attr mode="persist" 以模块元数据形式保留" (persist attrs are
 * retained as module metadata).  This function walks the normalized AST and collects
 * the __meta attribute from every MODULE node, returning a flat array of ModuleMeta
 * records in source-file traversal order.
 *
 * The __meta attribute on each module node was populated by normalizeQast() via
 * collectPersistAttrs(), which accumulates all persist attrs from the module's
 * subtree (including nested modules and compile_blocks) in pre-order traversal order.
 *
 * What is included:
 *   - All modules with at least one persist attr (moduleName + attrs)
 *   - Modules with no persist attrs are excluded (empty array for that module)
 *
 * What is NOT included:
 *   - File-level persist attrs (they are stored in the FILE node's __meta, not a module)
 *   - Modules with no persist attrs anywhere in their subtree
 */
function collectModuleMeta(root: QAst): readonly ModuleMeta[] {
  const result: ModuleMeta[] = [];
  collectModuleMetaImpl(root, result);
  return Object.freeze(result);
}

function collectModuleMetaImpl(node: QAst, out: ModuleMeta[]): void {
  if (isModule(node)) {
    const moduleName =
      (node.attrs.get("name" as Symbol) as string | undefined) ?? "";
    const rawMeta = node.attrs.get("__meta" as Symbol);
    const attrs =
      (rawMeta as readonly { name: string; value: unknown }[] | undefined) ??
      [];
    // Only include modules that actually have persist attrs.
    if (attrs.length > 0) {
      out.push(
        Object.freeze({
          moduleName,
          attrs: Object.freeze([...attrs]),
        }),
      );
    }
    // Recurse into module children to find nested modules.
    for (const child of node.children) {
      collectModuleMetaImpl(child, out);
    }
  } else if (node.kind === QAST_KIND.FILE) {
    // FILE.__meta is populated by normalizeQast (collectPersistAttrs) and contains
    // the FILE's file-level attrs. We intentionally skip FILE entries here:
    // - File-level metadata is accessible via normalizedAst FILE node's __meta.
    // - Only named MODULEs are included in moduleMeta.
    for (const child of node.children) {
      collectModuleMetaImpl(child, out);
    }
  } else {
    // For all other node types (compile_block, script, function, etc.): recurse.
    for (const child of node.children) {
      collectModuleMetaImpl(child, out);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run the full compile pipeline on source text and return all five artifacts.
 *
 * @param source     The XML source text to compile.
 * @param sourcePath Optional source file path (for metadata only).
 * @returns All five pipeline artifacts (parsed AST, expanded AST, compile Env,
 *          normalized AST, IR).
 *
 * The function never throws; all errors are accumulated as diagnostics.
 * If any stage fails, the artifacts up to that point are still returned
 * (with the error recorded in diagnostics).
 */
export async function compileSource(
  source: string,
  sourcePath?: string,
): Promise<PipelineArtifacts> {
  const diagnostics: PipelineDiagnostic[] = [];

  // ── Stage 1: Parse XML → CST ────────────────────────────────────────────
  let cst: ReturnType<typeof parseXml>;
  try {
    cst = parseXml(source);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    // Cannot produce any artifacts without a valid CST.
    return emptyArtifacts(diagnostics, sourcePath);
  }

  // ── Stage 2: Lower CST → QAST (parsed AST) ─────────────────────────────
  let parsedAst: QAst;
  try {
    parsedAst = lowerFile(cst, sourcePath);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst: null,
      expandedAst: null,
      compileEnv: null,
      normalizedAst: null,
      ir: [],
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  // ── Stage 3: Validate QAST ──────────────────────────────────────────────
  const validationErrors = validateQast(parsedAst);
  for (const ve of validationErrors) {
    diagnostics.push({
      message: ve.message,
      severity: ve.severity ?? "error",
      line: ve.span.line,
      col: ve.span.col,
      offset: ve.span.offset,
    });
  }

  // ── Stage 4: Compile evaluation (execute file top-level as compile block) ─
  // Per goal.txt §7.3 and §10.1: the file top-level is a compile block.
  // Evaluating it registers module/function/macro/script definitions, aliases,
  // imports, requires, and executes compile-time code (temp/attr/code) in
  // sequential visibility order.
  // Task 108: Must run BEFORE expandAst so macros are registered for expansion.
  let compileEnv: Env;
  try {
    compileEnv = await runCompileEvaluation(parsedAst);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst: null,
      compileEnv: null,
      normalizedAst: null,
      ir: [],
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  // ── Stage 5: Macro expansion (quote/unquote + macro invocation to fixpoint) ─
  // Per goal.txt §20:
  //   - `<quote>` captures its body as AST nodes; `<unquote>` splices results
  //   - macro = compile-phase AST transformer; expansion must stay in QAST until fixpoint
  //   - Expansion loop: expand → check → repeat until stable
  // Task 108: expandAst now accepts compileEnv and invokes macro calls to fixpoint.
  let expandedAst: QAst;
  try {
    expandedAst = await expandAst(parsedAst, compileEnv);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst: null,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  // ── Stage 6: Normalize AST ──────────────────────────────────────────────
  let normalizedAst: QAst;
  try {
    normalizedAst = normalizeQast(expandedAst);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  // ── Stage 7: Lower to Core IR ──────────────────────────────────────────
  let ir: ReturnType<typeof lowerToIr>;
  try {
    ir = lowerToIr(normalizedAst, sourcePath);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst,
      ir: [],
      moduleMeta: collectModuleMeta(normalizedAst),
      diagnostics,
    };
  }

  const moduleMeta = collectModuleMeta(normalizedAst);

  return {
    sourceFile: sourcePath,
    parsedAst,
    expandedAst,
    compileEnv,
    normalizedAst,
    ir,
    moduleMeta,
    diagnostics: Object.freeze(diagnostics),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Create an empty artifacts object for early-error cases. */
function emptyArtifacts(
  diagnostics: PipelineDiagnostic[],
  sourceFile?: string,
): PipelineArtifacts {
  return {
    sourceFile,
    parsedAst: null,
    expandedAst: null,
    compileEnv: null,
    normalizedAst: null,
    ir: [],
    moduleMeta: Object.freeze([]),
    diagnostics: Object.freeze(diagnostics),
  };
}

/**
 * Execute the file top-level as a compile-time lexical block.
 *
 * Per goal.txt §7.3 and §10.1: the file top-level is a compile block.
 * This step evaluates it using the canonical evaluate() core in compile phase,
 * which:
 *   - Registers module/function/macro/script definitions in the Env
 *   - Registers alias/import/require directives in the Env
 *   - Executes compile-time code (temp/attr/code) in sequential order
 *   - Makes effects of earlier items visible to later items
 *
 * The returned Env carries all compile-time state for use by subsequent passes.
 */
async function runCompileEvaluation(parsedAst: QAst): Promise<Env> {
  const env = emptyEnv();
  const ctx = makePipelineCtx(env, "compile");
  const { ctx: finalCtx } = await evaluate(parsedAst, ctx);
  return finalCtx.env;
}

/** Convert a caught error into a PipelineDiagnostic.
 *  The error may be a CompileError { message, span } plain object (from lower.ts)
 *  or a standard JS Error.  For EvalCodeError (Task 104), also surface the
 *  script id, source file, and call stack for full runtime context. */
function diagFromError(
  err: unknown,
  severity: "error" | "warning" | "info",
): PipelineDiagnostic {
  // Handle EvalCodeError with full script/span/callStack context (Task 104).
  if (err instanceof EvalCodeError) {
    return {
      message: err.message,
      severity,
      line: err.span.line,
      col: err.span.col,
      offset: err.span.offset,
      sourceFile: err.sourceFile,
      scriptId: err.scriptId,
      callStack: err.callStack,
    };
  }
  // Handle CompileError plain objects (thrown by lower.ts)
  if (err !== null && typeof err === "object" && "span" in err) {
    const span = err.span as { line?: number; col?: number; offset?: number };
    const msg = "message" in err ? String(err.message) : "unknown error";
    return {
      message: msg,
      severity,
      line: span?.line ?? 1,
      col: span?.col ?? 1,
      offset: span?.offset ?? 0,
    };
  }
  // Handle standard Error objects
  if (err instanceof Error) {
    return {
      message: err.message,
      severity,
      line: 1,
      col: 1,
      offset: 0,
    };
  }
  // Fallback: stringify the unknown
  return {
    message: String(err),
    severity,
    line: 1,
    col: 1,
    offset: 0,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Re-exports for convenience
// ─────────────────────────────────────────────────────────────────────────────

export { parseXml } from "../parser/index.js";
export { lowerFile } from "../qast/lower.js";
export { validateQast } from "../validate/index.js";
export { normalizeQast } from "../normalize/index.js";
export { lowerToIr } from "../ir/lower.js";
