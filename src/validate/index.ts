/**
 * QAST structural validation — per-goal §9 allowed node sets.
 *
 * This pass walks the QAST tree and verifies that each container node
 * (compile block, script, module, function, macro) contains only the node
 * kinds permitted in that position per goal.txt §9.
 *
 * Validation runs BEFORE evaluation begins so that structural errors are
 * caught at compile time rather than propagating silently into evaluation.
 *
 * Allowed node sets (goal.txt §9):
 *
 *   §9.3 compile block nodes:
 *     temp | code | if | while | for_each | break | continue | group
 *
 *   §9.4 script nodes:
 *     temp | text | code | if | while | for_each | break | continue
 *     | input | call | goto | return | end | group
 *
 *   §9.2 module children:
 *     module | alias | import | require | use | attr | var
 *     | function | macro | script | compile_block
 *
 *   function body:
 *     at most one direct code child
 *
 *   macro body:
 *     compile block items (same as §9.3)
 */

import { QAST_KIND, type QAst } from "../qast/types.js";
import type { ValidationError } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Allowed sets
// ─────────────────────────────────────────────────────────────────────────────

/** Node kinds allowed inside a compile block (goal.txt §9.3).
 *
 * Per goal.txt §7.3 and §10.1, the file top level IS a compile block.
 * Since file-top attrs are valid (§7.4), and the file's implicit compile block
 * wraps file-top items, attr is also permitted in user-written <compile_block>
 * elements (which are also compile blocks). */
const COMPILE_BLOCK_ITEMS = new Set<string>([
  QAST_KIND.TEMP,
  QAST_KIND.CODE,
  QAST_KIND.IF,
  QAST_KIND.WHILE,
  QAST_KIND.FOR_EACH,
  QAST_KIND.BREAK,
  QAST_KIND.CONTINUE,
  QAST_KIND.GROUP,
  QAST_KIND.COMPILE_BLOCK, // explicit <compile_block> inside module bodies (§9.2)
  QAST_KIND.MODULE, // nested module inside a compile_block (e.g. module inside module)
  QAST_KIND.ATTR, // file-top attr is valid (§7.4); file top is a compile block (§7.3)
  QAST_KIND.QUOTE, // quote is a macro-level construct in compile block scope
]);

/** Node kinds allowed inside a script body (goal.txt §9.4). */
const SCRIPT_ITEMS = new Set<string>([
  QAST_KIND.TEMP,
  QAST_KIND.TEXT,
  QAST_KIND.CODE,
  QAST_KIND.IF,
  QAST_KIND.WHILE,
  QAST_KIND.FOR_EACH,
  QAST_KIND.BREAK,
  QAST_KIND.CONTINUE,
  QAST_KIND.INPUT,
  QAST_KIND.CALL,
  QAST_KIND.GOTO,
  QAST_KIND.RETURN,
  QAST_KIND.END,
  QAST_KIND.GROUP,
  // Task 127: choice/option/options are high-level narrative constructs
  // that expand to core script nodes.  They are permitted in script bodies.
  QAST_KIND.CHOICE,
  QAST_KIND.OPTION,
  QAST_KIND.OPTIONS,
  // Task 154: FREF and SCRIPT_REF may appear in script bodies after macro
  // expansion (produced by __ast_op__("escape", vFunctionRef/vScriptRef)).
  // The normalize pass strips them and promotes their targets to call/goto attrs.
  QAST_KIND.FREF,
  QAST_KIND.SCRIPT_REF,
]);

/** Node kinds allowed as direct children of a module (goal.txt §9.2).
 *
 * Per goal.txt §9.2, module children include "compile-block nodes" — meaning the
 * individual compile-block items (temp, code, if, while, for_each, break, continue,
 * group) as well as the compile_block wrapper itself.  This allows authors to write
 * compile-block items directly inside a <module> body without wrapping them in an
 * explicit <compile_block> element. */
const MODULE_CHILDREN = new Set<string>([
  QAST_KIND.MODULE,
  QAST_KIND.ALIAS,
  QAST_KIND.IMPORT,
  QAST_KIND.REQUIRE,
  QAST_KIND.USE,
  QAST_KIND.ATTR,
  QAST_KIND.VAR,
  QAST_KIND.FUNCTION,
  QAST_KIND.MACRO,
  QAST_KIND.SCRIPT,
  QAST_KIND.COMPILE_BLOCK,
  // compile-block items are valid directly inside module bodies (goal.txt §9.2)
  QAST_KIND.TEMP,
  QAST_KIND.CODE,
  QAST_KIND.IF,
  QAST_KIND.WHILE,
  QAST_KIND.FOR_EACH,
  QAST_KIND.BREAK,
  QAST_KIND.CONTINUE,
  QAST_KIND.GROUP,
  QAST_KIND.QUOTE,
]);

/** Node kinds allowed at file top level (union of §9.1 + §9.2).
 *  The file-level compile block produced by lowerFile wraps all file-top items,
 *  which include both module-level declarations (§9.2) and compile block items
 *  (§9.3). */
const FILE_TOP_ITEMS = new Set<string>([
  ...MODULE_CHILDREN,
  QAST_KIND.TEMP,
  QAST_KIND.CODE,
  QAST_KIND.IF,
  QAST_KIND.WHILE,
  QAST_KIND.FOR_EACH,
  QAST_KIND.BREAK,
  QAST_KIND.CONTINUE,
  QAST_KIND.GROUP,
]);

// ─────────────────────────────────────────────────────────────────────────────
// Allowed attribute sets per node kind
// ─────────────────────────────────────────────────────────────────────────────

/** Attribute names that are valid for each QAST node kind.
 *
 * Any attribute name not listed here is considered unexpected/illegal for that node.
 * Unknown attributes produce a deterministic diagnostic naming the node kind,
 * the offending attribute, and its source location.
 *
 * Attribute source location: since attrs is a Map stored on the node (not a
 * separate list), we use the node's own span for the error location.  A more
 * precise implementation could store per-attr spans in the Map, but the node
 * span is sufficient to point the author to the correct element. */
const ALLOWED_ATTRS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // Declarative containers: name only
  [QAST_KIND.MODULE, new Set(["name"])],
  [QAST_KIND.SCRIPT, new Set(["name"])],
  [QAST_KIND.FUNCTION, new Set(["name"])],
  [QAST_KIND.MACRO, new Set(["name"])],
  // Module-level declarations
  [QAST_KIND.ATTR, new Set(["name", "mode", "value"])],
  [QAST_KIND.VAR, new Set(["name"])],
  [QAST_KIND.TEMP, new Set(["name"])],
  // Control flow with condition
  [QAST_KIND.IF, new Set(["when"])],
  [QAST_KIND.WHILE, new Set(["when"])],
  // Iteration
  [QAST_KIND.FOR_EACH, new Set(["as", "from"])],
  // Leaf control flow: no attrs
  [QAST_KIND.BREAK, new Set()],
  [QAST_KIND.CONTINUE, new Set()],
  [QAST_KIND.END, new Set()],
  // Container with no attrs
  [QAST_KIND.GROUP, new Set()],
  [QAST_KIND.COMPILE_BLOCK, new Set()],
  // Runtime output / interaction
  [QAST_KIND.TEXT, new Set(["text", "tag"])],
  [QAST_KIND.INPUT, new Set(["bind", "prompt", "transform"])],
  [QAST_KIND.CALL, new Set(["script"])],
  [QAST_KIND.GOTO, new Set(["script"])],
  [QAST_KIND.RETURN, new Set(["code"])],
  // Module directives
  [QAST_KIND.ALIAS, new Set(["as", "from"])],
  [QAST_KIND.IMPORT, new Set(["function", "from"])],
  [QAST_KIND.REQUIRE, new Set(["module"])],
  [QAST_KIND.USE, new Set(["module", "opts"])],
  // Code block
  [QAST_KIND.CODE, new Set(["text", "vars", "funcs"])],
  // Quote / unquote
  [QAST_KIND.QUOTE, new Set()],
  [QAST_KIND.UNQUOTE, new Set(["code"])],
  // Reference nodes
  [QAST_KIND.FREF, new Set(["name"])],
  [QAST_KIND.SCRIPT_REF, new Set(["name"])],
  // File
  [QAST_KIND.FILE, new Set()],
]);

/** Required attribute names per node kind.
 *
 * These are semantic requirements checked by validation even when the parser
 * accepted the XML shape. Missing required attrs should be reported before the
 * evaluator or expander tries to interpret the node. */
const REQUIRED_ATTRS: ReadonlyMap<string, readonly string[]> = new Map([
  [QAST_KIND.MODULE, ["name"]],
  [QAST_KIND.SCRIPT, ["name"]],
  [QAST_KIND.FUNCTION, ["name"]],
  [QAST_KIND.MACRO, ["name"]],
  [QAST_KIND.ATTR, ["name"]],
  [QAST_KIND.VAR, ["name"]],
  [QAST_KIND.TEMP, ["name"]],
  [QAST_KIND.IF, ["when"]],
  [QAST_KIND.WHILE, ["when"]],
  [QAST_KIND.FOR_EACH, ["as", "from"]],
  [QAST_KIND.INPUT, ["bind", "prompt"]],
  [QAST_KIND.CALL, ["script"]],
  [QAST_KIND.GOTO, ["script"]],
  [QAST_KIND.ALIAS, ["as", "from"]],
  [QAST_KIND.IMPORT, ["function", "from"]],
  [QAST_KIND.REQUIRE, ["module"]],
  [QAST_KIND.USE, ["module"]],
  [QAST_KIND.UNQUOTE, ["code"]],
]);

// ─────────────────────────────────────────────────────────────────────────────
// Error helpers
// ─────────────────────────────────────────────────────────────────────────────

function locOf(node: QAst) {
  const start = node.meta.span.start;
  const line = start.line;
  const col = start.col;
  const offset =
    "offsets" in node.meta.span && node.meta.span.offsets
      ? node.meta.span.offsets.start
      : 0;
  return { line, col, offset };
}

function disallowedChild(child: QAst, containerKind: string): ValidationError {
  return {
    message: placementMessage(child.kind, containerKind),
    nodeId: child.id,
    kind: child.kind,
    span: locOf(child),
  };
}

function disallowedChildInList(
  child: QAst,
  containerKind: string,
): ValidationError {
  return disallowedChild(child, containerKind);
}

function unquoteOutsideQuote(node: QAst): ValidationError {
  return {
    message:
      "<unquote> is only allowed inside <quote>; wrap it in <quote>...</quote>.",
    nodeId: node.id,
    kind: node.kind,
    span: locOf(node),
  };
}

function placementMessage(childKind: string, containerKind: string): string {
  switch (containerKind) {
    case QAST_KIND.FILE:
      return `<${childKind}> is not allowed at file top level; move it into <script> if it runs at runtime.`;
    case QAST_KIND.MODULE:
      return `<${childKind}> is not allowed directly inside <module>; move it into <script> if it runs at runtime.`;
    case QAST_KIND.SCRIPT:
      return `<${childKind}> is not allowed inside <script>; move it to file or <module> compile-time scope.`;
    case QAST_KIND.FUNCTION:
      return `<${childKind}> is not allowed inside <function>; keep only one inline code chunk.`;
    case QAST_KIND.QUOTE:
      return `<${childKind}> is not allowed inside <quote>; keep quoted children as plain AST nodes and use <unquote> only for computed inserts.`;
    default:
      return `<${childKind}> is not allowed in compile-time scope; move it into <script> if it runs at runtime.`;
  }
}

function unexpectedAttr(node: QAst, attrName: string): ValidationError {
  const loc = locOf(node);
  return {
    message: `unexpected attribute "${attrName}" on <${node.kind}>; allowed: ${
      ALLOWED_ATTRS.get(node.kind)?.size
        ? [...ALLOWED_ATTRS.get(node.kind)!].join(", ")
        : "(none)"
    }`,
    nodeId: node.id,
    kind: node.kind,
    span: loc,
  };
}

function missingRequiredAttr(node: QAst, attrName: string): ValidationError {
  return {
    message: `missing required attribute "${attrName}" on <${node.kind}>`,
    nodeId: node.id,
    kind: node.kind,
    span: locOf(node),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Attribute validation
// ─────────────────────────────────────────────────────────────────────────────

/** Validate that all attributes on a node are permitted for its kind.
 *
 *  Produces one ValidationError per unexpected attribute, naming the node kind,
 *  the offending attribute name, and the node's source location.
 *
 *  @param node   The QAST node whose attributes to validate.
 *  @param errors Accumulator to push validation errors into. */
function validateAttrs(node: QAst, errors: ValidationError[]): void {
  const allowed = ALLOWED_ATTRS.get(node.kind);
  const required = REQUIRED_ATTRS.get(node.kind) ?? [];
  // If we don't have a defined allowed set for this kind, skip validation.
  // This guards against future node kinds that haven't been catalogued yet.
  if (!allowed) return;

  for (const attrName of required) {
    if (!node.attrs.has(attrName)) {
      errors.push(missingRequiredAttr(node, attrName));
    }
  }

  for (const attrName of node.attrs.keys()) {
    if (!allowed.has(attrName)) {
      errors.push(unexpectedAttr(node, attrName));
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Recursive walk
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validate a QAST tree: check that every container holds only its
 * permitted node kinds per goal.txt §9.
 *
 * Returns a list of all validation errors found (empty = valid).
 * Each error carries the offending node's id, kind, and source location.
 *
 * This function is safe to call on any QAst node (file, module, etc.).
 * Callers typically pass the QFile produced by lowerFile().
 */
export function validateQast(root: QAst): ValidationError[] {
  const errors: ValidationError[] = [];
  walk(root, errors, "compile");
  if (root.kind === QAST_KIND.UNQUOTE) {
    errors.push(unquoteOutsideQuote(root));
  }
  return errors;
}

type ValidationContext = "compile" | "script" | "quote";

function walk(
  node: QAst,
  errors: ValidationError[],
  context: ValidationContext,
): void {
  // Validate attributes first — applies to every node kind.
  validateAttrs(node, errors);
  if (context === "quote") {
    if (node.kind === QAST_KIND.UNQUOTE) {
      return;
    }
    for (const child of node.children) {
      walk(child, errors, "quote");
    }
    return;
  }
  switch (node.kind) {
    // ── File: validates its compile block children via FILE_TOP_ITEMS ────────
    // NOTE: we deliberately do NOT call walk(topItems, errors) here. Calling
    // walk would trigger the COMPILE_BLOCK case below, which would call
    // validateCompileBlockItems on the SAME children — producing duplicate
    // errors. Instead, we manually recurse into each child container directly.
    case QAST_KIND.FILE: {
      const topItems = node.children[0];
      if (topItems) {
        validateFileTopItems(topItems, errors);
        // Recurse into container children without double-validating via COMPILE_BLOCK
        for (const child of topItems.children) {
          recurseChild(child, errors, "compile");
        }
      }
      break;
    }

    // ── Compile block: validate its children directly ─────────────────────
    case QAST_KIND.COMPILE_BLOCK: {
      validateCompileBlockItems(node, errors);
      for (const child of node.children) {
        walk(child, errors, "compile");
      }
      break;
    }

    // ── Module: validate direct children, then recurse ────────────────────
    case QAST_KIND.MODULE: {
      validateModuleChildren(node, errors);
      for (const child of node.children) {
        // Module children that are themselves containers need recursive validation
        walk(child, errors, "compile");
      }
      break;
    }

    // ── Script: validate body items ───────────────────────────────────────
    case QAST_KIND.SCRIPT: {
      validateScriptItems(node, errors);
      for (const child of node.children) {
        walk(child, errors, "script");
      }
      break;
    }

    // ── Function: body must be direct CodeChunk leaves only (goal.txt §8.3) ───
    // Per goal.txt §8.3: "function body 必须直接是一个 CodeChunk" and
    // "不允许在 function 下再放 temp / if / while / group / code 等子节点".
    // Only a single CODE child is permitted (inline code text → CODE node).
    case QAST_KIND.FUNCTION: {
      validateFunctionItems(node, errors);
      for (const child of node.children) {
        walk(child, errors, "compile");
      }
      break;
    }

    // ── Macro: body is a compile block ─────────────────────────────────────
    case QAST_KIND.MACRO: {
      validateCompileBlockItems(node, errors);
      for (const child of node.children) {
        walk(child, errors, "compile");
      }
      break;
    }

    // ── Quote: its children are quoted AST nodes; only unquote is context-sensitive ──
    case QAST_KIND.QUOTE: {
      for (const child of node.children) {
        walk(child, errors, "quote");
      }
      break;
    }

    // ── if / while / for_each: children follow the surrounding context ───
    case QAST_KIND.IF:
    case QAST_KIND.WHILE:
    case QAST_KIND.FOR_EACH: {
      if (context === "script") {
        validateScriptItems(node, errors);
      } else {
        validateCompileBlockItems(node, errors);
      }
      for (const child of node.children) {
        walk(child, errors, context);
      }
      break;
    }

    // ── input body remains a compile helper block ─────────────────────────
    case QAST_KIND.INPUT: {
      validateCompileBlockItems(node, errors);
      for (const child of node.children) {
        walk(child, errors, "compile");
      }
      break;
    }

    // ── All leaf / expression nodes: nothing to validate ───────────────────
    case QAST_KIND.ATTR:
    case QAST_KIND.VAR:
    case QAST_KIND.TEMP:
    case QAST_KIND.BREAK:
    case QAST_KIND.CONTINUE:
    case QAST_KIND.GROUP:
    case QAST_KIND.TEXT:
    case QAST_KIND.CALL:
    case QAST_KIND.GOTO:
    case QAST_KIND.RETURN:
    case QAST_KIND.END:
    case QAST_KIND.CODE:
    case QAST_KIND.IMPORT:
    case QAST_KIND.REQUIRE:
    case QAST_KIND.USE: {
      // Leaf/expression nodes have no container-children to validate;
      // recurse into group children if needed.
      if (node.kind === QAST_KIND.GROUP) {
        for (const child of node.children) {
          walk(child, errors, context);
        }
      }
      break;
    }

    case QAST_KIND.UNQUOTE: {
      break;
    }

    // ── Alias: check for dotted `from` targets (potential absolute module name) ─
    case QAST_KIND.ALIAS: {
      const from = node.attrs.get("from") as string | undefined;
      // If `from` contains a dot, it could be an absolute module name like
      // "Game.UI".  This is valid, but we emit a lint warning so authors are
      // aware the target might look like a flat absolute module name rather
      // than a nested path.  This prevents accidental confusion between
      // <alias from="A.B"> (reference to module "A.B") and
      // <module name="A"><module name="B"> (actual nested modules).
      if (from !== undefined && from.includes(".")) {
        errors.push({
          message:
            `alias \`from="${from}"\` looks like an absolute module name; ` +
            `if a flat module named "${from}" exists, consider using it directly; ` +
            `if you meant a nested path (module "${from.split(".")[0]}" containing "${from.split(".").slice(1).join(".")}"), ` +
            `this alias will not reach the nested module`,
          nodeId: node.id,
          kind: node.kind,
          span: locOf(node),
          severity: "warning",
        });
      }
      break;
    }

    default: {
      // Unknown node kind — skip (defensive)
      break;
    }
  }
}

function validateCompileBlockItems(
  container: QAst,
  errors: ValidationError[],
): void {
  for (const child of container.children) {
    if (child.kind === QAST_KIND.UNQUOTE) {
      errors.push(unquoteOutsideQuote(child));
      continue;
    }
    if (!COMPILE_BLOCK_ITEMS.has(child.kind)) {
      errors.push(disallowedChildInList(child, container.kind));
    }
  }
}

/** Validate that a function body is at most one direct CODE child.
 *
 *  Per goal.txt §8.3:
 *    "function body 必须直接是一个 CodeChunk"
 *    "不允许在 function 下再放 temp / if / while / group / code 等子节点"
 *
 *  A function body is either:
 *    (a) inline code text → converted to a single CODE child by lower.ts
 *    (b) nothing (empty function body) → no children, also valid */
const FUNCTION_ITEMS = new Set<string>([QAST_KIND.CODE]);

function validateFunctionItems(
  container: QAst,
  errors: ValidationError[],
): void {
  const codeChildren = container.children.filter(
    (child) => child.kind === QAST_KIND.CODE,
  );
  for (const child of container.children) {
    if (!FUNCTION_ITEMS.has(child.kind)) {
      errors.push(disallowedChildInList(child, container.kind));
    }
  }
  if (codeChildren.length > 1) {
    const loc = locOf(container);
    errors.push({
      message:
        "<function> body must contain at most one direct code chunk; " +
        `found ${codeChildren.length} CODE children`,
      nodeId: container.id,
      kind: container.kind,
      span: loc,
    });
  }
}

function validateScriptItems(container: QAst, errors: ValidationError[]): void {
  for (const child of container.children) {
    if (child.kind === QAST_KIND.UNQUOTE) {
      errors.push(unquoteOutsideQuote(child));
      continue;
    }
    if (!SCRIPT_ITEMS.has(child.kind)) {
      errors.push(disallowedChildInList(child, container.kind));
    }
  }
}

function validateModuleChildren(
  container: QAst,
  errors: ValidationError[],
): void {
  for (const child of container.children) {
    if (child.kind === QAST_KIND.UNQUOTE) {
      errors.push(unquoteOutsideQuote(child));
      continue;
    }
    if (!MODULE_CHILDREN.has(child.kind)) {
      errors.push(disallowedChildInList(child, container.kind));
    }
  }
}

/** Validate that the file-top compile block's children are valid file-top items.
 *  This uses FILE_TOP_ITEMS (the union of §9.2 module children and §9.3
 *  compile block items) rather than COMPILE_BLOCK_ITEMS alone. */
function validateFileTopItems(
  fileTopCompileBlock: QAst,
  errors: ValidationError[],
): void {
  for (const child of fileTopCompileBlock.children) {
    if (child.kind === QAST_KIND.UNQUOTE) {
      errors.push(unquoteOutsideQuote(child));
      continue;
    }
    if (!FILE_TOP_ITEMS.has(child.kind)) {
      errors.push(disallowedChildInList(child, QAST_KIND.FILE));
    }
  }
}

/** Recurse into a child without going through the full walk() dispatch.
 *
 * This is used by the FILE case to recurse into container children after
 * validating them with FILE_TOP_ITEMS — bypassing the COMPILE_BLOCK case which
 * would re-validate the same children with COMPILE_BLOCK_ITEMS (causing
 * duplicate errors).
 *
 * Only container nodes with their own validation rules need recursion.
 * Leaf nodes (temp, text, code, etc.) have no children to recurse into. */
function recurseChild(
  child: QAst,
  errors: ValidationError[],
  context: ValidationContext,
): void {
  switch (child.kind) {
    // Container children that have their own validation rules
    case QAST_KIND.MODULE:
    case QAST_KIND.SCRIPT:
    case QAST_KIND.FUNCTION:
    case QAST_KIND.MACRO:
    case QAST_KIND.QUOTE:
    case QAST_KIND.IF:
    case QAST_KIND.WHILE:
    case QAST_KIND.FOR_EACH:
    case QAST_KIND.INPUT:
    /* falls through */
    case QAST_KIND.ALIAS:
    case QAST_KIND.IMPORT:
    case QAST_KIND.REQUIRE:
    case QAST_KIND.USE: {
      walk(child, errors, context);
      break;
    }
    // Leaf / expression nodes: no container children to recurse into
    default: {
      break;
    }
  }
}
