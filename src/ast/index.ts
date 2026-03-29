/**
 * Stable public AST helper API for macro authors.
 *
 * This module provides named JavaScript functions that wrap the underlying
 * `__ast_op__` primitive, giving macro authors a discoverable, type-safe-ish
 * authoring interface instead of raw stringly-typed `__ast_op__("op", ...)` calls.
 *
 * Per goal.txt §5.1 (AST primitive layering), this is the **middle stable AST API**
 * — the recommended surface for ordinary macro authors.  The `__ast_op__` primitive
 * remains available as the lowest-level escape hatch.
 *
 * All functions delegate to `this.__ast_op__(...)` — the `__ast_op__` function
 * is injected into this module's `__ast_op__` property by the pipeline's JS scope
 * (see `makePipelineJsScope` in `src/pipeline/index.ts`) BEFORE each macro body
 * evaluation.  Because `Ast` is returned as a plain object from the scope proxy,
 * the property is accessible via `this` when any exported function is called.
 *
 * Example usage in a macro body:
 * ```
 * <macro name="my_macro">
 *   <quote>
 *     <unquote code='(() => {
 *       const node = __arg_0__;
 *       const k = Ast.kind(node);
 *       const kids = Ast.children(node);
 *       return Ast.construct("group", {}, kids);
 *     })()'/>
 *   </quote>
 * </macro>
 * ```
 */

// ─────────────────────────────────────────────────────────────────────────────
// __ast_op__ injection
//
// The pipeline's makePipelineJsScope assigns the actual astOp function to
// Ast.__ast_op__ on the module object before macro evaluation begins.
// Functions below use `this.__ast_op__` to reach it.
// ─────────────────────────────────────────────────────────────────────────────

/** Type for the __ast_op__ function injected by the pipeline's JS scope. */
type AstOpFn = (op: string, ...args: unknown[]) => unknown;

// We cast `this` to `{ __ast_op__?: AstOpFn }` inside each function so that
// TypeScript knows about the injected property.  At runtime, the pipeline
// assigns `Ast.__ast_op__ = astOp` on the module object before evaluation.

// ─────────────────────────────────────────────────────────────────────────────
// Reading
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the `kind` (head symbol) of an AST node as a string.
 *
 * Equivalent to `__ast_op__("kind", node)`.
 *
 * @param node  Any AST node value.
 * @returns The node kind string (e.g. "text", "call", "if", "group").
 */
export function kind(this: { __ast_op__?: AstOpFn }, node: unknown): string {
  return this.__ast_op__!("kind", node) as string;
}

/**
 * Returns the direct children of an AST node as a list of AST nodes.
 *
 * Equivalent to `__ast_op__("children", node)`.
 *
 * @param node  Any AST node value.
 * @returns A list of child AST nodes (may be empty).
 */
export function children(
  this: { __ast_op__?: AstOpFn },
  node: unknown,
): unknown[] {
  return this.__ast_op__!("children", node) as unknown[];
}

/**
 * Reads a named attribute from an AST node.
 *
 * Equivalent to `__ast_op__("attr", node, name)`.
 *
 * @param node  Any AST node value.
 * @param name  The attribute key to read.
 * @returns The attribute value, or null if absent.
 */
export function attr(
  this: { __ast_op__?: AstOpFn },
  node: unknown,
  name: string,
): unknown {
  return this.__ast_op__!("attr", node, name);
}

// ─────────────────────────────────────────────────────────────────────────────
// Construction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Constructs a new AST node with the given kind, optional attrs, and optional
 * children.
 *
 * Equivalent to `__ast_op__("construct", kind, attrs, children)`.
 *
 * @param kind     The node kind string (e.g. "text", "group", "if").
 * @param attrs    Optional plain object of attribute key-value pairs.
 * @param children Optional list of child AST nodes (or a single AST node).
 * @returns A new AST node.
 */
export function construct(
  this: { __ast_op__?: AstOpFn },
  kind: string,
  attrs?: Record<string, unknown>,
  children?: unknown,
): unknown {
  return this.__ast_op__!("construct", kind, attrs ?? {}, children ?? []);
}

/**
 * Escapes a Value (function ref, script ref, or other first-class Value) into
 * its corresponding AST node form (QCODE, QFRef, or QScriptRef).
 *
 * This is how macro authors insert resolved function/script references into
 * emitted AST — the escape step converts the runtime Value into an inert
 * AST node that the compiler can validate and normalize.
 *
 * Equivalent to `__ast_op__("escape", value)`.
 *
 * @param value  Any Value (typically a function ref or script ref).
 * @returns The escaped AST node, or null if the value cannot be escaped.
 */
export function escape(
  this: { __ast_op__?: AstOpFn },
  value: unknown,
): unknown {
  return this.__ast_op__!("escape", value);
}

// ─────────────────────────────────────────────────────────────────────────────
// Type guards
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true when the given value is an AST node.
 *
 * Equivalent to `__ast_op__("is_ast", value)`.
 *
 * @param value  Any value.
 * @returns True if the value is an AST node.
 */
export function isAst(this: { __ast_op__?: AstOpFn }, value: unknown): boolean {
  return this.__ast_op__!("is_ast", value) as boolean;
}
