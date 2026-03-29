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
 * Macro expansion (§20) runs in the shared QAST loop and now uses the same
 * JS-backed compile evaluator interface as compile-time registration.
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
  type QAstKind,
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
  isAttr,
} from "../qast/types.js";
import { STDLIB_SOURCE } from "../stdlib/index.js";
import { isXmlSyntaxError, parseXml } from "../parser/index.js";
import { lowerFile } from "../qast/lower.js";
import { printSerializedQast } from "../qast/serialize.js";
import { validateQast } from "../validate/index.js";
import {
  canonicalizeDeclaredNameList,
  canonicalizeXmlFriendlyCodeSurface,
  normalizeQast,
} from "../normalize/index.js";
import { lowerToIr } from "../ir/lower.js";
import { printSerializedIrProgram } from "../ir/serialize.js";
import type { ModuleMeta } from "../ir/types.js";
import type {
  ModuleGraphDependency,
  ModuleGraphNode,
  ModuleExportSymbol,
  ModuleInspection,
  PipelineArtifacts,
  PipelineDiagnosticClass,
  PipelineDiagnostic,
  PipelineSourceInput,
} from "../ir/types.js";
import {
  emptyEnv,
  callerRefName,
  getCallable,
  getCallableDefiningModule,
  getCallableInModule,
  getModuleEntry,
  getValue,
  moduleRefName,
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
  EvalCodeError,
  executeScript,
  resumeRuntimeInput,
} from "../eval/index.js";
import { isSignal, type EvalCtx, type EvalHandlers } from "../eval/types.js";
import type { Value } from "../value/types.js";
import { vAst, vList, vMap, vNull, vString } from "../value/types.js";
import { createAstApi } from "../ast/index.js";

const MODULE_REFLECTION_TEMP = "__MODULE_REFLECTION__";

// ─────────────────────────────────────────────────────────────────────────────
// Macro expansion — quote/unquote + macro invocation to fixpoint (Task 108)
// ─────────────────────────────────────────────────────────────────────────────

interface MacroExpansionFrame {
  readonly macroName: string;
  readonly line: number;
  readonly col: number;
  readonly offset: number;
  readonly sourceFile?: string;
}

interface MacroExpansionState {
  remainingMacroSteps: number;
  readonly chain: MacroExpansionFrame[];
}

interface MacroExpansionErrorShape {
  readonly message: string;
  readonly span: {
    readonly line: number;
    readonly col: number;
    readonly offset: number;
  };
  readonly sourceFile?: string;
  readonly expansionChain: readonly MacroExpansionFrame[];
}

interface DefinitionIdentity {
  readonly key: string;
  readonly name: string;
}

interface TemplateContractRequirement {
  readonly kind: "hook" | "contract";
  readonly expectedName: string;
  readonly rawValue: string;
  readonly moduleName: string;
  readonly line: number;
  readonly col: number;
  readonly offset: number;
}

interface BuiltinModuleSource {
  readonly source: string;
  readonly sourceFile: string;
}

type DirectiveKind = "alias" | "import" | "require" | "use";
export type PrintablePipelineArtifact = "expandedAst" | "normalizedAst" | "ir";

const BUILTIN_MODULE_SOURCES: ReadonlyMap<string, BuiltinModuleSource> =
  Object.freeze(
    new Map([
      [
        "stdlib",
        Object.freeze({
          source: STDLIB_SOURCE,
          sourceFile: "/stdlib/stdlib.xml",
        }),
      ],
    ]),
  );

function isMacroExpansionError(err: unknown): err is MacroExpansionErrorShape {
  return (
    err !== null &&
    typeof err === "object" &&
    "expansionChain" in err &&
    Array.isArray((err as { expansionChain?: unknown }).expansionChain) &&
    "span" in err
  );
}

function macroExpansionFrame(
  macroName: string,
  callNode: QAst,
): MacroExpansionFrame {
  return Object.freeze({
    macroName,
    line: callNode.meta.span.start.line,
    col: callNode.meta.span.start.col,
    offset: callNode.meta.span.offsets.start,
    sourceFile: callNode.meta.sourceFile,
  });
}

function makeMacroExpansionError(
  message: string,
  chain: readonly MacroExpansionFrame[],
): MacroExpansionErrorShape {
  const primary = chain[0];
  const primaryCause = message
    .replace(
      /^\[macro-expand\]\s+expansion failed(?: at call to "[^"]+")?:\s*/u,
      "",
    )
    .trim();
  const formattedMessage = primary
    ? `[macro-expand] expansion failed at call to "${primary.macroName}": ${primaryCause}`
    : `[macro-expand] expansion failed: ${primaryCause}`;
  return {
    message: formattedMessage,
    span: primary
      ? {
          line: primary.line,
          col: primary.col,
          offset: primary.offset,
        }
      : { line: 1, col: 1, offset: 0 },
    sourceFile: primary?.sourceFile,
    expansionChain: Object.freeze([...chain]),
  };
}

function wrapMacroExpansionError(
  err: unknown,
  chain: readonly MacroExpansionFrame[],
): MacroExpansionErrorShape {
  if (isMacroExpansionError(err)) {
    return err;
  }
  if (err instanceof EvalCodeError) {
    return makeMacroExpansionError(err.message, chain);
  }
  if (err !== null && typeof err === "object" && "message" in err) {
    return makeMacroExpansionError(String(err.message), chain);
  }
  return makeMacroExpansionError(String(err), chain);
}

function nodeStartSpan(node: QAst): {
  line: number;
  col: number;
  offset: number;
} {
  return {
    line: node.meta.span.start.line,
    col: node.meta.span.start.col,
    offset: node.meta.span.offsets.start,
  };
}

function throwDirectiveResolutionError(node: QAst, message: string): never {
  throw {
    message,
    span: nodeStartSpan(node),
    sourceFile: node.meta.sourceFile,
  };
}

function formatResolvedModuleTarget(
  rawModuleName: string,
  resolvedModuleName: string,
): string {
  return rawModuleName === resolvedModuleName
    ? `module "${rawModuleName}"`
    : `module "${rawModuleName}" (resolved to "${resolvedModuleName}")`;
}

function moduleRefExists(env: Env, moduleName: string): boolean {
  const entry = getModuleEntry(env, moduleName);
  return entry !== undefined && "node" in entry;
}

async function resolveDirectiveModuleOrThrow(
  ctx: EvalCtx,
  node: QAst,
  directive: Exclude<DirectiveKind, "alias">,
  rawModuleName: string,
  purpose: string,
): Promise<{ env: Env; resolvedModuleName: string }> {
  let env = ctx.env;
  if (BUILTIN_MODULE_SOURCES.has(rawModuleName)) {
    env = await ensureBuiltinModuleLoaded(env, rawModuleName);
  }

  const moduleEntry = getModuleEntry(env, rawModuleName);
  const aliasTarget =
    moduleEntry !== undefined && "from" in moduleEntry
      ? moduleEntry.from
      : undefined;
  const resolvedModuleName = resolveModuleName(env, rawModuleName);

  if (resolvedModuleName !== undefined) {
    if (BUILTIN_MODULE_SOURCES.has(resolvedModuleName)) {
      env = await ensureBuiltinModuleLoaded(env, resolvedModuleName);
    }
    if (
      BUILTIN_MODULE_SOURCES.has(resolvedModuleName) ||
      moduleRefExists(env, resolvedModuleName)
    ) {
      return { env, resolvedModuleName };
    }
  }

  if (aliasTarget !== undefined) {
    throwDirectiveResolutionError(
      node,
      `[alias] failed to resolve alias "${rawModuleName}" -> "${aliasTarget}" ` +
        `while resolving ${purpose}: target module not found or alias chain is cyclic`,
    );
  }

  throwDirectiveResolutionError(
    node,
    `[${directive}] failed to resolve module "${rawModuleName}" while resolving ${purpose}: ` +
      `module not found`,
  );
}

function makeRunawayExpansionError(
  state: MacroExpansionState,
): MacroExpansionErrorShape {
  const chain =
    state.chain.length > 0
      ? state.chain
      : [
          Object.freeze({
            macroName: "<expand>",
            line: 1,
            col: 1,
            offset: 0,
          }),
        ];
  return makeMacroExpansionError(
    `macro expansion exceeded the deterministic step budget before reaching a fixpoint`,
    chain,
  );
}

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
  const state: MacroExpansionState = {
    remainingMacroSteps: 100,
    chain: [],
  };

  let changed = true;
  let iterations = 0;
  const MAX_ITERATIONS = 100; // Guard against runaway expansion

  // Fixpoint loop: repeat until no more macro calls or quotes remain.
  while (changed && iterations < MAX_ITERATIONS) {
    iterations++;
    const prev = current;
    const result = await expandNode(current, ctx, state);
    // expandNode returns {nodes, ctx}; the root FILE is always a single element.
    const expanded = result.nodes.length === 1 ? result.nodes[0]! : current;
    // Thread the context forward (macro invocations may accumulate env state).
    ctx = result.ctx;
    // Check for fixpoint: did the AST change?
    changed = !astEqual(expanded, prev);
    current = expanded;
  }

  if (changed) {
    throw makeRunawayExpansionError(state);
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

function cloneAttrValue(value: AttrValue): AttrValue {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((entry) => cloneAttrValue(entry)));
  }
  return value;
}

function cloneAttrMap(
  attrs: ReadonlyMap<Symbol, AttrValue>,
): ReadonlyMap<Symbol, AttrValue> {
  return _makeAttrs(
    [...attrs.entries()].map(([key, value]) => [key, cloneAttrValue(value)]),
  );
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

function resolveModuleName(env: Env, name: string): string | undefined {
  return (
    resolveModule(env, name) ?? (getModuleEntry(env, name) ? name : undefined)
  );
}

function resolveCallableReference(
  env: Env,
  name: string,
  scopeModuleAbsoluteName?: string,
) {
  const direct = getCallable(env, name, scopeModuleAbsoluteName);
  if (direct !== undefined) return direct;
  const lastDot = name.lastIndexOf(".");
  if (lastDot > 0) {
    const moduleName = name.slice(0, lastDot);
    const callableName = name.slice(lastDot + 1);
    return getCallableInModule(env, moduleName, callableName);
  }
  return undefined;
}

function isListValue(
  value: unknown,
): value is { type: "list"; elements: Value[] } {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "list" &&
    "elements" in value
  );
}

function isMapValue(value: unknown): value is {
  type: "map";
  keys: readonly Value[];
  values: readonly Value[];
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "map" &&
    "keys" in value &&
    "values" in value
  );
}

function isValueObject(
  value: unknown,
): value is Exclude<Value, null | boolean | number | string | QAst> {
  return (
    isListValue(value) ||
    isMapValue(value) ||
    (typeof value === "object" &&
      value !== null &&
      "type" in value &&
      (value.type === "function_ref" || value.type === "script_ref"))
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function attrValueFromJs(value: unknown): AttrValue {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  const ast = asAstNode(value);
  if (ast !== undefined) return ast;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => attrValueFromJs(item)));
  }
  return String(value);
}

function valueToJs(value: Value): unknown {
  if (value === null || typeof value !== "object") return value;
  if (isListValue(value)) {
    return value.elements.map((element) => valueToJs(element));
  }
  if (isMapValue(value)) {
    return new Map(
      value.keys.map((key, index) => [
        valueToJs(key),
        valueToJs(value.values[index]!),
      ]),
    );
  }
  return value;
}

function jsToValue(value: unknown): Value {
  if (value === undefined || value === null) return vNull();
  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  const ast = asAstNode(value);
  if (ast !== undefined) return vAst(ast);
  if (Array.isArray(value)) {
    return vList(value.map((item) => jsToValue(item)));
  }
  if (value instanceof Map) {
    return vMap(
      [...value.entries()].map(([key, entryValue]) => [
        jsToValue(key),
        jsToValue(entryValue),
      ]),
    );
  }
  if (isValueObject(value)) {
    return value;
  }
  if (isPlainObject(value)) {
    return vMap(
      Object.entries(value).map(([key, entryValue]) => [
        key,
        jsToValue(entryValue),
      ]),
    );
  }
  return vNull();
}

function normalizePipelineCodeSurface(code: string): string {
  return code
    .replace(/\bLTE\b/g, "<=")
    .replace(/\bLT\b/g, "<")
    .replace(/\bAND\b/g, "&&");
}

function resolveAstOpArg(arg: unknown, env: Env): unknown {
  if (typeof arg === "string") {
    if (arg === "__MODULE__") return moduleRefName(env.currentModule);
    if (arg === "__CALLER__") return callerRefName(env.caller);
    const bound = getValue(env, arg);
    if (bound !== undefined) return bound;
  }
  return arg;
}

function currentModuleFrame(env: Env): Env["frames"][number] | undefined {
  const currentModuleName = moduleRefName(env.currentModule);
  if (!currentModuleName) return undefined;
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.frameType !== "module" || frame.name === undefined) continue;
    const entry = frame.modules.get(frame.name);
    if (
      entry !== undefined &&
      "node" in entry &&
      entry.absoluteName === currentModuleName
    ) {
      return frame;
    }
  }
  return undefined;
}

function moduleReflectionDefinitionsValue(nodes: readonly QAst[]): Value {
  const byNamespace = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const node of nodes) {
    const name = node.attrs.get("name" as Symbol) as string | undefined;
    if (!name) continue;
    let namespace: string | undefined;
    if (isFunction(node)) namespace = "function";
    else if (isMacro(node)) namespace = "macro";
    else if (isScript(node)) namespace = "script";
    else if (isModule(node)) namespace = "module";
    if (!namespace) continue;
    const key = `${namespace}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const bucket = byNamespace.get(namespace) ?? [];
    bucket.push(name);
    byNamespace.set(namespace, bucket);
  }
  return vMap(
    [...byNamespace.entries()].map(([namespace, names]) => [
      namespace,
      vList(names.map((name) => vString(name))),
    ]),
  );
}

function buildModuleReflectionValue(
  env: Env,
  visibleDefinitionNodes: readonly QAst[],
): Value {
  const frame = currentModuleFrame(env);
  const attrs =
    frame === undefined
      ? vMap([])
      : vMap(
          [...frame.attrs.entries()].map(([name, value]) => [
            name,
            value ?? vNull(),
          ]),
        );
  return vMap([
    ["attrs", attrs],
    ["definitions", moduleReflectionDefinitionsValue(visibleDefinitionNodes)],
  ]);
}

function getModuleReflectionValue(env: Env): Value | undefined {
  return getValue(env, MODULE_REFLECTION_TEMP);
}

function mapValueGet(map: Value | undefined, key: string): Value | undefined {
  if (!isMapValue(map)) return undefined;
  for (let i = 0; i < map.keys.length; i++) {
    if (map.keys[i] === key) return map.values[i];
  }
  return undefined;
}

function moduleReflectionQuery(
  env: Env,
  query: string,
  args: readonly unknown[],
): unknown {
  const state = getModuleReflectionValue(env);
  if (!isMapValue(state)) return undefined;
  const attrsValue = mapValueGet(state, "attrs");
  const defsValue = mapValueGet(state, "definitions");
  const attrs = isMapValue(attrsValue) ? valueToJs(attrsValue) : new Map();
  const defs = isMapValue(defsValue)
    ? (valueToJs(defsValue) as Map<unknown, unknown>)
    : new Map();

  switch (query) {
    case "get_attr": {
      const name = typeof args[0] === "string" ? args[0] : undefined;
      return name === undefined
        ? undefined
        : (attrs as Map<unknown, unknown>).get(name);
    }
    case "has_attr": {
      const name = typeof args[0] === "string" ? args[0] : undefined;
      return name !== undefined && (attrs as Map<unknown, unknown>).has(name);
    }
    case "attrs":
      return Object.fromEntries((attrs as Map<unknown, unknown>).entries());
    case "has_definition": {
      const namespace = typeof args[0] === "string" ? args[0] : undefined;
      const name = typeof args[1] === "string" ? args[1] : undefined;
      if (namespace === undefined || name === undefined) return false;
      const names = defs.get(namespace);
      return Array.isArray(names) && names.includes(name);
    }
    case "definitions": {
      const entries = [...defs.entries()].map(([namespace, names]) => [
        String(namespace),
        Array.isArray(names) ? [...names] : [],
      ]);
      return Object.fromEntries(entries);
    }
    default:
      return undefined;
  }
}

function reflectionVisibleDefinitions(
  previousNodes: readonly QAst[],
  currentChild: QAst,
): readonly QAst[] {
  const currentIdentity = getDefinitionIdentity(currentChild);
  if (currentIdentity === undefined) return previousNodes;
  return Object.freeze([...previousNodes, currentChild]);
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
  if (isListValue(value)) {
    return Object.freeze(
      value.elements
        .map((item: Value) => asAstNode(item))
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
  if (Array.isArray(value)) {
    return _makeAttrs(
      value
        .filter(
          (entry): entry is [string, unknown] =>
            Array.isArray(entry) &&
            entry.length >= 2 &&
            typeof entry[0] === "string",
        )
        .map(([key, entryValue]) => [
          key as Symbol,
          attrValueFromJs(entryValue),
        ]),
    );
  }
  if (isPlainObject(value)) {
    return _makeAttrs(
      Object.entries(value).map(([key, entryValue]) => [
        key as Symbol,
        attrValueFromJs(entryValue),
      ]),
    );
  }
  return _makeAttrs([]);
}

function makeAstPrimitiveNode(
  kind: string,
  attrs: ReadonlyMap<Symbol, AttrValue>,
  children: readonly QAst[],
  sourceMeta?: {
    span: QAst["meta"]["span"];
    sourceFile?: string;
    callSite?: { line: number; col: number; offset: number };
  },
): QAst {
  const span = sourceMeta?.span ?? {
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
      sourceFile: sourceMeta?.sourceFile,
      origin: {
        _tag: "compiler" as const,
        reason: "ast_op",
        callSite: sourceMeta?.callSite,
      },
    }),
  }) as QAst;
}

/**
 * Derive a new QAst node from an existing one, preserving metadata.
 * Returns a frozen node with a new id and the specified overrides applied.
 */
function deriveAstNode(
  ast: QAst,
  overrides: {
    kind?: string;
    attrs?: ReadonlyMap<Symbol, AttrValue>;
    children?: readonly QAst[];
  },
): QAst {
  return Object.freeze({
    id: _nextExpId(),
    kind: (overrides.kind ?? ast.kind) as QAst["kind"],
    head: (overrides.kind ?? ast.head) as QAst["head"],
    attrs: overrides.attrs ?? ast.attrs,
    children: Object.freeze([...(overrides.children ?? ast.children)]),
    meta: ast.meta,
  }) as QAst;
}

/** Deep-clone a QAst node tree, assigning new ids to every node. */
function cloneAstDeep(ast: QAst): QAst {
  const clonedChildren = [...ast.children].map((c) => cloneAstDeep(c));
  return Object.freeze({
    id: _nextExpId(),
    kind: ast.kind,
    head: ast.head,
    attrs: cloneAttrMap(ast.attrs),
    children: Object.freeze(clonedChildren),
    meta: ast.meta,
  }) as QAst;
}

function macroCallSite(node: QAst): {
  line: number;
  col: number;
  offset: number;
} {
  return {
    line: node.meta.span.start.line,
    col: node.meta.span.start.col,
    offset: node.meta.span.offsets.start,
  };
}

function astOpSourceMeta(env: Env): {
  span: QAst["meta"]["span"];
  sourceFile?: string;
  callSite?: { line: number; col: number; offset: number };
} {
  const siteBinding =
    env.compileTemps.get("__CALLER_SITE__") ??
    env.compileTemps.get("__CALL_SITE__");
  const siteNode = asAstNode(siteBinding);
  if (siteNode !== undefined) {
    return {
      span: siteNode.meta.span,
      sourceFile: siteNode.meta.sourceFile,
      callSite: macroCallSite(siteNode),
    };
  }
  return {
    span: {
      start: { line: 0, col: 0 },
      end: { line: 0, col: 0 },
      offsets: { start: 0, end: 0 },
    },
  };
}

function tagMacroOrigin(
  node: QAst,
  macroName: string,
  callSite: { line: number; col: number; offset: number },
): QAst {
  return Object.freeze({
    ...node,
    children: Object.freeze(
      node.children.map((child) => tagMacroOrigin(child, macroName, callSite)),
    ),
    meta: Object.freeze({
      ...node.meta,
      origin: {
        _tag: "macro" as const,
        macroName,
        callSite,
      },
    }),
  }) as QAst;
}

async function invokeMacroBody(
  macroNode: QAst,
  macroName: string,
  callNode: QAst,
  macroCtx: EvalCtx,
  state: MacroExpansionState,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  if (state.remainingMacroSteps <= 0) {
    throw makeRunawayExpansionError(state);
  }
  state.remainingMacroSteps--;
  state.chain.push(macroExpansionFrame(macroName, callNode));

  try {
    const bodyChildren =
      macroNode.children.length > 0 &&
      macroNode.children[0]!.kind === QAST_KIND.COMPILE_BLOCK
        ? (macroNode.children[0] as QAst).children
        : macroNode.children;
    const callSite = macroCallSite(callNode);

    let currentCtx = macroCtx;
    const allNodes: QAst[] = [];
    let sawScalarOnlyResult = false;

    for (const child of bodyChildren) {
      const { value: childVal, ctx: childCtx } = await evaluate(
        child,
        currentCtx,
      );
      currentCtx = childCtx;
      const childAst = asAstNode(childVal);
      if (childAst !== undefined) {
        const astNodesToExpand =
          childAst.kind === QAST_KIND.GROUP ? childAst.children : [childAst];
        const { nodes: childNodes, ctx: childCtx2 } = await expandChildren(
          astNodesToExpand,
          childCtx,
          state,
        );
        allNodes.push(
          ...childNodes.map((expandedNode) =>
            tagMacroOrigin(expandedNode, macroName, callSite),
          ),
        );
        currentCtx = childCtx2;
        continue;
      }
      if (childVal !== null) {
        sawScalarOnlyResult = true;
      }
    }

    if (allNodes.length === 0 && sawScalarOnlyResult) {
      throw new Error(
        `Macro "${macroName}" produced values but no AST output. ` +
          `Wrap emitted structure in <quote> or return Ast values from <unquote code="..."/>.`,
      );
    }

    return { nodes: Object.freeze(allNodes), ctx: currentCtx };
  } catch (error) {
    throw wrapMacroExpansionError(error, state.chain);
  } finally {
    state.chain.pop();
  }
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
      const sourceMeta = astOpSourceMeta(env);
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
      return vAst(makeAstPrimitiveNode(kind, attrs, children, sourceMeta));
    }
    case "escape": {
      const sourceMeta = astOpSourceMeta(env);
      const escaped = escapeToAst(
        (resolvedArgs[0] as Value | undefined) ?? vNull(),
        {
          span: sourceMeta.span,
          sourceFile: sourceMeta.sourceFile,
        },
        _nextExpId(),
        sourceMeta.callSite,
      );
      return escaped.length > 0 ? vAst(escaped[0]!) : vNull();
    }
    case "has_attr": {
      const ast = asAstNode(resolvedArgs[0]);
      const attrName =
        typeof resolvedArgs[1] === "string" ? resolvedArgs[1] : undefined;
      if (!ast || attrName === undefined) return false;
      return ast.attrs.has(attrName as Symbol);
    }
    case "attrs": {
      const ast = asAstNode(resolvedArgs[0]);
      if (!ast) return vMap();
      const entries: [Value, Value][] = [];
      for (const [key, value] of ast.attrs) {
        entries.push([key, value as Value]);
      }
      return vMap(entries);
    }
    case "is_ast":
      return asAstNode(resolvedArgs[0]) !== undefined;
    case "clone": {
      const ast = asAstNode(resolvedArgs[0]);
      if (!ast) return vNull();
      return vAst(cloneAstDeep(ast));
    }
    case "replace_attr": {
      const ast = asAstNode(resolvedArgs[0]);
      const attrName =
        typeof resolvedArgs[1] === "string" ? resolvedArgs[1] : undefined;
      if (!ast || attrName === undefined) return vNull();
      const newAttrs = new Map(ast.attrs);
      newAttrs.set(attrName, attrValueFromJs(resolvedArgs[2]));
      return vAst(
        deriveAstNode(ast, {
          attrs: cloneAttrMap(
            newAttrs as ReadonlyMap<Symbol, AttrValue>,
          ) as ReadonlyMap<Symbol, AttrValue>,
        }),
      );
    }
    case "remove_attr": {
      const ast = asAstNode(resolvedArgs[0]);
      const attrName =
        typeof resolvedArgs[1] === "string" ? resolvedArgs[1] : undefined;
      if (!ast || attrName === undefined) return vNull();
      const newAttrs = new Map(ast.attrs);
      newAttrs.delete(attrName);
      return vAst(
        deriveAstNode(ast, {
          attrs: cloneAttrMap(
            newAttrs as ReadonlyMap<Symbol, AttrValue>,
          ) as ReadonlyMap<Symbol, AttrValue>,
        }),
      );
    }
    case "replace_children": {
      const ast = asAstNode(resolvedArgs[0]);
      if (!ast) return vNull();
      const newChildren = coerceAstChildren(resolvedArgs[1]);
      return vAst(deriveAstNode(ast, { children: newChildren }));
    }
    default:
      return vNull();
  }
}

function isSourceAuthoredNode(node: QAst): boolean {
  return node.meta.origin === undefined || node.meta.origin._tag === "source";
}

function warningDiagnosticForNode(
  node: QAst,
  message: string,
  diagnosticClass: Extract<
    PipelineDiagnosticClass,
    "lint_warning" | "style_hint"
  > = "lint_warning",
): PipelineDiagnostic {
  return {
    message,
    severity: "warning",
    diagnosticClass,
    line: node.meta.span.start.line,
    col: node.meta.span.start.col,
    offset: node.meta.span.offsets.start,
    sourceFile: node.meta.sourceFile,
  };
}

function collectCodeStyleLintDiagnostics(
  root: QAst,
): readonly PipelineDiagnostic[] {
  const diagnostics: PipelineDiagnostic[] = [];

  const visit = (node: QAst): void => {
    if (isSourceAuthoredNode(node)) {
      const surfaces: Array<{
        text: string;
        canonicalize: (text: string) => string;
        message: string;
      }> = [];
      switch (node.kind) {
        case QAST_KIND.CODE: {
          const text = node.attrs.get("text") as string | undefined;
          if (text !== undefined) {
            surfaces.push({
              text,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> text is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          const vars = node.attrs.get("vars") as string | undefined;
          if (vars !== undefined) {
            surfaces.push({
              text: vars,
              canonicalize: canonicalizeDeclaredNameList,
              message: `[lint] <${node.kind}> vars should use canonical explicit-name formatting (comma-separated names without extra spaces)`,
            });
          }
          const funcs = node.attrs.get("funcs") as string | undefined;
          if (funcs !== undefined) {
            surfaces.push({
              text: funcs,
              canonicalize: canonicalizeDeclaredNameList,
              message: `[lint] <${node.kind}> funcs should use canonical explicit-name formatting (comma-separated names without extra spaces)`,
            });
          }
          break;
        }
        case QAST_KIND.FUNCTION: {
          const body = node.children[0]?.attrs.get("text") as
            | string
            | undefined;
          if (body !== undefined) {
            surfaces.push({
              text: body,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> body is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
        case QAST_KIND.IF:
        case QAST_KIND.WHILE: {
          const when = node.attrs.get("when") as string | undefined;
          if (when !== undefined) {
            surfaces.push({
              text: when,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> when is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
        case QAST_KIND.FOR_EACH: {
          const from = node.attrs.get("from") as string | undefined;
          if (from !== undefined) {
            surfaces.push({
              text: from,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> from is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
        case QAST_KIND.RETURN: {
          const code = node.attrs.get("code") as string | undefined;
          if (code !== undefined) {
            surfaces.push({
              text: code,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> code is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
        case QAST_KIND.INPUT: {
          const transform = node.attrs.get("transform") as string | undefined;
          if (transform !== undefined) {
            surfaces.push({
              text: transform,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> transform is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
      }

      for (const surface of surfaces) {
        if (surface.canonicalize(surface.text) !== surface.text) {
          diagnostics.push(
            warningDiagnosticForNode(node, surface.message, "style_hint"),
          );
        }
      }
    }

    for (const child of node.children) {
      visit(child);
    }
  };

  visit(root);
  return Object.freeze(diagnostics);
}

function collectControlFlowLintDiagnostics(
  root: QAst,
): readonly PipelineDiagnostic[] {
  const diagnostics: PipelineDiagnostic[] = [];

  const visit = (
    node: QAst,
    currentModule: string | null,
    currentScript: string | null,
  ): void => {
    let nextModule = currentModule;
    let nextScript = currentScript;

    if (isModule(node)) {
      nextModule = (node.attrs.get("name") as string | undefined) ?? null;
      nextScript = null;
    } else if (isScript(node)) {
      nextScript = (node.attrs.get("name") as string | undefined) ?? null;
    }

    if (
      node.kind === QAST_KIND.GROUP &&
      isSourceAuthoredNode(node) &&
      node.children.length <= 1
    ) {
      diagnostics.push(
        warningDiagnosticForNode(
          node,
          `[lint] handwritten <group> with ${node.children.length === 0 ? "no children" : "a single child"} is usually redundant; inline the child sequence directly`,
        ),
      );
    }

    if (node.kind === QAST_KIND.GOTO && nextScript !== null) {
      const target = (node.attrs.get("script") as string | undefined) ?? "";
      const bareTarget = target.startsWith("@") ? target.slice(1) : target;
      const qualifiedCurrent =
        nextModule !== null ? `${nextModule}.${nextScript}` : nextScript;
      if (bareTarget === nextScript || bareTarget === qualifiedCurrent) {
        diagnostics.push(
          warningDiagnosticForNode(
            node,
            `[lint] suspicious <goto> target "${target}"; it jumps to the current script`,
          ),
        );
      }
    }

    const terminators = new Set<QAstKind>([
      QAST_KIND.GOTO,
      QAST_KIND.RETURN,
      QAST_KIND.END,
    ]);
    let terminator: QAst | null = null;
    node.children.forEach((child, index) => {
      if (child.kind === QAST_KIND.END && index < node.children.length - 1) {
        diagnostics.push(
          warningDiagnosticForNode(
            child,
            `[lint] suspicious <end> before the end of the enclosing sequence; later nodes are unreachable`,
          ),
        );
      }
      if (terminator !== null) {
        diagnostics.push(
          warningDiagnosticForNode(
            child,
            `[lint] unreachable <${child.kind}> after <${terminator.kind}> in the same sequence`,
          ),
        );
      } else if (terminators.has(child.kind)) {
        terminator = child;
      }
    });

    for (const child of node.children) {
      visit(child, nextModule, nextScript);
    }
  };

  visit(root, null, null);
  return Object.freeze(diagnostics);
}

function collectLintDiagnostics(
  expandedAst: QAst,
  normalizedAst: QAst,
): readonly PipelineDiagnostic[] {
  return Object.freeze([
    ...collectCodeStyleLintDiagnostics(expandedAst),
    ...collectControlFlowLintDiagnostics(normalizedAst),
  ]);
}

function makePipelineJsScope(env: Env) {
  const locals = new Map<string, unknown>();
  const astOp = (op: string, ...args: unknown[]) =>
    valueToJs(handlePipelineAstOp(op, args, env));
  const moduleReflect = (query: string, ...args: unknown[]) =>
    moduleReflectionQuery(env, query, args);
  const Ast = createAstApi(astOp);

  return new Proxy(Object.create(null) as Record<string, unknown>, {
    has(_target, prop) {
      if (typeof prop !== "string") return false;
      if (locals.has(prop)) return true;
      if (
        prop === "__ast_op__" ||
        prop === "__module_reflect__" ||
        prop === "Ast" ||
        prop === "undefined"
      ) {
        return true;
      }
      if (getValue(env, prop) !== undefined) return true;
      return prop in globalThis;
    },
    get(_target, prop) {
      if (prop === Symbol.unscopables) return undefined;
      if (typeof prop !== "string") return undefined;
      if (locals.has(prop)) return locals.get(prop);
      if (prop === "__ast_op__") return astOp;
      if (prop === "__module_reflect__") return moduleReflect;
      if (prop === "Ast") return Ast;
      if (prop === "undefined") return undefined;
      const bound = getValue(env, prop);
      if (bound !== undefined) return valueToJs(bound);
      const globalValue = (globalThis as Record<string, unknown>)[prop];
      return globalValue;
    },
    set(_target, prop, value) {
      if (typeof prop === "string") {
        locals.set(prop, value);
        return true;
      }
      return false;
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== "string") return undefined;
      return {
        configurable: true,
        enumerable: true,
        writable: true,
        value: locals.get(prop),
      };
    },
  });
}

const PIPELINE_JS_EVAL = new Function(
  "__scope",
  "__code",
  "const source = __code; with (__scope) { return eval(source); }",
) as (scope: object, code: string) => unknown;

function evalPipelineCode(code: string, env: Env): Value {
  const normalized = normalizePipelineCodeSurface(code).trim();
  if (normalized.length === 0) return vNull();
  const scope = makePipelineJsScope(env);
  const result = PIPELINE_JS_EVAL(scope, normalized);
  return jsToValue(result);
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
  const builtinModule = BUILTIN_MODULE_SOURCES.get(moduleName);
  if (
    builtinModule === undefined ||
    getModuleEntry(env, moduleName) !== undefined
  ) {
    return env;
  }
  const builtinCst = parseXml(builtinModule.source);
  const builtinQast = lowerFile(builtinCst, builtinModule.sourceFile);
  const builtinBaseEnv = setCallerContext(setModuleContext(env, null), null);
  const ctx = makePipelineCtx(builtinBaseEnv, "compile");
  const { ctx: finalCtx } = await evaluate(builtinQast, ctx);
  return {
    ...finalCtx.env,
    currentModule: env.currentModule,
    caller: env.caller,
  };
}

/**
 * Create the evaluation context used during the expand phase.
 * Uses compile capabilities (quote/unquote allowed) with the same JS-backed
 * evalCode handler used by compile evaluation, so macros can inspect and build
 * AST through ordinary evaluator primitives during expansion.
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
  state: MacroExpansionState,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  // ── quote: evaluate unquote expressions, splice results ────────────────────
  if (node.kind === QAST_KIND.QUOTE) {
    // lowerQuote returns the GROUP node containing the quoted+unquoted children.
    const expanded = await lowerQuote(node.children, ctx, node.meta);
    // Expand the quoted children (may contain more quotes/macros → fixpoint loop).
    return expandChildren(expanded.children, ctx, state);
  }

  // ── call: invoke macro if script is registered as a macro ─────────────────
  if (node.kind === QAST_KIND.CALL) {
    const scriptName = node.attrs.get("script") as string | undefined;
    const entry =
      scriptName !== undefined
        ? resolveCallableReference(
            ctx.env,
            scriptName,
            ctx._definingModuleRef?.absoluteName,
          )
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
      const definingModuleRef = getCallableDefiningModule(ctx.env, entry);
      macroCtx = {
        ...macroCtx,
        env: setCallerContext(macroCtx.env, ctx.env.currentModule),
        _definingModuleRef: definingModuleRef,
      };
      const macroName =
        (macroNode.attrs.get("name") as string | undefined) ??
        scriptName ??
        "<macro>";
      return invokeMacroBody(macroNode, macroName, node, macroCtx, state);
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
          state,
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
      await expandMacroChildren(node.children, ctx, state);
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
  // expansion. The pipeline now resolves imports through the same compile/macro
  // handlers used elsewhere, so imported functions become visible to later items.
  // Task 157: throw an error if the imported function does not exist.
  if (isImport(node)) {
    const fn = node.attrs.get("function") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (fn && from) {
      const { env: resolvedEnv, resolvedModuleName } =
        await resolveDirectiveModuleOrThrow(
          ctx,
          node,
          "import",
          from,
          `import function "${fn}"`,
        );
      const entry = getCallableInModule(resolvedEnv, resolvedModuleName, fn);
      if (
        entry?.variant === "function" ||
        entry?.variant === "imported_function"
      ) {
        const newEnv = registerImportedFunction(
          resolvedEnv,
          fn,
          fn,
          entry.node,
          resolvedModuleName,
        );
        return { nodes: [], ctx: { ...ctx, env: newEnv } };
      }
      throwDirectiveResolutionError(
        node,
        `[import] failed to resolve function "${fn}" from ` +
          `${formatResolvedModuleTarget(from, resolvedModuleName)}: function not found`,
      );
    }
    return { nodes: [], ctx };
  }

  // ── require: compile-time module requirement — mutate env, remove from output
  // Per goal.txt §20.7 and Task 110: require is a compile-env mutation during
  // expansion.  It registers the required module in the env and disappears.
  // Task 157: error if a builtin module cannot be loaded.
  if (isRequire(node)) {
    const moduleName = node.attrs.get("module") as string | undefined;
    if (moduleName) {
      const { env: resolvedEnv, resolvedModuleName } =
        await resolveDirectiveModuleOrThrow(
          ctx,
          node,
          "require",
          moduleName,
          `require module "${moduleName}"`,
        );
      const newEnv = requireModule(resolvedEnv, resolvedModuleName);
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
    const { env: resolvedEnv, resolvedModuleName } =
      await resolveDirectiveModuleOrThrow(
        ctx,
        node,
        "use",
        moduleName,
        `use module "${moduleName}"`,
      );
    const afterRequire = requireModule(resolvedEnv, resolvedModuleName);

    // Step 2: look up M.__using__ in the provider module's namespace.
    const macroEntry = getCallableInModule(
      afterRequire,
      resolvedModuleName,
      "__using__",
    );
    if (!macroEntry || macroEntry.variant !== "macro") {
      throwDirectiveResolutionError(
        node,
        `[use] failed to resolve __using__ macro in ` +
          `${formatResolvedModuleTarget(moduleName, resolvedModuleName)}: macro not found`,
      );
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
    const definingModuleRef = getCallableDefiningModule(
      afterRequire,
      macroEntry,
    );
    const { nodes: allNodes, ctx: currentCtx } = await invokeMacroBody(
      macroNode,
      `${moduleName}.__using__`,
      node,
      {
        ...macroCtx,
        _definingModuleRef: definingModuleRef,
      },
      state,
    );

    // Step 6: record the use and return the __using__ output at the use site.
    const newEnv = recordUse(currentCtx.env, resolvedModuleName);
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
    const name = (node.attrs.get("name") as string | undefined) ?? "";
    const parentModule = ctx.env.currentModule;
    const absoluteName =
      parentModule !== null ? `${moduleRefName(parentModule)}.${name}` : name;
    const moduleEntry = getModuleEntry(ctx.env, absoluteName);
    const moduleCtx =
      moduleEntry !== undefined && "node" in moduleEntry
        ? {
            ...ctx,
            env: setModuleContext(ctx.env, moduleEntry),
          }
        : ctx;

    // Collect local definition names BEFORE expanding USE injections.
    // Only names from the ORIGINAL source children count as "local".
    const preExpandedLocalDefinitionKeys = new Set<string>();
    for (const child of node.children) {
      const identity = getDefinitionIdentity(child);
      if (identity !== undefined) {
        preExpandedLocalDefinitionKeys.add(identity.key);
      }
    }

    const result: QAst[] = [];
    let currentCtx = moduleCtx;

    // Track all names injected by USE, keyed by name.
    // Each entry is a list of {module, span} for each USE node that injected it.
    const definitionToInjections = new Map<
      string,
      {
        name: string;
        moduleName: string;
        span: { line: number; col: number; offset: number };
      }[]
    >();

    for (const child of node.children) {
      const reflectionEnv = setTemp(
        currentCtx.env,
        MODULE_REFLECTION_TEMP,
        buildModuleReflectionValue(
          currentCtx.env,
          reflectionVisibleDefinitions(result, child),
        ),
      );
      const { nodes: expanded, ctx: childCtx } = await expandNode(
        child,
        {
          ...currentCtx,
          env: reflectionEnv,
        },
        state,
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
        const filtered = expanded.filter((n) => {
          const identity = getDefinitionIdentity(n);
          return (
            identity === undefined ||
            !preExpandedLocalDefinitionKeys.has(identity.key)
          );
        });

        for (const n of filtered) {
          const identity = getDefinitionIdentity(n);
          if (identity !== undefined) {
            const injections = definitionToInjections.get(identity.key) ?? [];
            if (injections.length > 0) {
              throw {
                message:
                  `conflicting injected definition \`${identity.name}\` from multiple \`use\` expansions; ` +
                  `injected by ${[...injections, { moduleName: useModuleName }].map((i) => `"${i.moduleName}"`).join(", ")} with no local override`,
                span: {
                  line: useSpan.line,
                  col: useSpan.col,
                  offset: useSpan.offset,
                },
              };
            }
            injections.push({
              name: identity.name,
              moduleName: useModuleName,
              span: useSpan,
            });
            definitionToInjections.set(identity.key, injections);
          }
        }

        // Per Task 124: local definitions take priority over use-injected definitions.
        // Filter out any injected definitions from USE that would shadow a local name.
        result.push(...filtered);
        currentCtx = await integrateExpandedModuleNodes(filtered, childCtx);
      } else {
        result.push(...expanded);
        currentCtx = childCtx;
      }
    }
    const newModule = Object.freeze({
      ...node,
      children: Object.freeze(result),
    }) as QAst;
    return {
      nodes: [newModule],
      ctx: {
        ...currentCtx,
        env: setModuleContext(currentCtx.env, parentModule),
      },
    };
  }

  // ── FILE: expand compile block child ─────────────────────────────────────
  if (node.kind === QAST_KIND.FILE) {
    const [cb] = node.children as readonly [QAst];
    const { nodes: expandedCbArr, ctx: cbCtx } = await expandNode(
      cb,
      ctx,
      state,
    );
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
      state,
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
    state,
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
  state: MacroExpansionState,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  const result: QAst[] = [];
  let currentCtx = ctx;
  for (const child of children) {
    const { nodes, ctx: childCtx } = await expandNode(child, currentCtx, state);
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
 * Other helper nodes in the macro body must remain untouched until invoke time
 * so macro-local compile helpers outside quote use the same evaluator model.
 */
async function expandMacroChildren(
  children: readonly QAst[],
  ctx: EvalCtx,
  state: MacroExpansionState,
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
    if (isAlias(child) || isImport(child) || isRequire(child) || isUse(child)) {
      const { nodes, ctx: childCtx } = await expandNode(
        child,
        currentCtx,
        state,
      );
      result.push(...nodes);
      currentCtx = childCtx;
      continue;
    }

    // Preserve all remaining macro body items for invoke-time evaluation.
    result.push(child);
  }
  return { nodes: Object.freeze(result), ctx: currentCtx };
}

/**
 * Return the definition name of a node if it is a function, macro, or script.
 * If the node is a GROUP (from quote evaluation), check its first child.
 * Used by the MODULE handler to detect conflicting injected definitions.
 */
function getDefinitionIdentity(n: QAst): DefinitionIdentity | undefined {
  const name = (n.attrs.get("name") as string | undefined) ?? undefined;
  if (name === undefined) {
    if (n.kind === QAST_KIND.GROUP && n.children.length > 0) {
      return getDefinitionIdentity(n.children[0]!);
    }
    return undefined;
  }
  if (isFunction(n) || isMacro(n)) {
    return {
      key: `callable:${name}`,
      name,
    };
  }
  if (isScript(n)) {
    return {
      key: `script:${name}`,
      name,
    };
  }
  // GROUP nodes wrap the output of quote evaluation — unwrap to check the content.
  if (n.kind === QAST_KIND.GROUP && n.children.length > 0) {
    return getDefinitionIdentity(n.children[0]!);
  }
  return undefined;
}

const MODULE_INTEGRATION_NODE_KINDS = new Set<string>([
  QAST_KIND.MODULE,
  QAST_KIND.ATTR,
  QAST_KIND.VAR,
  QAST_KIND.FUNCTION,
  QAST_KIND.MACRO,
  QAST_KIND.SCRIPT,
  QAST_KIND.COMPILE_BLOCK,
  QAST_KIND.TEMP,
  QAST_KIND.CODE,
  QAST_KIND.IF,
  QAST_KIND.WHILE,
  QAST_KIND.FOR_EACH,
  QAST_KIND.BREAK,
  QAST_KIND.CONTINUE,
  QAST_KIND.GROUP,
]);

async function integrateExpandedModuleNodes(
  nodes: readonly QAst[],
  ctx: EvalCtx,
): Promise<EvalCtx> {
  let currentCtx = ctx;
  for (const node of nodes) {
    if (!MODULE_INTEGRATION_NODE_KINDS.has(node.kind)) {
      continue;
    }
    const { value, ctx: nextCtx } = await evaluate(node, currentCtx);
    if (isSignal(value)) {
      throw new Error(
        `[expand] injected <${node.kind}> produced an unexpected control signal during module integration`,
      );
    }
    currentCtx = nextCtx;
  }
  return currentCtx;
}

function collectTemplateContractDiagnostics(
  root: QAst,
): readonly PipelineDiagnostic[] {
  const diagnostics: PipelineDiagnostic[] = [];

  const walkModules = (node: QAst): void => {
    if (isModule(node)) {
      diagnostics.push(...validateTemplateContractsInModule(node));
    }
    for (const child of node.children as QAst[]) {
      walkModules(child);
    }
  };

  walkModules(root);
  return Object.freeze(diagnostics);
}

function validateTemplateContractsInModule(
  moduleNode: QAst,
): readonly PipelineDiagnostic[] {
  const diagnostics: PipelineDiagnostic[] = [];
  const pending: TemplateContractRequirement[] = [];
  const moduleName =
    (moduleNode.attrs.get("name") as string | undefined) ?? "<anonymous>";

  const visit = (node: QAst): void => {
    const requirement = parseTemplateContractRequirement(node, moduleName);
    if (requirement !== undefined) {
      pending.push(requirement);
      return;
    }

    const definitionName =
      (node.attrs.get("name") as string | undefined) ?? undefined;
    if (definitionName !== undefined && (isFunction(node) || isScript(node))) {
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i]!.expectedName === definitionName) {
          pending.splice(i, 1);
        }
      }
      return;
    }

    if (
      node.kind === QAST_KIND.GROUP ||
      node.kind === QAST_KIND.COMPILE_BLOCK
    ) {
      for (const child of node.children as QAst[]) {
        visit(child);
      }
    }
  };

  for (const child of moduleNode.children as QAst[]) {
    if (isModule(child)) {
      continue;
    }
    visit(child);
  }

  for (const requirement of pending) {
    diagnostics.push({
      message:
        `template ${requirement.kind} contract \`${requirement.rawValue}\` ` +
        `in module "${requirement.moduleName}" requires a later local function or script named ` +
        `\`${requirement.expectedName}\``,
      severity: "error",
      diagnosticClass: "compile_error",
      line: requirement.line,
      col: requirement.col,
      offset: requirement.offset,
      sourceFile: moduleNode.meta.sourceFile,
    });
  }

  return Object.freeze(diagnostics);
}

function parseTemplateContractRequirement(
  node: QAst,
  moduleName: string,
): TemplateContractRequirement | undefined {
  if (!isAttr(node)) {
    return undefined;
  }

  const attrName = node.attrs.get("name") as string | undefined;
  const mode = (node.attrs.get("mode") as string | undefined) ?? "persist";
  const rawValue = node.attrs.get("value");
  if (
    mode !== "compile" ||
    (attrName !== "hook" && attrName !== "contract") ||
    typeof rawValue !== "string"
  ) {
    return undefined;
  }

  const expectedName =
    attrName === "hook"
      ? rawValue.trim()
      : (rawValue.split("/", 1)[0]!.split(".").filter(Boolean).at(-1) ?? "");

  if (expectedName.length === 0) {
    return undefined;
  }

  return {
    kind: attrName,
    expectedName,
    rawValue,
    moduleName,
    line: node.meta.span.start.line,
    col: node.meta.span.start.col,
    offset: node.meta.span.offsets.start,
  };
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

function collectModuleInspectionExports(
  moduleNode: QAst,
): readonly ModuleExportSymbol[] {
  const exported: ModuleExportSymbol[] = [];
  for (const child of moduleNode.children) {
    const name = child.attrs.get("name" as Symbol) as string | undefined;
    if (!name) continue;
    if (isFunction(child)) {
      exported.push(Object.freeze({ namespace: "function", name }));
      continue;
    }
    if (isMacro(child)) {
      exported.push(Object.freeze({ namespace: "macro", name }));
      continue;
    }
    if (isScript(child)) {
      exported.push(Object.freeze({ namespace: "script", name }));
      continue;
    }
    if (isModule(child)) {
      exported.push(Object.freeze({ namespace: "module", name }));
    }
  }
  return Object.freeze(exported);
}

function collectModuleInspections(
  node: QAst,
  metaByName: ReadonlyMap<string, readonly { name: string; value: unknown }[]>,
  out: ModuleInspection[],
): void {
  if (isModule(node)) {
    const moduleName =
      (node.attrs.get("name" as Symbol) as string | undefined) ?? "";
    out.push(
      Object.freeze({
        moduleName,
        metadata: Object.freeze([...(metaByName.get(moduleName) ?? [])]),
        exports: collectModuleInspectionExports(node),
      }),
    );
  }
  for (const child of node.children) {
    collectModuleInspections(child, metaByName, out);
  }
}

/**
 * Build read-only module inspection data for REPL and tooling surfaces.
 *
 * The result is derived solely from existing pipeline artifacts. It must not
 * trigger recompilation or runtime execution side effects.
 */
export function inspectModulesForRepl(
  artifacts: PipelineArtifacts,
): readonly ModuleInspection[] {
  const normalizedAst = artifacts.normalizedAst;
  if (!normalizedAst || typeof normalizedAst !== "object") {
    return Object.freeze([]);
  }
  const metaByName = new Map(
    artifacts.moduleMeta.map(
      (entry) => [entry.moduleName, entry.attrs] as const,
    ),
  );
  const result: ModuleInspection[] = [];
  collectModuleInspections(normalizedAst as QAst, metaByName, result);
  return Object.freeze(result);
}

/**
 * Execute a compiled script from pipeline artifacts without introducing a
 * second runtime entrypoint for REPL or tooling surfaces.
 */
export async function executeCompiledScript(
  artifacts: PipelineArtifacts,
  scriptName: string,
  handlers: EvalHandlers,
) {
  if (
    artifacts.compileEnv === null ||
    typeof artifacts.compileEnv !== "object"
  ) {
    throw new Error(
      `[pipeline] cannot execute script "${scriptName}"; compileEnv is unavailable`,
    );
  }
  return executeScript(artifacts.compileEnv as Env, scriptName, handlers);
}

/**
 * Resume a suspended runtime input through the shared evaluator/VM path.
 */
export async function resumeCompiledScriptInput(
  ctx: EvalCtx,
  hostText: string,
) {
  return resumeRuntimeInput(ctx, hostText);
}

function freezeDependency(
  dependency: ModuleGraphDependency,
): ModuleGraphDependency {
  return Object.freeze(dependency);
}

function collectModuleGraphDependencies(
  moduleNode: QAst,
  compileEnv: Env,
  moduleName: string,
): readonly ModuleGraphDependency[] {
  const entry = getModuleEntry(compileEnv, moduleName);
  const moduleEnv =
    entry && "node" in entry ? setModuleContext(compileEnv, entry) : compileEnv;
  const dependencies: ModuleGraphDependency[] = [];

  for (const child of moduleNode.children) {
    if (isAlias(child)) {
      const rawTarget = child.attrs.get("from") as string | undefined;
      const aliasName = child.attrs.get("as") as string | undefined;
      if (!rawTarget) continue;
      dependencies.push(
        freezeDependency({
          kind: "alias",
          rawTarget,
          resolvedTarget: resolveModule(moduleEnv, rawTarget) ?? rawTarget,
          aliasName,
        }),
      );
      continue;
    }
    if (isImport(child)) {
      const rawTarget = child.attrs.get("from") as string | undefined;
      const symbolName = child.attrs.get("function") as string | undefined;
      if (!rawTarget) continue;
      dependencies.push(
        freezeDependency({
          kind: "import",
          rawTarget,
          resolvedTarget: resolveModule(moduleEnv, rawTarget) ?? rawTarget,
          symbolName,
        }),
      );
      continue;
    }
    if (isRequire(child)) {
      const rawTarget = child.attrs.get("module") as string | undefined;
      if (!rawTarget) continue;
      dependencies.push(
        freezeDependency({
          kind: "require",
          rawTarget,
          resolvedTarget: resolveModule(moduleEnv, rawTarget) ?? rawTarget,
        }),
      );
      continue;
    }
    if (isUse(child)) {
      const rawTarget = child.attrs.get("module") as string | undefined;
      if (!rawTarget) continue;
      dependencies.push(
        freezeDependency({
          kind: "use",
          rawTarget,
          resolvedTarget: resolveModule(moduleEnv, rawTarget) ?? rawTarget,
        }),
      );
    }
  }

  return Object.freeze(dependencies);
}

function collectModuleNodesByAbsoluteName(
  node: QAst,
  parentAbsoluteName: string | null,
  out: Map<string, QAst>,
): void {
  if (isModule(node)) {
    const localName =
      (node.attrs.get("name" as Symbol) as string | undefined) ?? "";
    const moduleName =
      parentAbsoluteName !== null
        ? `${parentAbsoluteName}.${localName}`
        : localName;
    out.set(moduleName, node);
    for (const child of node.children) {
      collectModuleNodesByAbsoluteName(child, moduleName, out);
    }
    return;
  }
  for (const child of node.children) {
    collectModuleNodesByAbsoluteName(child, parentAbsoluteName, out);
  }
}

function collectModuleGraphNodes(
  parsedNode: QAst,
  expandedModules: ReadonlyMap<string, QAst>,
  compileEnv: Env,
  parentAbsoluteName: string | null,
  out: ModuleGraphNode[],
): void {
  let nextParent = parentAbsoluteName;
  if (isModule(parsedNode)) {
    const localName =
      (parsedNode.attrs.get("name" as Symbol) as string | undefined) ?? "";
    const moduleName =
      parentAbsoluteName !== null
        ? `${parentAbsoluteName}.${localName}`
        : localName;
    const expandedNode = expandedModules.get(moduleName) ?? parsedNode;
    out.push(
      Object.freeze({
        moduleName,
        sourceFile: expandedNode.meta.sourceFile,
        exports: collectModuleInspectionExports(expandedNode),
        dependencies: collectModuleGraphDependencies(
          parsedNode,
          compileEnv,
          moduleName,
        ),
      }),
    );
    nextParent = moduleName;
  }
  for (const child of parsedNode.children) {
    collectModuleGraphNodes(
      child,
      expandedModules,
      compileEnv,
      nextParent,
      out,
    );
  }
}

/**
 * Build a deterministic module graph from expanded module artifacts and the
 * compile-time environment, without requiring normalized IR/runtime emission.
 */
export function buildModuleGraphForValidation(
  parsedAst: QAst,
  expandedAst: QAst,
  compileEnv: Env,
): readonly ModuleGraphNode[] {
  const expandedModules = new Map<string, QAst>();
  collectModuleNodesByAbsoluteName(expandedAst, null, expandedModules);
  const result: ModuleGraphNode[] = [];
  collectModuleGraphNodes(parsedAst, expandedModules, compileEnv, null, result);
  return Object.freeze(result);
}

const SYNTHETIC_MULTI_FILE_SPAN = Object.freeze({
  offsets: Object.freeze({ start: 0, end: 0 }),
  start: Object.freeze({ line: 1, col: 0 }),
  end: Object.freeze({ line: 1, col: 0 }),
});

function cloneAstWithFreshIds(node: QAst, nextId: { value: number }): QAst {
  const clonedChildren = Object.freeze(
    node.children.map((child) => cloneAstWithFreshIds(child, nextId)),
  );
  return Object.freeze({
    ...node,
    id: nextId.value++,
    children: clonedChildren,
  }) as QAst;
}

function mergeParsedFiles(files: readonly QAst[]): QAst {
  const nextId = { value: 0 };
  const mergedChildren = Object.freeze(
    files.flatMap((file) =>
      ((file.children[0] as QAst | undefined)?.children ?? []).map((child) =>
        cloneAstWithFreshIds(child, nextId),
      ),
    ),
  );
  const emptyAttrs = Object.freeze(new Map<Symbol, AttrValue>());
  const compileBlock = Object.freeze({
    id: nextId.value++,
    kind: QAST_KIND.COMPILE_BLOCK,
    head: QAST_KIND.COMPILE_BLOCK,
    attrs: emptyAttrs,
    children: mergedChildren,
    meta: Object.freeze({
      span: SYNTHETIC_MULTI_FILE_SPAN,
    }),
  }) as QAst;
  return Object.freeze({
    id: nextId.value++,
    kind: QAST_KIND.FILE,
    head: QAST_KIND.FILE,
    attrs: emptyAttrs,
    children: Object.freeze([compileBlock]),
    meta: Object.freeze({
      span: SYNTHETIC_MULTI_FILE_SPAN,
    }),
  }) as QAst;
}

function sortSourceInputs(
  sources: readonly PipelineSourceInput[],
): readonly PipelineSourceInput[] {
  return Object.freeze(
    [...sources].sort((left, right) =>
      left.sourceFile.localeCompare(right.sourceFile),
    ),
  );
}

function attachSourceFile(
  diagnostic: PipelineDiagnostic,
  sourceFile?: string,
): PipelineDiagnostic {
  if (sourceFile === undefined || diagnostic.sourceFile !== undefined) {
    return diagnostic;
  }
  return {
    ...diagnostic,
    sourceFile,
  };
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
  let cst: ReturnType<typeof parseXml>;
  try {
    cst = parseXml(source);
  } catch (err) {
    diagnostics.push(
      attachSourceFile(diagFromError(err, "error", "syntax_error"), sourcePath),
    );
    return emptyArtifacts(diagnostics, sourcePath);
  }

  let parsedAst: QAst;
  try {
    parsedAst = lowerFile(cst, sourcePath);
  } catch (err) {
    diagnostics.push(
      attachSourceFile(
        diagFromError(err, "error", "compile_error"),
        sourcePath,
      ),
    );
    return emptyArtifacts(diagnostics, sourcePath);
  }

  return compileParsedAst(parsedAst, diagnostics, sourcePath);
}

/**
 * Compile multiple source files through one deterministic pipeline.
 *
 * Inputs are sorted by source file path so normal builds and REPL load-file
 * paths observe the same lexical ordering regardless of host file listing order.
 */
export async function compileSources(
  sources: readonly PipelineSourceInput[],
): Promise<PipelineArtifacts> {
  const diagnostics: PipelineDiagnostic[] = [];
  const loweredFiles: QAst[] = [];

  for (const input of sortSourceInputs(sources)) {
    let cst: ReturnType<typeof parseXml>;
    try {
      cst = parseXml(input.source);
    } catch (err) {
      diagnostics.push(
        attachSourceFile(
          diagFromError(err, "error", "syntax_error"),
          input.sourceFile,
        ),
      );
      continue;
    }

    try {
      loweredFiles.push(lowerFile(cst, input.sourceFile));
    } catch (err) {
      diagnostics.push(
        attachSourceFile(
          diagFromError(err, "error", "compile_error"),
          input.sourceFile,
        ),
      );
    }
  }

  if (diagnostics.some((diag) => diag.severity === "error")) {
    return emptyArtifacts(diagnostics);
  }

  const parsedAst = mergeParsedFiles(loweredFiles);
  return compileParsedAst(parsedAst, diagnostics);
}

/** Keep REPL load-file behavior on the exact same multi-file compile path. */
export async function compileSourcesForReplLoad(
  sources: readonly PipelineSourceInput[],
): Promise<PipelineArtifacts> {
  return compileSources(sources);
}

export function printPipelineArtifact(
  artifacts: Pick<PipelineArtifacts, PrintablePipelineArtifact>,
  artifact: PrintablePipelineArtifact,
): string {
  switch (artifact) {
    case "expandedAst":
      if (!artifacts.expandedAst) {
        throw new Error(
          "expandedAst artifact is unavailable because compilation did not reach expansion",
        );
      }
      return printSerializedQast(artifacts.expandedAst as QAst);
    case "normalizedAst":
      if (!artifacts.normalizedAst) {
        throw new Error(
          "normalizedAst artifact is unavailable because compilation did not reach normalization",
        );
      }
      return printSerializedQast(artifacts.normalizedAst as QAst);
    case "ir":
      return printSerializedIrProgram(artifacts.ir);
  }
}

export function diagnosticFromError(
  err: unknown,
  severity: "error" | "warning" | "info",
  diagnosticClass?: PipelineDiagnosticClass,
): PipelineDiagnostic {
  return diagFromError(err, severity, diagnosticClass);
}

async function compileParsedAst(
  parsedAst: QAst,
  diagnostics: PipelineDiagnostic[],
  sourcePath?: string,
): Promise<PipelineArtifacts> {
  // ── Stage 3: Validate QAST ──────────────────────────────────────────────
  const validationErrors = validateQast(parsedAst);
  for (const ve of validationErrors) {
    diagnostics.push({
      message: ve.message,
      severity: ve.severity ?? "error",
      diagnosticClass:
        (ve.severity ?? "error") === "warning"
          ? "lint_warning"
          : "compile_error",
      line: ve.span.line,
      col: ve.span.col,
      offset: ve.span.offset,
      sourceFile: sourcePath,
    });
  }
  if (validationErrors.some((ve) => (ve.severity ?? "error") === "error")) {
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst: null,
      compileEnv: null,
      normalizedAst: null,
      ir: [],
      moduleGraph: Object.freeze([]),
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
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
      moduleGraph: Object.freeze([]),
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
      moduleGraph: Object.freeze([]),
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  const moduleGraph = buildModuleGraphForValidation(
    parsedAst,
    expandedAst,
    compileEnv,
  );

  const expandedValidationErrors = validateQast(expandedAst);
  for (const ve of expandedValidationErrors) {
    diagnostics.push({
      message: ve.message,
      severity: ve.severity ?? "error",
      diagnosticClass:
        (ve.severity ?? "error") === "warning"
          ? "lint_warning"
          : "compile_error",
      line: ve.span.line,
      col: ve.span.col,
      offset: ve.span.offset,
      sourceFile: sourcePath,
    });
  }
  if (
    expandedValidationErrors.some((ve) => (ve.severity ?? "error") === "error")
  ) {
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleGraph,
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  const templateContractDiagnostics =
    collectTemplateContractDiagnostics(expandedAst);
  diagnostics.push(...templateContractDiagnostics);
  if (templateContractDiagnostics.some((diag) => diag.severity === "error")) {
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleGraph,
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  // ── Stage 6: Normalize AST ──────────────────────────────────────────────
  let normalizedAst: QAst;
  try {
    normalizedAst = normalizeQast(expandedAst, compileEnv);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleGraph,
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  diagnostics.push(...collectLintDiagnostics(expandedAst, normalizedAst));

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
      moduleGraph,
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
    moduleGraph,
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
    moduleGraph: Object.freeze([]),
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
  diagnosticClass?: PipelineDiagnosticClass,
): PipelineDiagnostic {
  const warningClass =
    severity === "warning"
      ? ("lint_warning" as const)
      : ("compile_error" as const);
  if (isMacroExpansionError(err)) {
    return {
      message: err.message,
      severity,
      diagnosticClass: diagnosticClass ?? warningClass,
      line: err.span.line,
      col: err.span.col,
      offset: err.span.offset,
      sourceFile: err.sourceFile,
      expansionChain: err.expansionChain,
    };
  }
  // Handle EvalCodeError with full script/span/callStack context (Task 104).
  if (err instanceof EvalCodeError) {
    const scriptStack =
      err.scriptStack.length > 0 ? err.scriptStack : undefined;
    return {
      message: err.message,
      severity,
      diagnosticClass:
        diagnosticClass ??
        (scriptStack !== undefined ? "runtime_error" : warningClass),
      line: err.span.line,
      col: err.span.col,
      offset: err.span.offset,
      sourceFile: err.sourceFile,
      scriptId: err.scriptId,
      pc: scriptStack?.at(-1)?.pc,
      callStack: err.callStack,
      scriptStack,
    };
  }
  if (isXmlSyntaxError(err)) {
    return {
      message: err.message,
      severity,
      diagnosticClass: diagnosticClass ?? "compile_error",
      line: err.span.line,
      col: err.span.col,
      offset: err.span.offset,
    };
  }
  // Handle CompileError plain objects (thrown by lower.ts)
  if (err !== null && typeof err === "object" && "span" in err) {
    const span = err.span as { line?: number; col?: number; offset?: number };
    const msg = "message" in err ? String(err.message) : "unknown error";
    const sourceFile =
      "sourceFile" in err && typeof err.sourceFile === "string"
        ? err.sourceFile
        : undefined;
    return {
      message: msg,
      severity,
      diagnosticClass: diagnosticClass ?? warningClass,
      line: span?.line ?? 1,
      col: span?.col ?? 1,
      offset: span?.offset ?? 0,
      sourceFile,
    };
  }
  // Handle standard Error objects
  if (err instanceof Error) {
    return {
      message: err.message,
      severity,
      diagnosticClass: diagnosticClass ?? warningClass,
      line: 1,
      col: 1,
      offset: 0,
    };
  }
  // Fallback: stringify the unknown
  return {
    message: String(err),
    severity,
    diagnosticClass: diagnosticClass ?? warningClass,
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
