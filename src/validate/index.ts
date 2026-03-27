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
 *   function / macro body:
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
  QAST_KIND.QUOTE, // quote/unquote are macro-level constructs in compile block scope
  QAST_KIND.UNQUOTE,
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
  QAST_KIND.UNQUOTE,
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

function disallowedChild(
  child: QAst,
  allowedSet: Set<string>,
  containerKind: string,
): ValidationError {
  return {
    message:
      `<${child.kind}> is not allowed inside <${containerKind}>; ` +
      `expected one of: ${[...allowedSet].join(" | ")}`,
    nodeId: child.id,
    kind: child.kind,
    span: locOf(child),
  };
}

function disallowedChildInList(
  child: QAst,
  allowedSet: Set<string>,
  containerKind: string,
): ValidationError {
  return disallowedChild(child, allowedSet, containerKind);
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
  walk(root, errors);
  return errors;
}

function walk(node: QAst, errors: ValidationError[]): void {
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
          recurseChild(child, errors);
        }
      }
      break;
    }

    // ── Compile block: validate its children directly ─────────────────────
    case QAST_KIND.COMPILE_BLOCK: {
      validateCompileBlockItems(node, errors);
      for (const child of node.children) {
        walk(child, errors);
      }
      break;
    }

    // ── Module: validate direct children, then recurse ────────────────────
    case QAST_KIND.MODULE: {
      validateModuleChildren(node, errors);
      for (const child of node.children) {
        // Module children that are themselves containers need recursive validation
        walk(child, errors);
      }
      break;
    }

    // ── Script: validate body items ───────────────────────────────────────
    case QAST_KIND.SCRIPT: {
      validateScriptItems(node, errors);
      for (const child of node.children) {
        walk(child, errors);
      }
      break;
    }

    // ── Function / macro: body must be compile block items ───────────────
    case QAST_KIND.FUNCTION:
    case QAST_KIND.MACRO: {
      validateCompileBlockItems(node, errors);
      for (const child of node.children) {
        walk(child, errors);
      }
      break;
    }

    // ── if / while / for_each / input: children are compile block items ──
    case QAST_KIND.IF:
    case QAST_KIND.WHILE:
    case QAST_KIND.FOR_EACH:
    case QAST_KIND.INPUT: {
      validateCompileBlockItems(node, errors);
      for (const child of node.children) {
        walk(child, errors);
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
    case QAST_KIND.ALIAS:
    case QAST_KIND.IMPORT:
    case QAST_KIND.REQUIRE:
    case QAST_KIND.USE: {
      // Leaf/expression nodes have no container-children to validate;
      // recurse into group children if needed.
      if (node.kind === QAST_KIND.GROUP) {
        for (const child of node.children) {
          walk(child, errors);
        }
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
    if (!COMPILE_BLOCK_ITEMS.has(child.kind)) {
      errors.push(
        disallowedChildInList(child, COMPILE_BLOCK_ITEMS, container.kind),
      );
    }
  }
}

function validateScriptItems(container: QAst, errors: ValidationError[]): void {
  for (const child of container.children) {
    if (!SCRIPT_ITEMS.has(child.kind)) {
      errors.push(disallowedChildInList(child, SCRIPT_ITEMS, container.kind));
    }
  }
}

function validateModuleChildren(
  container: QAst,
  errors: ValidationError[],
): void {
  for (const child of container.children) {
    if (!MODULE_CHILDREN.has(child.kind)) {
      errors.push(
        disallowedChildInList(child, MODULE_CHILDREN, container.kind),
      );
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
    if (!FILE_TOP_ITEMS.has(child.kind)) {
      errors.push(
        disallowedChildInList(child, FILE_TOP_ITEMS, fileTopCompileBlock.kind),
      );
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
function recurseChild(child: QAst, errors: ValidationError[]): void {
  switch (child.kind) {
    // Container children that have their own validation rules
    case QAST_KIND.MODULE:
    case QAST_KIND.SCRIPT:
    case QAST_KIND.FUNCTION:
    case QAST_KIND.MACRO:
    case QAST_KIND.IF:
    case QAST_KIND.WHILE:
    case QAST_KIND.FOR_EACH:
    case QAST_KIND.INPUT: {
      walk(child, errors);
      break;
    }
    // Leaf / expression nodes: no container children to recurse into
    default: {
      break;
    }
  }
}
