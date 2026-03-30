import {
  type AttrValue,
  type QAst,
  type Symbol,
  isFunction,
  isMacro,
  isModule,
  isScript,
} from "../qast/types.js";
import {
  callerRefName,
  getCallable,
  getCallableInModule,
  getModuleEntry,
  getValue,
  moduleRefName,
  resolveModule,
  type Env,
} from "../env/index.js";
import { escapeToAst } from "../eval/index.js";
import type { Value } from "../value/types.js";
import { vAst, vList, vMap, vNull, vString } from "../value/types.js";

export const MODULE_REFLECTION_TEMP = "__MODULE_REFLECTION__";

let _expNextId = 100000; // IDs for synthesized nodes in the expand phase

/** Generate a unique ID for a synthesized QAST node in the expand phase. */
function _nextExpId(): number {
  return _expNextId++;
}

/**
 * Create a frozen ReadonlyMap for QAST node attrs with correct Symbol/AttrValue types.
 */
export function _makeAttrs(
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

export function cloneAttrMap(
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
export function astEqual(a: QAst, b: QAst): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.children.length !== b.children.length) return false;
  if (a.attrs.size !== b.attrs.size) return false;
  for (const [k, av] of a.attrs) {
    if (b.attrs.get(k) !== av) return false;
  }
  if (a.meta.span !== b.meta.span) return false;
  for (let i = 0; i < a.children.length; i++) {
    if (!astEqual(a.children[i]!, b.children[i]!)) return false;
  }
  return true;
}

/**
 * Propagate outer __arg_N__ bindings from one context to another.
 *
 * IMPORTANT: outer bindings are written to compileTempsStack (NOT compileTemps).
 */
export function propagateOuterArgs<T extends { env: Env }>(
  fromCtx: { env: Env },
  toCtx: T,
): T {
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

export function resolveModuleName(env: Env, name: string): string | undefined {
  return (
    resolveModule(env, name) ?? (getModuleEntry(env, name) ? name : undefined)
  );
}

export function resolveCallableReference(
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

export function valueToJs(value: Value): unknown {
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

export function jsToValue(value: unknown): Value {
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

export function normalizePipelineCodeSurface(code: string): string {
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

export function buildModuleReflectionValue(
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

export function moduleReflectionQuery(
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

export function asAstNode(value: unknown): QAst | undefined {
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

export function cloneAstDeep(ast: QAst): QAst {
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

export function macroCallSite(node: QAst): {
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

export function tagMacroOrigin(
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

export function handlePipelineAstOp(
  op: string,
  args: unknown[],
  env: Env,
): Value {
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
