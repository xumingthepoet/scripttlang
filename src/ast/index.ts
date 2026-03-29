/**
 * Stable public AST helper API for macro authors.
 *
 * This module exposes a small, stable JavaScript-facing API that wraps the
 * underlying `__ast_op__` primitive. Macro authors should prefer this surface
 * over raw stringly-typed `__ast_op__("op", ...)` calls.
 *
 * The public entrypoint is a bound `Ast` object created by `createAstApi()`.
 * Each helper closes over the injected `astOp` function, so the API remains
 * stable under ordinary JavaScript usage:
 *
 *   - `Ast.kind(node)` works
 *   - `const { kind } = Ast; kind(node)` also works
 *
 * That keeps the authoring surface stable even when macro code destructures
 * helpers or passes them around as first-class functions.
 */

/** Type for the `__ast_op__` function injected by the pipeline's JS scope. */
export type AstOpFn = (op: string, ...args: unknown[]) => unknown;

/** Public helper surface exposed to embedded JavaScript macro bodies. */
export interface AstApi {
  readonly kind: (node: unknown) => string;
  readonly children: (node: unknown) => readonly unknown[];
  readonly attr: (node: unknown, name: string) => unknown;
  readonly attrs: (node: unknown) => Readonly<Record<string, unknown>>;
  readonly hasAttr: (node: unknown, name: string) => boolean;
  readonly construct: (
    kind: string,
    attrs?: Record<string, unknown>,
    children?: unknown,
  ) => unknown;
  readonly escape: (value: unknown) => unknown;
  readonly isAst: (value: unknown) => boolean;
}

function kindWith(astOp: AstOpFn, node: unknown): string {
  return astOp("kind", node) as string;
}

function isAstNode(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    "kind" in value
  );
}

function freezeSnapshot(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (isAstNode(value)) return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => freezeSnapshot(item)));
  }
  if (value instanceof Map) {
    const snapshot: Record<string, unknown> = {};
    for (const [key, entryValue] of value.entries()) {
      snapshot[String(key)] = freezeSnapshot(entryValue);
    }
    return Object.freeze(snapshot);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const snapshot: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(
      value as Record<string, unknown>,
    )) {
      snapshot[key] = freezeSnapshot(entryValue);
    }
    return Object.freeze(snapshot);
  }
  return Object.freeze(value);
}

function childrenWith(astOp: AstOpFn, node: unknown): readonly unknown[] {
  return freezeSnapshot(astOp("children", node)) as readonly unknown[];
}

function attrWith(astOp: AstOpFn, node: unknown, name: string): unknown {
  return freezeSnapshot(astOp("attr", node, name));
}

function constructWith(
  astOp: AstOpFn,
  kind: string,
  attrs?: Record<string, unknown>,
  children?: unknown,
): unknown {
  return astOp("construct", kind, attrs ?? {}, children ?? []);
}

function escapeWith(astOp: AstOpFn, value: unknown): unknown {
  return astOp("escape", value);
}

function isAstWith(astOp: AstOpFn, value: unknown): boolean {
  return astOp("is_ast", value) as boolean;
}

function hasAttrWith(astOp: AstOpFn, node: unknown, name: string): boolean {
  return astOp("has_attr", node, name) as boolean;
}

function attrsWith(
  astOp: AstOpFn,
  node: unknown,
): Readonly<Record<string, unknown>> {
  const raw = astOp("attrs", node);
  if (!(raw instanceof Map)) {
    return Object.freeze({});
  }
  return freezeSnapshot(raw) as Readonly<Record<string, unknown>>;
}

/**
 * Create a stable public `Ast` helper object bound to a concrete `astOp`.
 *
 * The returned object is frozen and safe to hand to embedded JavaScript macro
 * code. Each function is already bound, so destructuring does not lose access
 * to the underlying primitive.
 */
export function createAstApi(astOp: AstOpFn): AstApi {
  return Object.freeze({
    kind: (node: unknown) => kindWith(astOp, node),
    children: (node: unknown) => childrenWith(astOp, node),
    attr: (node: unknown, name: string) => attrWith(astOp, node, name),
    attrs: (node: unknown) => attrsWith(astOp, node),
    hasAttr: (node: unknown, name: string) => hasAttrWith(astOp, node, name),
    construct: (
      kind: string,
      attrs?: Record<string, unknown>,
      children?: unknown,
    ) => constructWith(astOp, kind, attrs, children),
    escape: (value: unknown) => escapeWith(astOp, value),
    isAst: (value: unknown) => isAstWith(astOp, value),
  });
}
