/**
 * Normalization pass — transforms QAST into the normalized form.
 *
 * Per goal.txt §24, a normalized AST satisfies all of the following:
 *   - No attr mode="inline"  (inlined at compile time, disappears)
 *   - No attr mode="compile"  (compile-time only, disappears)
 *   - No alias               (compile-time name resolution, disappears)
 *   - No import              (compile-time import, disappears)
 *   - No require             (compile-time module enable, disappears)
 *   - No use                 (compile-time macro injection, disappears)
 *   - attr mode="persist"    (kept as module metadata)
 *   - All names resolved     (future: remote refs rewritten)
 *   - Text split into literal + interpolation segments (future: ${...} split)
 *   - Only core nodes remain
 *
 * This pass operates on a COPY of the input QAST (structural sharing where
 * unchanged) to preserve the original parsed AST for inspection/debugging.
 *
 * Design decisions:
 *   - normalizeQast() always returns a new QAST tree — the original is never mutated.
 *   - Directive nodes (alias/import/require/use) are silently dropped.
 *   - attr nodes are dropped per their mode; persist attrs are kept as metadata.
 *   - Text interpolation split (§24 bullet 8) is a future step; text nodes
 *     are passed through unchanged at this stage (the IR lowering handles it).
 */

import {
  QAST_KIND,
  type QAst,
  type QAstKind,
  type Symbol,
  type AttrValue,
  type QCompileBlock,
  type QMeta,
  makeQMeta,
} from "../qast/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Code-surface normalization
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Normalize code-surface symbols to their canonical Rhai forms.
 *
 * Per goal.txt §13.3, the code layer performs three surface-level rewrites
 * before evaluation so that authors can write in a dialect-friendly style:
 *   - LT  -> <
 *   - LTE -> <=
 *   - AND -> &&
 *
 * This is a pure string transformation applied to every code attribute
 * (text, when, from, code) across all relevant QAST nodes.
 *
 * Replacement order matters: LTE must be replaced before LT so that "<="
 * is not accidentally rewritten to "<" first.  Applying replacements in
 * descending-length order guarantees correctness.
 */
export function normalizeCodeSurface(code: string): string {
  // Apply longest-match-first to avoid accidental partial replacement.
  // LTE (3 chars) before LT (2 chars).
  return code
    .replace(/\bLTE\b/g, "<=")
    .replace(/\bLT\b/g, "<")
    .replace(/\bAND\b/g, "&&");
}

// ─────────────────────────────────────────────────────────────────────────────
// Core normalize function
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Normalize a QAST tree: produce a new QAST with compile-time directives
 * removed, attrs handled per mode, and only core nodes remaining.
 *
 * @param root  The QAST to normalize (parsed or expanded).
 * @returns A new normalized QAST tree (never mutates the input).
 */
export function normalizeQast(root: QAst): QAst {
  return normalizeNode(root);
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-node normalization
// ─────────────────────────────────────────────────────────────────────────────

function normalizeNode(node: QAst): QAst {
  switch (node.kind) {
    // ── File ────────────────────────────────────────────────────────────────
    case QAST_KIND.FILE: {
      const cb = node.children[0] as QCompileBlock;
      const normCb = normalizeCompileBlock(cb);
      return makeNode(
        node.id,
        QAST_KIND.FILE,
        QAST_KIND.FILE,
        node.attrs,
        [normCb],
        node.meta,
      );
    }

    // ── Compile block ───────────────────────────────────────────────────────
    case QAST_KIND.COMPILE_BLOCK: {
      return normalizeCompileBlock(node);
    }

    // ── Module ─────────────────────────────────────────────────────────────
    case QAST_KIND.MODULE: {
      const normChildren = normalizeChildren(node.children);
      // attr mode="persist" becomes module metadata (kept in attrs under "__meta")
      const persistAttrs = collectPersistAttrs(node.children);
      const meta: Record<Symbol, AttrValue> = {};
      if (persistAttrs.length > 0) {
        meta["__meta" as Symbol] = persistAttrs;
      }
      const mergedAttrs = mergeAttrs(node.attrs, meta);
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        mergedAttrs,
        normChildren,
        node.meta,
      );
    }

    // ── Script ────────────────────────────────────────────────────────────
    case QAST_KIND.SCRIPT: {
      const normChildren = normalizeScriptChildren(node.children);
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        node.attrs,
        normChildren,
        node.meta,
      );
    }

    // ── Function / macro ───────────────────────────────────────────────────
    case QAST_KIND.FUNCTION:
    case QAST_KIND.MACRO: {
      const normChildren = normalizeChildren(node.children);
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        node.attrs,
        normChildren,
        node.meta,
      );
    }

    // ── Code node — normalize code-surface symbols in the text attribute ──────
    case QAST_KIND.CODE: {
      const rawText = node.attrs.get("text" as Symbol) as string | undefined;
      if (rawText !== undefined) {
        const normText = normalizeCodeSurface(rawText);
        if (normText !== rawText) {
          // Only create a new attrs map if the text actually changed.
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("text" as Symbol, normText),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            node.children,
            node.meta,
          );
        }
      }
      // No code attr or no change needed — pass through unchanged.
      return node;
    }

    // ── If / while — normalize the when attribute ──────────────────────────────
    case QAST_KIND.IF:
    case QAST_KIND.WHILE: {
      const rawWhen = node.attrs.get("when" as Symbol) as string | undefined;
      const normChildren = normalizeChildren(node.children);
      if (rawWhen !== undefined) {
        const normWhen = normalizeCodeSurface(rawWhen);
        if (normWhen !== rawWhen) {
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("when" as Symbol, normWhen),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            normChildren,
            node.meta,
          );
        }
      }
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        node.attrs,
        normChildren,
        node.meta,
      );
    }

    // ── for_each — normalize the from attribute ────────────────────────────────
    case QAST_KIND.FOR_EACH: {
      const rawFrom = node.attrs.get("from" as Symbol) as string | undefined;
      const normChildren = normalizeChildren(node.children);
      if (rawFrom !== undefined) {
        const normFrom = normalizeCodeSurface(rawFrom);
        if (normFrom !== rawFrom) {
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("from" as Symbol, normFrom),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            normChildren,
            node.meta,
          );
        }
      }
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        node.attrs,
        normChildren,
        node.meta,
      );
    }

    // ── return — normalize the code attribute ────────────────────────────────
    case QAST_KIND.RETURN: {
      const rawCode = node.attrs.get("code" as Symbol) as string | undefined;
      if (rawCode !== undefined) {
        const normCode = normalizeCodeSurface(rawCode);
        if (normCode !== rawCode) {
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("code" as Symbol, normCode),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            node.children,
            node.meta,
          );
        }
      }
      return node;
    }

    // ── Input (body is a transform code string stored in `transform` attr) ─────
    case QAST_KIND.INPUT: {
      const rawTransform = node.attrs.get("transform" as Symbol) as
        | string
        | undefined;
      if (rawTransform !== undefined) {
        const normTransform = normalizeCodeSurface(rawTransform);
        if (normTransform !== rawTransform) {
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("transform" as Symbol, normTransform),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            node.children,
            node.meta,
          );
        }
      }
      // No change needed — pass through.
      return node;
    }

    // ── text — normalize `text` attr and interpolation children ───────────────────
    case QAST_KIND.TEXT: {
      // Per goal.txt §14.3: text may have a `text` attr (literal content) or
      // CODE children (interpolations).  The `text` attr passes through unchanged
      // (it is already a literal, not a code expression).
      const normChildren = normalizeTextChildren(node.children);
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        node.attrs,
        normChildren,
        node.meta,
      );
    }

    // ── Directive nodes — SILENTLY REMOVED ─────────────────────────────────
    // These affect compile-time env only and must not appear in normalized AST.
    case QAST_KIND.ALIAS:
    case QAST_KIND.IMPORT:
    case QAST_KIND.REQUIRE:
    case QAST_KIND.USE: {
      return SKIP;
    }

    // ── attr — handled per mode ────────────────────────────────────────────
    case QAST_KIND.ATTR: {
      const mode = node.attrs.get("mode" as Symbol) as string | undefined;
      if (mode === "compile" || mode === "inline") {
        // These disappear after compile-time processing.
        return SKIP;
      }
      // mode="persist" or no mode: kept as-is (already in parent module metadata)
      return SKIP;
    }

    // ── Leaf / passthrough nodes ───────────────────────────────────────────
    case QAST_KIND.VAR:
    case QAST_KIND.TEMP:
    case QAST_KIND.BREAK:
    case QAST_KIND.CONTINUE:
    case QAST_KIND.GROUP:
    case QAST_KIND.CALL:
    case QAST_KIND.GOTO:
    case QAST_KIND.END: {
      if (node.kind === QAST_KIND.GROUP) {
        const normChildren = normalizeChildren(node.children);
        return makeNode(
          node.id,
          node.kind,
          node.kind,
          node.attrs,
          normChildren,
          node.meta,
        );
      }
      // Leaf nodes pass through unchanged (attrs are already frozen).
      return node;
    }

    default: {
      // Unknown node kind — pass through unchanged.
      return node;
    }
  }
}

/**
 * Sentinel used internally to signal that a node should be dropped from
 * the normalized output (rather than returning null, which could confuse
 * the tree structure).  normalizeChildren filters these out.
 */
const SKIP = null as unknown as QAst;

// ─────────────────────────────────────────────────────────────────────────────
// Children normalization helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Normalize a sequence of QAST children, dropping SKIP nodes. */
function normalizeChildren(children: readonly QAst[]): readonly QAst[] {
  const result: QAst[] = [];
  for (const child of children) {
    const norm = normalizeNode(child);
    if (norm !== SKIP) {
      result.push(norm);
    }
  }
  return Object.freeze(result);
}

/** Normalize compile block children: drop directives + inline attrs, keep core nodes. */
function normalizeCompileBlock(block: QCompileBlock): QCompileBlock {
  const normChildren = normalizeChildren(block.children);
  return makeNode(
    block.id,
    block.kind,
    block.kind,
    block.attrs,
    normChildren,
    block.meta,
  ) as QCompileBlock;
}

/** Normalize script body children: same as compile block but includes runtime nodes. */
function normalizeScriptChildren(children: readonly QAst[]): readonly QAst[] {
  const result: QAst[] = [];
  for (const child of children) {
    const norm = normalizeNode(child);
    if (norm !== SKIP) {
      result.push(norm);
    }
  }
  return Object.freeze(result);
}

/**
 * Normalize text node children: code-interpolation nodes have their text
 * attribute normalized.  Other children are recursively normalized.
 */
function normalizeTextChildren(children: readonly QAst[]): readonly QAst[] {
  const result: QAst[] = [];
  for (const child of children) {
    if (child.kind === QAST_KIND.CODE) {
      const rawText = child.attrs.get("text" as Symbol) as string | undefined;
      if (rawText !== undefined) {
        const normText = normalizeCodeSurface(rawText);
        if (normText !== rawText) {
          const newAttrs = freezeAttrs(
            new Map(child.attrs).set("text" as Symbol, normText),
          );
          result.push(
            makeNode(
              child.id,
              child.kind,
              child.kind,
              newAttrs,
              child.children,
              child.meta,
            ),
          );
          continue;
        }
      }
      result.push(child);
    } else {
      const norm = normalizeNode(child);
      if (norm !== SKIP) result.push(norm);
    }
  }
  return Object.freeze(result);
}

// ─────────────────────────────────────────────────────────────────────────────
// Metadata helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Collect all attr mode="persist" declarations from child nodes and
 * return them as a flat array for embedding in the parent module's __meta.
 */
function collectPersistAttrs(children: readonly QAst[]): readonly AttrValue[] {
  const persist: AttrValue[] = [];
  for (const child of children) {
    if (child.kind === QAST_KIND.ATTR) {
      const mode = child.attrs.get("mode" as Symbol) as string | undefined;
      if (mode === "persist") {
        // Store as a simple object: { name, value }
        const name = child.attrs.get("name" as Symbol) as string | undefined;
        const value = child.attrs.get("value" as Symbol);
        persist.push({ name, value } as unknown as AttrValue);
      }
    }
  }
  return Object.freeze(persist);
}

// ─────────────────────────────────────────────────────────────────────────────
// Node builder
// ─────────────────────────────────────────────────────────────────────────────

/** Create a new QAST node with the given fields, freezing attrs and children. */
function makeNode<K extends QAstKind>(
  id: number,
  kind: K,
  head: Symbol,
  attrs: ReadonlyMap<Symbol, AttrValue>,
  children: readonly QAst[],
  meta: QMeta,
): QAst {
  return {
    id,
    kind,
    head,
    attrs: freezeAttrs(attrs),
    children: Object.freeze([...children]),
    meta: makeQMeta(meta.span, meta.sourceFile, meta.origin),
  } as QAst;
}

/** Freeze an attrs map and all its entries. */
function freezeAttrs(
  attrs: ReadonlyMap<Symbol, AttrValue>,
): ReadonlyMap<Symbol, AttrValue> {
  if (Object.isFrozen(attrs)) return attrs;
  return Object.freeze(new Map(attrs)) as ReadonlyMap<Symbol, AttrValue>;
}

/** Merge existing attrs with additional entries from a plain Record. */
function mergeAttrs(
  existing: ReadonlyMap<Symbol, AttrValue>,
  extra: Record<Symbol, AttrValue>,
): ReadonlyMap<Symbol, AttrValue> {
  const merged = new Map(existing);
  for (const [k, v] of Object.entries(extra)) {
    merged.set(k as Symbol, v);
  }
  return Object.freeze(merged);
}
