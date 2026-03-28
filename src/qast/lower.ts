/**
 * CST → QAST lowering pass.
 *
 * Takes an XmlDocument (CST) and produces a QFile (QAST):
 *   - Top-level items are wrapped in a file-level compile block
 *   - Each XML element is mapped to its canonical QAST node
 *   - XML attributes become the QAST node's `attrs` Map
 *   - Element body content becomes `children`
 *   - Runtime-only elements (text, input, call, goto, return, end) at file top
 *     produce a compile error
 *   - XML comments and PIs are silently dropped at file level
 *     (they carry no semantic meaning for the language)
 *   - Bare text nodes at file level produce a compile error
 *
 * The lowered QAST preserves source spans from the CST for all nodes.
 */

import type { SourceSpan } from "../utils/span.js";
import {
  QAST_KIND,
  type QAst,
  type QCompileBlock,
  type QFile,
  type QAstKind,
  type Symbol,
  type AttrValue,
  type NodeId,
  makeQMeta,
} from "./types.js";
import {
  isElement,
  isText,
  isComment,
  isPi,
  type XmlDocument,
  type XmlElement,
  type XmlChildNode,
} from "../parser/cst.js";

// ─────────────────────────────────────────────────────────────────────────────
// Diagnostics
// ─────────────────────────────────────────────────────────────────────────────

/** A compile-time diagnostic (error) produced during lowering or validation. */
export interface CompileError {
  readonly message: string;
  readonly span: {
    readonly line: number;
    readonly col: number;
    readonly offset: number;
  };
}

function errAt(span: SourceSpan, message: string): CompileError {
  return {
    message,
    span: {
      line: span.start.line,
      col: span.start.col,
      offset: span.offsets.start,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// ID allocator
// ─────────────────────────────────────────────────────────────────────────────

let _nextId: NodeId = 0;

function nextId(): NodeId {
  return _nextId++;
}

/** Reset the ID counter. Call this before each top-level file lowering. */
function resetIds(): void {
  _nextId = 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Node builder helpers
// ─────────────────────────────────────────────────────────────────────────────

function makeNode<K extends QAstKind>(
  kind: K,
  head: Symbol,
  attrs: Record<Symbol, AttrValue>,
  children: readonly QAst[],
  span: SourceSpan,
  sourceFile?: string,
): QAst {
  return {
    id: nextId(),
    kind,
    head,
    attrs: Object.freeze(
      Object.freeze(new Map(Object.entries(attrs) as [Symbol, AttrValue][])),
    ),
    children: Object.freeze([...children]),
    meta: makeQMeta(span, sourceFile),
  } as QAst;
}

const STDLIB_CHOICE_MACRO = "stdlib.choice";

// ─────────────────────────────────────────────────────────────────────────────
// Compile-block helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Lower a list of XmlChildNode (element body content) into QAST children.
 *  Unlike file-level lowering, body content does NOT wrap in a compile block —
 *  the compile-block semantics apply at statement-list granularity, not
 *  element-child granularity.
 *
 *  @param insideQuote  When true, unquote elements are valid here (they must
 *                      be inside a <quote> ancestor). When false, unquote is
 *                      not permitted and produces a CompileError. */
function lowerBody(
  children: readonly XmlChildNode[],
  sourceFile?: string,
  insideQuote = false,
): readonly QAst[] {
  const result: QAst[] = [];
  for (const child of children) {
    if (isText(child)) {
      // Whitespace-only text nodes arise from indentation between child elements
      // in multi-line XML. Skip them — they are not meaningful script content.
      if (/^\s*$/.test(child.data)) continue;
      result.push(lowerTextNode(child, sourceFile));
    } else if (isComment(child) || isPi(child)) {
      // Drop comments and PIs inside element bodies.
    } else if (isElement(child)) {
      result.push(lowerElement(child, sourceFile, insideQuote));
    } else {
      // Unexpected CST node type inside element body — treat as skip.
    }
  }
  return result;
}

/** Lower an XmlText node to a QText QAST node. */
function lowerTextNode(
  text: { data: string; span: SourceSpan },
  sourceFile?: string,
): QAst {
  return makeNode(
    QAST_KIND.TEXT,
    QAST_KIND.TEXT,
    {},
    [],
    text.span,
    sourceFile,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Attribute-level unquote rejection
// ─────────────────────────────────────────────────────────────────────────────

/** Whether an attribute value contains ${...} unquote/interpolation syntax. */
function hasUnquoteSyntax(value: string): boolean {
  // Look for ${ followed by } — the basic unquote/interpolation marker.
  // We don't need to be clever about nesting here; any ${} in an attr value
  // is attribute-level unquote and is rejected by the MVP.
  return value.includes("${");
}

/**
 * Reject attribute-level unquote in an element's attributes.
 *
 * Per goal.txt §20.4 MVP rule: "不做属性级 unquote" (no attribute-level
 * unquote).  The ${...} syntax used for unquote in quote bodies must NOT
 * appear in XML attribute values.  This check fires during the CST→QAST
 * lower pass, so any such usage produces a clear compile-time error.
 */
function rejectAttributeUnquote(
  attrs: readonly { name: string; value: string; span: SourceSpan }[],
  elementTag: string,
): void {
  for (const attr of attrs) {
    if (hasUnquoteSyntax(attr.value)) {
      throw errAt(
        attr.span,
        `attribute "${attr.name}" in <${elementTag}> contains \${...} unquote syntax, which is not supported in attribute values; move the expression into a child element or use a compile-time code evaluation`,
      );
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-element lowering
// ─────────────────────────────────────────────────────────────────────────────

/** Mapping from XML element tag names to their QAST kind. */
const TAG_TO_QAST: ReadonlyMap<string, QAstKind> = new Map([
  ["module", QAST_KIND.MODULE],
  ["script", QAST_KIND.SCRIPT],
  ["function", QAST_KIND.FUNCTION],
  ["macro", QAST_KIND.MACRO],
  ["attr", QAST_KIND.ATTR],
  ["var", QAST_KIND.VAR],
  ["temp", QAST_KIND.TEMP],
  ["if", QAST_KIND.IF],
  ["while", QAST_KIND.WHILE],
  ["for_each", QAST_KIND.FOR_EACH],
  ["for-each", QAST_KIND.FOR_EACH], // also allow hyphenated form
  ["break", QAST_KIND.BREAK],
  ["continue", QAST_KIND.CONTINUE],
  ["group", QAST_KIND.GROUP],
  ["text", QAST_KIND.TEXT],
  ["input", QAST_KIND.INPUT],
  ["call", QAST_KIND.CALL],
  ["goto", QAST_KIND.GOTO],
  ["return", QAST_KIND.RETURN],
  ["end", QAST_KIND.END],
  ["alias", QAST_KIND.ALIAS],
  ["import", QAST_KIND.IMPORT],
  ["require", QAST_KIND.REQUIRE],
  ["use", QAST_KIND.USE],
  ["choice", QAST_KIND.CHOICE],
  ["option", QAST_KIND.OPTION],
  ["options", QAST_KIND.OPTIONS],
  ["code", QAST_KIND.CODE],
  ["compile_block", QAST_KIND.COMPILE_BLOCK],
  ["compile-block", QAST_KIND.COMPILE_BLOCK], // also allow hyphenated form
  ["for_each", QAST_KIND.FOR_EACH],
  ["for-each", QAST_KIND.FOR_EACH], // also allow hyphenated form
  ["quote", QAST_KIND.QUOTE],
  ["unquote", QAST_KIND.UNQUOTE],
]);

/** Runtime-only element tags — not allowed at file top level. */
const RUNTIME_TAGS = new Set<string>([
  "text",
  "input",
  "call",
  "goto",
  "return",
  "end",
]);

/** Elements that are allowed at file top level. */
const FILE_TOP_ALLOWED = new Set<string>([
  "module",
  "attr",
  "var",
  "temp",
  "code",
  "if",
  "while",
  "for_each",
  "for-each",
  "break",
  "continue",
  "group",
  "alias",
  "import",
  "require",
  "use",
  "compile_block",
  "compile-block",
  "quote",
]);

/** Whether a tag is a runtime-only element (belongs inside script, not at file top). */
function isRuntimeElement(el: XmlElement): boolean {
  return RUNTIME_TAGS.has(el.tag);
}

/** Lower an XmlElement to its QAST equivalent.
 *
 *  @param insideQuote  When true, unquote elements are valid (they must be
 *                      inside a <quote> ancestor). When false, unquote produces
 *                      a CompileError. */
function lowerElement(
  el: XmlElement,
  sourceFile?: string,
  insideQuote = false,
): QAst {
  const qkind = TAG_TO_QAST.get(el.tag);
  if (!qkind) {
    // Unknown element tag — emit an error node or throw
    throw errAt(
      el.span,
      `unknown element <${el.tag}>; expected one of: module, script, function, macro, attr, var, temp, code, if, while, for_each, break, continue, group, text, input, call, goto, return, end, alias, import, require, use, compile_block, quote, unquote, choice, option, options`,
    );
  }

  // Extract attrs as a plain Record
  const attrs: Record<Symbol, AttrValue> = {};
  for (const attr of el.attrs) {
    attrs[attr.name as Symbol] = attr.value;
  }

  // Per goal.txt §20.4 MVP rule: "不做属性级 unquote" (no attribute-level
  // unquote).  Reject any attribute value that contains ${...} interpolation
  // syntax, which would imply using unquote inside an attribute.
  rejectAttributeUnquote(el.attrs, el.tag);

  // For code element: preserve body text as the `text` attr
  if (el.tag === "code" && el.children.length > 0) {
    const codeText = extractTextContent(el);
    if (codeText !== undefined) {
      attrs["text" as Symbol] = codeText;
    }
  }

  const span = el.span;

  switch (qkind) {
    case QAST_KIND.COMPILE_BLOCK: {
      // compile_block wraps its children as compile block items
      const items = lowerBody(el.children, sourceFile, insideQuote);
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.MODULE:
    case QAST_KIND.SCRIPT:
    case QAST_KIND.MACRO: {
      // Declarative containers: body becomes compile block items
      const items = lowerBody(el.children, sourceFile, insideQuote);
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.FUNCTION: {
      // Per goal.txt §8.3: function body must be a direct CodeChunk leaf.
      // Inline code text (non-whitespace text directly inside <function>) is
      // converted to a single CODE child. Element children are lowered normally
      // (validation in validate/index.ts will reject disallowed children).
      // Direct text children must NOT also lower to QText nodes here, otherwise
      // the same inline function body appears twice with conflicting shapes.
      // Whitespace-only text (from multi-line XML formatting) is ignored.
      const inlineCode = extractTextContent(el);
      const hasNonWhitespace =
        inlineCode !== undefined && !/^\s*$/.test(inlineCode);
      const nonTextChildren = el.children.filter((child) => !isText(child));
      const items = lowerBody(nonTextChildren, sourceFile, insideQuote);
      // If there is non-whitespace inline text, prepend a CODE node as the body.
      if (hasNonWhitespace) {
        const codeNode = makeNode(
          QAST_KIND.CODE,
          QAST_KIND.CODE,
          { text: inlineCode } as Record<Symbol, AttrValue>,
          [],
          span,
          sourceFile,
        );
        return makeNode(
          QAST_KIND.FUNCTION,
          QAST_KIND.FUNCTION,
          attrs,
          [codeNode, ...items],
          span,
          sourceFile,
        );
      }
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.ATTR:
    case QAST_KIND.VAR:
    case QAST_KIND.TEMP:
    case QAST_KIND.ALIAS:
    case QAST_KIND.IMPORT:
    case QAST_KIND.REQUIRE:
    case QAST_KIND.USE: {
      // Leaf-level declarations: no children
      return makeNode(qkind, qkind, attrs, [], span, sourceFile);
    }
    case QAST_KIND.CHOICE: {
      // Lower surface <choice> into the ordinary stdlib macro-call shape unless
      // we are inside a quote, where the raw choice AST must remain inert data.
      const items = lowerBody(el.children, sourceFile, insideQuote);
      const choiceNode = makeNode(qkind, qkind, attrs, items, span, sourceFile);
      if (insideQuote) {
        return choiceNode;
      }
      return makeNode(
        QAST_KIND.CALL,
        QAST_KIND.CALL,
        { script: STDLIB_CHOICE_MACRO } as Record<Symbol, AttrValue>,
        [choiceNode],
        span,
        sourceFile,
      );
    }
    case QAST_KIND.OPTION: {
      // Option: body is compile block items (the action to run)
      const items = lowerBody(el.children, sourceFile, insideQuote);
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.OPTIONS: {
      // Dynamic options: body is compile block items (the action to run)
      const items = lowerBody(el.children, sourceFile, insideQuote);
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.IF:
    case QAST_KIND.WHILE: {
      // Control flow: body becomes compile block items
      const items = lowerBody(el.children, sourceFile, insideQuote);
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.FOR_EACH: {
      // for_each: body becomes compile block items
      const items = lowerBody(el.children, sourceFile, insideQuote);
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.BREAK:
    case QAST_KIND.CONTINUE:
    case QAST_KIND.END: {
      // Leaf control flow: no children
      return makeNode(qkind, qkind, attrs, [], span, sourceFile);
    }
    case QAST_KIND.GOTO: {
      return makeNode(qkind, qkind, attrs, [], span, sourceFile);
    }
    case QAST_KIND.RETURN: {
      return makeNode(qkind, qkind, attrs, [], span, sourceFile);
    }
    case QAST_KIND.TEXT: {
      // Per goal.txt §14.3 and §24: text content may contain `${...}` interpolation
      // expressions.  The lowering phase preserves the raw text content in the `text`
      // attr; the normalization phase (normalizeQast) splits it into literal and
      // code chunks with precise spans.  This keeps lowering simple and lets
      // normalization do the precise-span work.
      // Children are only preserved when inside a <quote> (insideQuote=true), so that
      // unquote elements in quoted TEXT (e.g. in __using__ macro output) survive
      // macro expansion.  For normal TEXT nodes, calling lowerBody would create
      // spurious TEXT children from XML text content that should only live in the
      // `text` attr, breaking normalize tests that expect children.length == 0.
      const bodyText = extractTextContent(el);
      const finalAttrs: Record<Symbol, AttrValue> = { ...attrs };
      if (bodyText !== undefined && bodyText.length > 0) {
        finalAttrs["text" as Symbol] = bodyText;
      }
      // Only preserve children when inside a <quote> (for __using__ and similar macros).
      // Outside quotes, TEXT elements have no children — text content goes in `text` attr.
      const children =
        insideQuote && el.children.length > 0
          ? lowerBody(el.children, sourceFile, insideQuote)
          : [];
      return makeNode(qkind, qkind, finalAttrs, children, span, sourceFile);
    }
    case QAST_KIND.INPUT: {
      // Per goal.txt §15: input body is a result transformation.
      // Extract body content as a `transform` attr (CodeChunk leaf), matching
      // how <code> bodies are stored.  The evaluator executes this transform
      // code with the raw input bound to the `bind` variable.
      const transformText = extractTextContent(el);
      const finalAttrs: Record<Symbol, AttrValue> = { ...attrs };
      if (transformText !== undefined) {
        finalAttrs["transform" as Symbol] = transformText;
      }
      // Children are NOT lowered to QAST — the transform is the code string.
      return makeNode(qkind, qkind, finalAttrs, [], span, sourceFile);
    }
    case QAST_KIND.CALL: {
      // Call: arguments become children
      const items = lowerBody(el.children, sourceFile, insideQuote);
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.GROUP: {
      const items = lowerBody(el.children, sourceFile, insideQuote);
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.QUOTE: {
      // Per goal.txt §20.4: quote captures its body as AST nodes.
      // Children become the quoted AST fragment (unevaluated).
      // Pass insideQuote=true so that nested unquote elements are accepted.
      const items = lowerBody(el.children, sourceFile, true);
      return makeNode(qkind, qkind, attrs, items, span, sourceFile);
    }
    case QAST_KIND.UNQUOTE: {
      // Per goal.txt §20.4: unquote is only valid inside a <quote>.
      // It is a syntax error if it appears outside a quote context.
      if (!insideQuote) {
        throw errAt(
          span,
          `<unquote> is only valid inside a <quote>; found unquote at file top or in a non-quote compile block`,
        );
      }
      // Per goal.txt §20.4: unquote carries a code expression.
      // Extract body content as the `code` attr (CodeChunk leaf).
      const codeText = extractTextContent(el);
      const finalAttrs: Record<Symbol, AttrValue> = { ...attrs };
      if (codeText !== undefined) {
        finalAttrs["code" as Symbol] = codeText;
      }
      return makeNode(qkind, qkind, finalAttrs, [], span, sourceFile);
    }
    case QAST_KIND.CODE: {
      return makeNode(qkind, qkind, attrs, [], span, sourceFile);
    }
    default: {
      // Should not reach here; treat as error
      throw errAt(span, `internal: unhandled QAST kind for tag <${el.tag}>`);
    }
  }
}

/** Extract text content from an element's body (for <code> bodies, etc.).
 *  Returns undefined if no text content. */
function extractTextContent(el: XmlElement): string | undefined {
  const parts: string[] = [];
  for (const child of el.children) {
    if (isText(child)) {
      parts.push(child.data);
    }
    // Skip non-text children inside code blocks for now
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// File-level lowering
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Lower an XmlDocument (CST) to a QFile (QAST).
 *
 * The result is a QFile whose single child is a file-level compile block
 * containing all allowed file-top items.
 *
 * Throws a CompileError if a runtime-only node (text, input, call, goto,
 * return, end) appears at file top level.
 */
export function lowerFile(doc: XmlDocument, sourceFile?: string): QFile {
  resetIds();

  // Claim the first two IDs for file (0) and compile-block (1) before lowering.
  const fileId = nextId(); // 0
  const compileBlockId = nextId(); // 1
  // _nextId is now 2; lowerElement calls will use 2, 3, …

  const compileItems: QAst[] = [];

  for (const node of doc.children) {
    if (isText(node)) {
      throw errAt(
        node.span,
        `bare text is not allowed at file top level; wrap it in <text> inside a <script>`,
      );
    }

    if (isComment(node) || isPi(node)) {
      continue;
    }

    if (isElement(node)) {
      if (isRuntimeElement(node)) {
        throw errAt(
          node.span,
          `<${node.tag}> is a runtime-only element and cannot appear at file top level; place it inside a <script>`,
        );
      }

      if (!FILE_TOP_ALLOWED.has(node.tag)) {
        throw errAt(
          node.span,
          `<${node.tag}> is not allowed at file top level; expected: module, attr, var, temp, code, if, while, for_each, group, alias, import, require, use, quote`,
        );
      }

      compileItems.push(lowerElement(node, sourceFile));
    }
  }

  const fileSpan = doc.span;

  // Create the compile block manually with the pre-reserved ID, avoiding
  // an extra nextId() call so _nextId stays aligned (items got 2, 3, …).
  const compileBlock: QCompileBlock = {
    id: compileBlockId,
    kind: QAST_KIND.COMPILE_BLOCK,
    head: QAST_KIND.COMPILE_BLOCK,
    attrs: Object.freeze(new Map()) as ReadonlyMap<Symbol, AttrValue>,
    children: Object.freeze(compileItems) as readonly QAst[],
    meta: makeQMeta(fileSpan, sourceFile),
  };

  return {
    id: fileId,
    kind: QAST_KIND.FILE,
    head: QAST_KIND.FILE,
    attrs: Object.freeze(new Map()) as ReadonlyMap<Symbol, AttrValue>,
    children: Object.freeze([compileBlock]) as readonly [QCompileBlock],
    meta: makeQMeta(fileSpan, sourceFile),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Exports for tests
// ─────────────────────────────────────────────────────────────────────────────

export { parseXml } from "../parser/index.js";
