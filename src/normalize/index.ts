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
 *   - No fref                (QFRef: compile-time function reference, stripped)
 *   - No script_ref          (QScriptRef: compile-time script reference, stripped)
 *   - attr mode="persist"    (kept as module metadata)
 *   - All names resolved     (remote refs resolved or stripped)
 *   - Text split into literal + interpolation segments with precise spans (done here)
 *   - Only core nodes remain
 *
 * This pass operates on a COPY of the input QAST (structural sharing where
 * unchanged) to preserve the original parsed AST for inspection/debugging.
 *
 * Design decisions:
 *   - normalizeQast() always returns a new QAST tree — the original is never mutated.
 *   - Directive nodes (alias/import/require/use) are silently dropped.
 *   - attr nodes are dropped per their mode; persist attrs are kept as metadata.
 *   - Text interpolation split (§24 bullet 8) is implemented here: a QText with
 *     a `text` attr containing ${...} is split into:
 *       - QText child nodes with precise spans for literal segments
 *       - QCode child nodes with precise spans for each ${expr} expression
 *     The `text` attr on the parent QText is cleared (set to "").
 */

import type { Env } from "../env/index.js";
import {
  resolveModule,
  getCallableInModule,
  getModuleEntry,
} from "../env/index.js";
import type { SourceSpan } from "../utils/span.js";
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
import type { Value } from "../value/types.js";
import { isList, isMap, isNull, isString } from "../value/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Compile-env for FREF/SCRIPT_REF validation (threaded via module-level state)
// ─────────────────────────────────────────────────────────────────────────────

let _normalizeEnv: Env | undefined = undefined;

/**
 * Inline attr substitutions for the current module scope.
 *
 * Per goal.txt §11.4: mode="inline" attrs are compile-time constants whose
 * values are inlined into later expressions before normalization.
 *
 * This map is scoped to the current module being normalized.  When a MODULE
 * node is entered during the tree walk, this map is updated to contain only
 * the inline attrs visible from that module's scope (the module's own attrs
 * shadowing file-level attrs).  Sibling modules never see each other's attrs.
 *
 * Module scope tracking:
 *   - _moduleScopeStack: stack of {moduleName, attrs} for nested modules
 *   - _fileLevelAttrs: inline attrs from the FILE frame (always visible)
 *   - When entering MODULE node: push module's attrs, update _inlineSubs
 *   - When exiting MODULE node: pop from stack, restore _inlineSubs
 *
 * Task 161: Compile attrs (mode="compile") are stored in compileEnv for use
 * during macro expansion, validation, and reflection (via getModuleMeta), but
 * are EXCLUDED from inline substitution.  They are collected separately via
 * a pre-pass over the expanded AST so that _inlineSubs excludes them by name.
 */
let _inlineSubs: Map<string, string> | null = null;
let _moduleScopeStack: { moduleName: string; attrs: Map<string, string> }[] =
  [];
let _fileLevelAttrs: Map<string, string> = new Map();
/** Names of all mode="compile" attrs in the expanded AST.
 *
 * Collected by a pre-pass before normalization.  Used to EXCLUDE compile attrs
 * from _inlineSubs so they are not substituted into expressions (unlike inline
 * attrs).  Compile attrs are kept in compileEnv for use by macros and the
 * reflection API; they are dropped from the normalized AST by the ATTR case.
 */
let _compileAttrNames: Set<string> = new Set();

function resolveExistingModuleName(
  env: Env,
  rawModuleName: string,
): string | undefined {
  return (
    resolveModule(env, rawModuleName) ??
    (getModuleEntry(env, rawModuleName) !== undefined
      ? rawModuleName
      : undefined)
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Inline attr substitution helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Convert a Value to a JSON-compatible plain object (no Value wrappers). */
function valueToPlain(v: Value): unknown {
  if (isNull(v)) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v;
  if (isString(v)) return v;
  if (isList(v)) return v.elements.map((e) => valueToPlain(e));
  if (isMap(v)) {
    const obj: Record<string, unknown> = {};
    v.keys.forEach((k, i) => {
      obj[String(valueToPlain(k))] = valueToPlain(v.values[i]!);
    });
    return obj;
  }
  // function_ref, script_ref, ast — represent as null in JSON (can't be code literals)
  return null;
}

/**
 * Convert a Value to a JavaScript code string that evaluates to the same value.
 *
 * Used when inlining mode="inline" attr values into code expressions: the
 * evaluated Value is converted back to a code string so it can be substituted
 * into the AST before normalization.
 *
 * Rules:
 *   - string  → '"..."'  (double-quoted, escape specials)
 *   - number  → String(number)  (int or float literal)
 *   - boolean → 'true' | 'false'
 *   - null    → 'null'
 *   - list    → JSON array string (with Value elements properly serialized)
 *   - map     → JSON object string (with Value keys/values properly serialized)
 *   - other   → skipped (function_ref, script_ref, ast — can't represent in code)
 */
function valueToCodeString(v: Value): string {
  if (isNull(v)) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return String(v);
  if (isString(v)) {
    return JSON.stringify(v);
  }
  if (isList(v)) {
    try {
      return JSON.stringify(valueToPlain(v) as unknown);
    } catch {
      return "[]";
    }
  }
  if (isMap(v)) {
    try {
      return JSON.stringify(valueToPlain(v) as unknown);
    } catch {
      return "{}";
    }
  }
  // function_ref, script_ref, ast — can't represent as a simple code literal.
  // Skip substitution for these types.
  return "";
}

/**
 * Substitute identifier references in a code string using a substitution map.
 *
 * Replaces each identifier that appears as a key in `subs` with its value.
 * Uses a token-scanning approach to ensure only whole identifiers are matched
 * (avoids partial-word replacements in e.g. `version2` when substituting `version`).
 *
 * Identifier boundaries: a word char (\w = [A-Za-z0-9_]) is part of an identifier.
 * Non-word chars (whitespace, operators, punctuation) are not part of identifiers.
 */
function substituteIdentifiers(
  code: string,
  subs: Map<string, string>,
): string {
  if (subs.size === 0) return code;

  let result = "";
  let i = 0;
  while (i < code.length) {
    // Check if we are at the start of an identifier
    if (/[A-Za-z_$]/.test(code[i]!)) {
      let j = i;
      while (j < code.length && /\w/.test(code[j]!)) j++;
      const name = code.slice(i, j);
      const replacement = subs.get(name);
      if (replacement !== undefined && replacement !== "") {
        result += replacement;
        i = j;
        continue;
      }
    }
    result += code[i]!;
    i++;
  }
  return result;
}

/**
 * Collect inline attr values from a specific frame's attrs map, EXCLUDING
 * mode="compile" attrs (which are NOT substituted into expressions).
 *
 * Returns a map: attr name → code-string representation of the evaluated value.
 * Only includes attrs whose values can be represented as code literals.
 * Compile attrs are excluded because they are not inlined — they are kept in
 * compileEnv for use by macros and the reflection API, and are dropped from
 * the normalized AST (per goal.txt §11.4: "compile attrs 清除").
 */
function collectInlineAttrsFromFrame(frame: {
  attrs: ReadonlyMap<string, Value>;
}): Map<string, string> {
  const result = new Map<string, string>();
  for (const [name, value] of frame.attrs) {
    // Exclude compile attrs: they are not substituted into expressions.
    // They are kept in compileEnv for use during compilation, then removed.
    if (_compileAttrNames.has(name)) continue;
    const codeStr = valueToCodeString(value);
    if (codeStr !== "") {
      result.set(name, codeStr);
    }
  }
  return result;
}

/**
 * Collect all mode="inline" attr values from the FILE frame of compileEnv.
 *
 * File-level inline attrs are always visible in all modules and compile blocks.
 */
function collectFileLevelInlineAttrs(
  env: Env | undefined,
): Map<string, string> {
  if (env === undefined || env.frames.length === 0) return new Map();
  const fileFrame = env.frames[0]!;
  return collectInlineAttrsFromFrame(fileFrame);
}

/**
 * Collect inline attr values from the current MODULE frame (innermost module scope).
 *
 * Module-level inline attrs shadow file-level attrs with the same name.
 * Returns a merged map: module attrs override file-level attrs.
 */
function collectModuleLevelInlineAttrs(
  env: Env | undefined,
): Map<string, string> {
  if (env === undefined) return new Map();

  // Find the innermost MODULE frame
  for (let fi = env.frames.length - 1; fi >= 0; fi--) {
    const frame = env.frames[fi]!;
    if (frame.frameType === "module") {
      return collectInlineAttrsFromFrame(frame);
    }
    // Stop at FILE frame (don't look further)
    if (frame.frameType === "file") {
      break;
    }
  }
  return new Map();
}

/** Merge file-level attrs with module-level attrs (module wins on conflict). */
function mergeInlineAttrs(
  fileAttrs: Map<string, string>,
  moduleAttrs: Map<string, string>,
): Map<string, string> {
  const result = new Map(fileAttrs);
  for (const [name, value] of moduleAttrs) {
    result.set(name, value);
  }
  return result;
}

/**
 * Pre-pass: collect all mode="compile" attr names from the expanded AST.
 *
 * Walks the expanded AST to find every attr node with mode="compile" and
 * records its name in `_compileAttrNames`.  This set is used to EXCLUDE
 * compile attrs from `_inlineSubs` — compile attrs are NOT substituted
 * into expressions (unlike inline attrs).  They are kept in compileEnv
 * for use during macro expansion, validation, and reflection, and are
 * dropped from the normalized AST by the ATTR case.
 *
 * The walk recurses into MODULE and COMPILE_BLOCK children but skips
 * SCRIPT children (attrs inside scripts are invalid per §9.3).
 */
function collectCompileAttrNames(root: QAst): Set<string> {
  const names = new Set<string>();
  const walk = (node: QAst) => {
    if (node.kind === QAST_KIND.ATTR) {
      const mode = node.attrs.get("mode" as Symbol) as string | undefined;
      if (mode === "compile") {
        const name = node.attrs.get("name" as Symbol) as string | undefined;
        if (name) names.add(name);
      }
    } else if (node.kind === QAST_KIND.SCRIPT) {
      // Attrs inside scripts are invalid per §9.3 — skip recursion.
      return;
    } else {
      for (const child of node.children as QAst[]) {
        walk(child);
      }
    }
  };
  walk(root);
  return names;
}

/** Update _inlineSubs for the current module scope.
 *
 * Called when entering/exiting MODULE nodes during the tree walk.
 * - On enter: push module scope, update _inlineSubs
 * - On exit: pop module scope, restore _inlineSubs
 */
function pushModuleScope(moduleName: string, env: Env | undefined): void {
  const moduleAttrs = collectModuleLevelInlineAttrs(env);
  _moduleScopeStack.push({ moduleName, attrs: moduleAttrs });
  _inlineSubs = mergeInlineAttrs(_fileLevelAttrs, moduleAttrs);
}

function popModuleScope(): void {
  _moduleScopeStack.pop();
  if (_moduleScopeStack.length === 0) {
    _inlineSubs = _fileLevelAttrs;
  } else {
    const top = _moduleScopeStack[_moduleScopeStack.length - 1]!;
    _inlineSubs = mergeInlineAttrs(_fileLevelAttrs, top.attrs);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Code-surface normalization
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Normalize single-quoted string literals to double-quoted form and reject
 * char-like single-quoted literals.
 *
 * Per goal.txt §13 string rules:
 *   - JavaScript 没有独立 char 类型；char-like literals such as 'a' are rejected.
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
 *   - 'x' + 'y'   → "x" + "y"  (string concatenation)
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
        // Single-quoted single character = banned char-like literal.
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

type CodeSurfaceSegment =
  | { kind: "code"; text: string }
  | { kind: "string"; text: string };

function splitCodeSurfaceSegments(code: string): readonly CodeSurfaceSegment[] {
  const segments: CodeSurfaceSegment[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'") {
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
        segments.push({ kind: "code", text: code.slice(i) });
        break;
      }
      segments.push({ kind: "string", text: code.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '"') {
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
      continue;
    }

    let j = i;
    while (j < code.length && code[j] !== "'" && code[j] !== '"') {
      j++;
    }
    if (j === i) {
      segments.push({ kind: "code", text: code[i]! });
      i++;
    } else {
      segments.push({ kind: "code", text: code.slice(i, j) });
      i = j;
    }
  }
  return Object.freeze(segments);
}

function canonicalizeXmlFriendlyOperators(code: string): string {
  let result = "";
  let i = 0;
  while (i < code.length) {
    if (code.startsWith("&amp;&amp;", i)) {
      result += "AND";
      i += "&amp;&amp;".length;
      continue;
    }
    if (code.startsWith("&lt;=", i)) {
      result += "LTE";
      i += "&lt;=".length;
      continue;
    }
    if (code.startsWith("&lt;", i)) {
      result += "LT";
      i += "&lt;".length;
      continue;
    }
    if (code.startsWith("&&=", i)) {
      result += "&&=";
      i += 3;
      continue;
    }
    if (code.startsWith("&&", i)) {
      result += "AND";
      i += 2;
      continue;
    }
    if (code.startsWith("<<=", i)) {
      result += "<<=";
      i += 3;
      continue;
    }
    if (code.startsWith("<<", i)) {
      result += "<<";
      i += 2;
      continue;
    }
    if (code.startsWith("<=", i)) {
      result += "LTE";
      i += 2;
      continue;
    }
    if (code[i] === "<") {
      result += "LT";
      i += 1;
      continue;
    }
    result += code[i]!;
    i += 1;
  }
  return result;
}

export function canonicalizeXmlFriendlyCodeSurface(code: string): string {
  return splitCodeSurfaceSegments(code)
    .map((segment) =>
      segment.kind === "string"
        ? segment.text
        : canonicalizeXmlFriendlyOperators(segment.text),
    )
    .join("");
}

export function canonicalizeDeclaredNameList(raw: string): string {
  if (raw.length === 0) {
    return "";
  }
  const names = raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return names.join(",");
}

/**
 * Normalize XML-friendly code-surface aliases to canonical JavaScript forms.
 *
 * Per goal.txt §13.3, the code layer preserves three uppercase aliases so
 * authors can avoid XML attribute escapes before evaluation:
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
  const segments = splitCodeSurfaceSegments(code);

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
 * Text nodes with `${...}` interpolations are split into literal and
 * code chunks with precise source spans.
 *
 * @param root  The QAST to normalize (parsed or expanded).
 * @returns A new normalized QAST tree (never mutates the input).
 */
export function normalizeQast(root: QAst, compileEnv?: Env): QAst {
  _normalizeEnv = compileEnv;
  // Task 161: pre-pass — collect all mode="compile" attr names so they can be
  // excluded from _inlineSubs (compile attrs are not substituted into expressions).
  _compileAttrNames = collectCompileAttrNames(root);
  // Collect file-level inline attrs once (always visible everywhere).
  // compile attrs are excluded by collectInlineAttrsFromFrame checking _compileAttrNames.
  _fileLevelAttrs = collectFileLevelInlineAttrs(compileEnv);
  // Reset module scope stack.
  _moduleScopeStack = [];
  // Start with file-level attrs visible (no module active yet).
  _inlineSubs = _fileLevelAttrs;
  resetNormIds();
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
      // Normalize compile block first so collectPersistAttrs can traverse the
      // fully-normalized tree for file-level mode="persist" attrs.
      const normCb = normalizeCompileBlock(cb);
      const persistAttrs = collectPersistAttrs([normCb]);
      const meta: Record<Symbol, AttrValue> = {};
      if (persistAttrs.length > 0) {
        meta["__meta" as Symbol] = persistAttrs;
      }
      const mergedAttrs =
        Object.keys(meta).length > 0
          ? mergeAttrs(node.attrs, meta)
          : node.attrs;
      return makeNode(
        node.id,
        QAST_KIND.FILE,
        QAST_KIND.FILE,
        mergedAttrs,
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
      // Task 160: push module scope so that inline attrs defined in this module
      // (and that shadow file-level attrs) are visible during normalization of
      // this module's children.  This prevents sibling modules from seeing each
      // other's inline attrs.
      const moduleName = (node.attrs.get("name" as Symbol) as string) ?? "";
      pushModuleScope(moduleName, _normalizeEnv);
      // Normalize children first so that collectPersistAttrs can recursively
      // traverse the fully-normalized tree (including nested modules and
      // compile blocks) to find all persist attrs at any depth.
      const normChildren = normalizeChildren(node.children);
      // Collect persist attrs from the normalized subtree.
      const persistAttrs = collectPersistAttrs(normChildren);
      const meta: Record<Symbol, AttrValue> = {};
      if (persistAttrs.length > 0) {
        meta["__meta" as Symbol] = persistAttrs;
      }
      const mergedAttrs = mergeAttrs(node.attrs, meta);
      popModuleScope();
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
        // Step 1: inline attr substitution (before normalization snapshot)
        const subbedText =
          _inlineSubs !== null
            ? substituteIdentifiers(rawText, _inlineSubs)
            : rawText;
        // Step 2: code-surface normalization (LT→<, LTE→<=, AND→&&)
        const normText = normalizeCodeSurface(subbedText);
        if (normText !== rawText || subbedText !== rawText) {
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
        // Step 1: inline attr substitution
        const subbedWhen =
          _inlineSubs !== null
            ? substituteIdentifiers(rawWhen, _inlineSubs)
            : rawWhen;
        // Step 2: code-surface normalization
        const normWhen = normalizeCodeSurface(subbedWhen);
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
        // Step 1: inline attr substitution
        const subbedFrom =
          _inlineSubs !== null
            ? substituteIdentifiers(rawFrom, _inlineSubs)
            : rawFrom;
        // Step 2: code-surface normalization
        const normFrom = normalizeCodeSurface(subbedFrom);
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
        // Step 1: inline attr substitution
        const subbedCode =
          _inlineSubs !== null
            ? substituteIdentifiers(rawCode, _inlineSubs)
            : rawCode;
        // Step 2: code-surface normalization
        const normCode = normalizeCodeSurface(subbedCode);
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
        // Step 1: inline attr substitution
        const subbedTransform =
          _inlineSubs !== null
            ? substituteIdentifiers(rawTransform, _inlineSubs)
            : rawTransform;
        // Step 2: code-surface normalization
        const normTransform = normalizeCodeSurface(subbedTransform);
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

    // ── text — split ${...} interpolations with precise spans ─────────────────────
    case QAST_KIND.TEXT: {
      // Per goal.txt §14.3 and §24: text with ${...} is split into literal
      // segments and interpolation chunks during normalization (not during lowering).
      // The `text` attr on the parent QText holds the raw content; we parse it
      // here to produce precise spans for each segment.
      //
      // Step 1 (Task 160): apply inline attr substitution to rawText BEFORE
      // parsing segments.  This ensures ${version} → ${"1.0"} and the code
      // evaluator sees the literal string rather than a name lookup.
      let rawText = node.attrs.get("text" as Symbol) as string | undefined;
      if (rawText !== undefined && _inlineSubs !== null) {
        const subbed = substituteIdentifiers(rawText, _inlineSubs);
        if (subbed !== rawText) {
          rawText = subbed;
          // Create a modified attrs map for segment parsing
          const newAttrsMap = new Map(node.attrs);
          newAttrsMap.set("text" as Symbol, rawText);
          node = makeNode(
            node.id,
            node.kind,
            node.kind,
            freezeAttrs(newAttrsMap),
            node.children,
            node.meta,
          ) as typeof node;
        }
      }

      const segments =
        rawText !== undefined
          ? parseTextSegmentsWithSpans(rawText, node.meta.span)
          : [];

      if (segments.length === 0) {
        // No `text` attr and no children — pass through unchanged.
        return node;
      }

      // Check if any segment is a code (interpolation) expression.
      const hasInterpolation = segments.some((s) => s.kind === "code");

      if (!hasInterpolation) {
        // Pure literal text — no interpolation.  The `text` attr is already
        // correct; just recursively normalize children (none expected).
        return node;
      }

      // Has interpolations — replace children with precisely-spaned QTEXT + QCODE
      // nodes.  Clear the `text` attr on the parent (it's now represented by
      // literal child nodes) and pass through the `tag` attr if present.
      const newAttrsMap2 = new Map(node.attrs);
      newAttrsMap2.set("text" as Symbol, "");
      const newAttrs = freezeAttrs(
        Object.freeze(newAttrsMap2) as ReadonlyMap<Symbol, AttrValue>,
      );
      const children = segments.map((seg) => {
        if (seg.kind === "literal") {
          return makeNormNode(
            nextNormId(),
            QAST_KIND.TEXT,
            QAST_KIND.TEXT,
            { text: seg.value } as Record<Symbol, AttrValue>,
            [],
            seg.span,
            node.meta.sourceFile,
          );
        } else {
          // Step 2: apply inline attr substitution to interpolation expression
          const subbedExpr =
            _inlineSubs !== null
              ? substituteIdentifiers(seg.value, _inlineSubs)
              : seg.value;
          // Step 3: normalize XML-friendly operator aliases (LT→<, LTE→<=, AND→&&)
          const normExpr = normalizeCodeSurface(subbedExpr);
          return makeNormNode(
            nextNormId(),
            QAST_KIND.CODE,
            QAST_KIND.CODE,
            { text: normExpr } as Record<Symbol, AttrValue>,
            [],
            seg.span,
            node.meta.sourceFile,
          );
        }
      });

      return makeNode(
        node.id,
        QAST_KIND.TEXT,
        QAST_KIND.TEXT,
        newAttrs,
        Object.freeze(children),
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

    // ── Forward-declared symbol references — SILENTLY REMOVED ─────────────
    // QFRef (fref: #m.f) and QScriptRef (script_ref: @m.s) are compile-time
    // AST-value representations produced by the evaluator's escape operator.
    // They do not survive into the IR; the code that uses them is responsible
    // for placing the reference in the appropriate attribute (e.g. call/@script)
    // before the normalize pass runs.  The normalize pass strips any that remain.
    //
    // Task 154: validate that the referenced function exists in the target module.
    case QAST_KIND.FREF: {
      if (_normalizeEnv !== undefined) {
        const name = (node.attrs.get("name") as string | undefined) ?? "";
        const dot = name.lastIndexOf(".");
        const rawModule = dot >= 0 ? name.slice(0, dot) : "";
        const funcName = dot >= 0 ? name.slice(dot + 1) : name;
        if (rawModule && funcName) {
          const resolvedModule = resolveExistingModuleName(
            _normalizeEnv,
            rawModule,
          );
          if (resolvedModule === undefined) {
            throw new Error(
              `[normalize] unresolved module "${rawModule}" while resolving function reference "#${rawModule}.${funcName}"`,
            );
          }
          const callable = getCallableInModule(
            _normalizeEnv,
            resolvedModule,
            funcName,
          );
          if (callable === undefined) {
            throw new Error(
              `[normalize] unresolved function "${funcName}" in module "${resolvedModule}" while resolving "#${rawModule}.${funcName}"`,
            );
          }
        }
      }
      return SKIP;
    }
    case QAST_KIND.SCRIPT_REF: {
      // Task 155: validate that the referenced script exists in the target module.
      if (_normalizeEnv !== undefined) {
        const name = (node.attrs.get("name") as string | undefined) ?? "";
        const dot = name.lastIndexOf(".");
        const rawModule = dot >= 0 ? name.slice(0, dot) : "";
        const scriptName = dot >= 0 ? name.slice(dot + 1) : name;
        if (rawModule && scriptName) {
          const resolvedModule = resolveExistingModuleName(
            _normalizeEnv,
            rawModule,
          );
          if (resolvedModule === undefined) {
            throw new Error(
              `[normalize] unresolved module "${rawModule}" while resolving script reference "@${rawModule}.${scriptName}"`,
            );
          }
          // Check if a script with this name exists in the target module's frame.
          let found = false;
          for (let i = _normalizeEnv.frames.length - 1; i >= 0; i--) {
            const frame = _normalizeEnv.frames[i]!;
            const entry =
              frame.frameType === "module" && frame.name !== undefined
                ? frame.modules.get(frame.name)
                : undefined;
            if (
              frame.frameType === "module" &&
              entry !== undefined &&
              "node" in entry &&
              entry.absoluteName === resolvedModule
            ) {
              if (frame.scripts.has(scriptName)) {
                found = true;
              }
              break;
            }
          }
          if (!found) {
            throw new Error(
              `[normalize] unresolved script "${scriptName}" in module "${resolvedModule}" while resolving "@${rawModule}.${scriptName}"`,
            );
          }
        }
      }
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
      // mode="persist" (or no mode, which defaults to persist):
      // Keep the attr node in the tree so that collectPersistAttrs can
      // find it and accumulate its metadata into the parent module's __meta.
      return node;
    }

    // ── Call / Goto — promote fref/script_ref children to script attribute ─
    // When macro expansion produces call/goto nodes with QFRef or QScriptRef
    // children (from unquote of function/script references), the normalize
    // pass extracts the reference name and promotes it to the script attribute
    // before stripping the child node.  This ensures the IR can find the target.
    case QAST_KIND.CALL:
    case QAST_KIND.GOTO: {
      let scriptAttr = node.attrs.get("script" as Symbol) as string | undefined;
      const nonRefChildren: QAst[] = [];
      for (const child of node.children) {
        if (
          child.kind === QAST_KIND.FREF ||
          child.kind === QAST_KIND.SCRIPT_REF
        ) {
          // Use the first reference found as the script target.
          if (scriptAttr === undefined) {
            scriptAttr = child.attrs.get("name" as Symbol) as
              | string
              | undefined;
          }
          // Drop the reference child — its name has been promoted to script attr.
        } else {
          nonRefChildren.push(child);
        }
      }
      const normChildren = normalizeChildren(nonRefChildren);
      const newAttrs =
        scriptAttr !== undefined && !node.attrs.has("script" as Symbol)
          ? freezeAttrs(new Map(node.attrs).set("script" as Symbol, scriptAttr))
          : node.attrs;
      if (
        newAttrs === node.attrs &&
        normChildren.length === node.children.length
      ) {
        return node;
      }
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        newAttrs,
        normChildren,
        node.meta,
      );
    }

    // ── Leaf / passthrough nodes ───────────────────────────────────────────
    case QAST_KIND.VAR:
    case QAST_KIND.TEMP:
    case QAST_KIND.BREAK:
    case QAST_KIND.CONTINUE:
    case QAST_KIND.GROUP:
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

// ─────────────────────────────────────────────────────────────────────────────
// Metadata helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Recursively collect all attr mode="persist" (or no-mode) declarations from
 * a normalized subtree and return them as a flat array for embedding in the
 * parent module's __meta.
 *
 * Collection rules per goal.txt §11.4 and §9:
 *   - attr is only valid at file/module level (never inside script)
 *   - We recursively traverse modules and compile_blocks (which are file/module level)
 *   - We skip scripts (attrs inside scripts are invalid; validate should catch them)
 *
 * What is collected:
 *   - Direct attr children with mode="persist" or no mode
 *   - Nested attr nodes through modules (e.g. file → compile_block → module → attr)
 *   - Nested attr nodes through compile_blocks (e.g. module → compile_block → attr)
 *
 * What is NOT collected:
 *   - attrs inside script bodies (invalid per §9.3)
 */
function collectPersistAttrs(children: readonly QAst[]): readonly AttrValue[] {
  const persist: AttrValue[] = [];
  for (const child of children) {
    if (child.kind === QAST_KIND.ATTR) {
      const mode = child.attrs.get("mode" as Symbol) as string | undefined;
      if (mode === "persist" || mode === undefined) {
        // No mode defaults to persist.
        const name = child.attrs.get("name" as Symbol) as string | undefined;
        const value = child.attrs.get("value" as Symbol);
        persist.push({ name, value } as unknown as AttrValue);
      }
    } else if (child.kind === QAST_KIND.COMPILE_BLOCK) {
      // COMPILE_BLOCK does not have its own __meta set by normalizeModule (it is
      // inlined into its parent). Recurse to find attrs and nested compile_blocks.
      const nested = collectPersistAttrs(child.children);
      if (nested.length > 0) {
        persist.push(...nested);
      }
    }
    // MODULE children are NOT recursed into here: each MODULE has its own __meta
    // set by normalizeModule, which contains all of that module's direct attrs.
    // Recursing would double-count those attrs (appearing in both MODULE.__meta and
    // parent.__meta). The nested MODULE appears as its own entry in moduleMeta
    // (via collectModuleMetaImpl), so consumers can access each module's attrs there.
    // All other node types (script, function, macro, etc.) are not traversed.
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
    meta,
  } as QAst;
}

/** Like makeNode but also accepts sourceFile for building QMeta. */
function makeNormNode<K extends QAstKind>(
  id: number,
  kind: K,
  head: Symbol,
  attrs: Record<Symbol, AttrValue>,
  children: readonly QAst[],
  span: SourceSpan,
  sourceFile?: string,
): QAst {
  return {
    id,
    kind,
    head,
    attrs: freezeAttrs(
      Object.freeze(
        new Map(Object.entries(attrs) as [Symbol, AttrValue][]),
      ) as ReadonlyMap<Symbol, AttrValue>,
    ),
    children: Object.freeze([...children]),
    meta: makeQMeta(span, sourceFile),
  } as QAst;
}

// ─────────────────────────────────────────────────────────────────────────────
// ID allocator for normalized nodes
// ─────────────────────────────────────────────────────────────────────────────

let _normNextId = 0;

/** Allocate the next ID for a newly created normalized node.
 *  The normalize pass creates new nodes for split text segments; these need
 *  IDs distinct from the original AST nodes. */
function nextNormId(): number {
  return _normNextId++;
}

/** Reset the normalize ID counter. Call before each normalizeQast call. */
function resetNormIds(): void {
  _normNextId = 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Text segment parsing with precise spans
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A text segment with its kind and the absolute SourceSpan covering it.
 * Used during normalization to split a text element's content into
 * literal segments and interpolation chunks with precise source spans.
 */
interface TextSegmentWithSpan {
  readonly kind: "literal" | "code";
  readonly value: string;
  /** Precise source span for this segment. */
  readonly span: SourceSpan;
}

/**
 * Parse a text content string into segments (literal / code) with precise spans.
 *
 * Per goal.txt §14.3 and §24: `${...}` expressions inside `<text>` are
 * interpolation chunks.  This function splits on `${...}` boundaries and
 * computes precise character-offset-based spans for each segment.
 *
 * Spans are computed relative to the text element's opening tag start.
 * Absolute positions are derived from `parentSpan.offsets.start` as the base.
 *
 * Examples:
 *   `"hello"`           → [{kind:"literal", value:"hello", span:[0,5]}]
 *   `"hello ${x}"`     → [{kind:"literal", value:"hello "}, {kind:"code", value:"x"}]
 *   `"${a} + ${b}"`    → [{kind:"code", value:"a"}, {kind:"literal", value:" + "}, {kind:"code", value:"b"}]
 */
function parseTextSegmentsWithSpans(
  text: string,
  parentSpan: SourceSpan,
): readonly TextSegmentWithSpan[] {
  const baseOffset = parentSpan.offsets?.start ?? 0;
  const start = parentSpan.start;
  const segments: TextSegmentWithSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const dollar = text.indexOf("${", i);
    if (dollar === -1) {
      // No more interpolations — rest is a literal.
      const litEnd = baseOffset + text.length;
      const litStart = baseOffset + i;
      segments.push({
        kind: "literal",
        value: text.slice(i),
        span: makeSegmentSpan(litStart, litEnd, start, text, i),
      });
      break;
    }
    // Text before `${` is a literal.
    if (dollar > i) {
      const litEnd = baseOffset + dollar;
      const litStart = baseOffset + i;
      segments.push({
        kind: "literal",
        value: text.slice(i, dollar),
        span: makeSegmentSpan(litStart, litEnd, start, text, i),
      });
    }
    // Parse `${...}` — find the matching closing `}`.
    let j = dollar + 2;
    let parenDepth = 0;
    let bracketDepth = 0;
    let foundClosing = false;
    while (j < text.length) {
      const ch = text[j]!;
      if (ch === "(") parenDepth++;
      else if (ch === ")") parenDepth--;
      else if (ch === "[") bracketDepth++;
      else if (ch === "]") bracketDepth--;
      else if (ch === "}" && parenDepth === 0 && bracketDepth === 0) {
        // Found the matching `}` — extract the code expression.
        foundClosing = true;
        const codeStart = baseOffset + dollar;
        const codeEnd = baseOffset + j + 1;
        segments.push({
          kind: "code",
          value: text.slice(dollar + 2, j),
          span: makeSegmentSpan(codeStart, codeEnd, start, text, dollar),
        });
        j++;
        break;
      }
      j++;
    }
    if (!foundClosing) {
      // Unclosed `${` — treat the rest as a literal.
      const litStart = baseOffset + dollar;
      const litEnd = baseOffset + text.length;
      segments.push({
        kind: "literal",
        value: text.slice(dollar),
        span: makeSegmentSpan(litStart, litEnd, start, text, dollar),
      });
      break;
    }
    i = j;
  }
  return Object.freeze(segments);
}

/**
 * Build a SourceSpan for a text segment given absolute offset boundaries.
 * Reconstructs start/end line/col from the text string and the parent span.
 */
function makeSegmentSpan(
  absStart: number,
  absEnd: number,
  parentLineColStart: { line: number; col: number },
  text: string,
  relOffset: number,
): SourceSpan {
  // Walk from the start of the text to relOffset to find line/col for segment start.
  let line = parentLineColStart.line;
  let col = parentLineColStart.col;
  for (let k = 0; k < relOffset; k++) {
    if (text[k] === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
  }

  // Compute end line/col by scanning the segment.
  let endLine = line;
  let endCol = col;
  for (let k = relOffset; k < relOffset + (absEnd - absStart); k++) {
    if (text[k] === undefined) break;
    if (text[k] === "\n") {
      endLine++;
      endCol = 1;
    } else {
      endCol++;
    }
  }

  return Object.freeze({
    offsets: Object.freeze({ start: absStart, end: absEnd }),
    start: Object.freeze({ line, col }),
    end: Object.freeze({ line: endLine, col: endCol }),
  });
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
