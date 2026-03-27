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
 * Normalize single-quoted string literals to double-quoted form and reject
 * Rhai char literals.
 *
 * Per goal.txt §13 string rules:
 *   - "永远不用 Rhai char"  — char literals like 'a' are rejected.
 *   - "进入代码求值器前统一转成双引号字符串" — single-quoted strings are
 *     normalized to double-quoted form before entering the code evaluator.
 *
 * This runs as part of code-surface normalization, after the LT/LTE/AND keyword
 * replacements.  The order matters: string normalization first prevents
 * `\bLT\b` from accidentally matching 'LTE' inside a string literal.
 *
 * Rules:
 *   - 'a'         → Error: char literal (banned by §13)
 *   - 'hello'     → "hello"
 *   - 'it\'s'     → "it's"    (unescape \')
 *   - 'x' + 'y'   → "x" + "y"  (Rhai string concatenation)
 *   - 'say "hi"'  → rejected   (embedded " would break double-quote form)
 *   - "'"         → rejected   (incomplete / unterminated)
 *
 * @param code  The raw code string (may contain single-quoted literals).
 * @returns The code with single-quoted strings normalized to double-quoted form.
 * @throws  Error if a char literal is detected or a string cannot be normalized.
 */
export function normalizeStringLiterals(code: string): string {
  let result = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i];

    // Start of single-quoted string literal.
    if (ch === "'") {
      let j = i + 1;
      let closed = false;

      while (j < code.length) {
        const c = code[j];
        if (c === "\\") {
          // Escape sequence: skip escape + next char.
          j += 2;
        } else if (c === "'") {
          // Closing quote found.
          closed = true;
          j++;
          break;
        } else {
          j++;
        }
      }

      if (!closed) {
        throw new Error(
          `[normalize] unterminated single-quoted string literal in code: '${code.slice(i + 1, Math.min(i + 20, code.length))}${closed ? "" : "..."}'`,
        );
      }

      // Inner content: characters from i+1 to j-1 (exclusive of closing quote).
      // innerLen === 1  → single char 'a' → char literal (error, §13 bans char)
      // innerLen === 0  → empty string ''  → valid, normalize to ""
      // innerLen >= 2   → multi-char string → valid, normalize to "..."
      const innerLen = j - 1 - (i + 1); // = j - i - 1
      if (innerLen === 1) {
        // Single-quoted single character = Rhai char literal.
        throw new Error(
          `[normalize] char literal is not allowed in this language: '${code[i + 1]}' — use "x" for a string, not 'x' for a char`,
        );
      }

      const inner = code.slice(i + 1, j - 1);

      // Reject strings with embedded unescaped double quotes — they cannot be
      // converted to double-quoted form without changing the value.
      if (inner.includes('"')) {
        throw new Error(
          `[normalize] string literal with embedded unescaped double quote cannot be normalized to double-quoted form: '${inner}' — use double-quoted strings when content contains '"'`,
        );
      }

      // Normalize content for double-quoted output:
      //   \' → '  (unescape single quote)
      //   \\ → \\  (preserve backslash escape)
      const normalizedInner = inner
        .replace(/\\\\/g, "\\\\") // \\ → \\ (escape for double-quoted)
        .replace(/\\'/g, "'"); // \' → ' (unescape single quote)
      result += `"${normalizedInner}"`;
      i = j;
    } else {
      result += ch;
      i++;
    }
  }

  return result;
}

/**
 * Normalize code-surface symbols to their canonical Rhai forms.
 *
 * Per goal.txt §13.3, the code layer performs three surface-level rewrites
 * before evaluation so that authors can write in a dialect-friendly style:
 *   - LT  -> <
 *   - LTE -> <=
 *   - AND -> &&
 *
 * Additionally, per goal.txt §13 string rules:
 *   - Char literals ('a') are rejected.
 *   - Single-quoted string literals are normalized to double-quoted form.
 *
 * The keyword replacements use word-boundary regexes (\b), which must NOT
 * accidentally match inside string literals.  Therefore we first split the
 * code into string and non-string segments, then apply keyword replacements
 * only to the non-string segments.  String segments are normalized in-place.
 *
 * Replacement order for keywords: LTE (3 chars) before LT (2 chars) so that
 * "<=" is not accidentally rewritten to "<" first.
 */
export function normalizeCodeSurface(code: string): string {
  // Step 1: Scan and collect segments (string vs non-string).
  // Keyword replacement will only apply to non-string segments.
  const segments: Array<
    { kind: "code"; text: string } | { kind: "string"; text: string }
  > = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'") {
      // Collect a single-quoted string literal.
      let j = i + 1;
      let closed = false;
      while (j < code.length) {
        if (code[j] === "\\") {
          j += 2;
        } else if (code[j] === "'") {
          closed = true;
          j++;
          break;
        } else {
          j++;
        }
      }
      if (!closed) {
        // Incomplete string at end of input — treat remaining as code.
        segments.push({ kind: "code", text: code.slice(i) });
        break;
      }
      segments.push({ kind: "string", text: code.slice(i, j) });
      i = j;
    } else if (ch === '"') {
      // Collect a double-quoted string literal (pass-through).
      let j = i + 1;
      while (j < code.length) {
        if (code[j] === "\\") {
          j += 2;
        } else if (code[j] === '"') {
          j++;
          break;
        } else {
          j++;
        }
      }
      segments.push({ kind: "string", text: code.slice(i, j) });
      i = j;
    } else {
      // Collect a non-string run.
      let j = i;
      while (j < code.length && code[j] !== "'" && code[j] !== '"') {
        j++;
      }
      if (j === i) {
        segments.push({ kind: "code", text: code[i] });
        i++;
      } else {
        segments.push({ kind: "code", text: code.slice(i, j) });
        i = j;
      }
    }
  }

  // Step 2: Process each segment.
  // Non-string segments: apply keyword replacements.
  // String segments: normalize single-quoted strings to double-quoted form.
  let result = "";
  for (const seg of segments) {
    if (seg.kind === "string") {
      // normalizeStringLiterals handles both single and double-quoted strings
      // (double-quoted strings pass through unchanged).
      result += normalizeStringLiterals(seg.text);
    } else {
      const normalized = seg.text
        .replace(/\bLTE\b/g, "<=")
        .replace(/\bLT\b/g, "<")
        .replace(/\bAND\b/g, "&&");
      result += normalized;
    }
  }

  return result;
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

    // ── Quote / unquote — SILENTLY REMOVED ──────────────────────────────
    // Per goal.txt §20.4: quote/unquote are compile-time macro constructs.
    // They are processed during compile evaluation; the result (a VAst value)
    // is captured by the surrounding code/macro body.  After evaluation,
    // the quote/unquote nodes themselves disappear from the AST.
    case QAST_KIND.QUOTE:
    case QAST_KIND.UNQUOTE: {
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
