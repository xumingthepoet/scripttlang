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
): QAst {
  return {
    id: nextId(),
    kind,
    head,
    attrs: Object.freeze(
      Object.freeze(new Map(Object.entries(attrs) as [Symbol, AttrValue][])),
    ),
    children: Object.freeze([...children]),
    meta: makeQMeta(span),
  } as QAst;
}

// ─────────────────────────────────────────────────────────────────────────────
// Compile-block helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Lower a list of XmlChildNode (element body content) into QAST children.
 *  Unlike file-level lowering, body content does NOT wrap in a compile block —
 *  the compile-block semantics apply at statement-list granularity, not
 *  element-child granularity. */
function lowerBody(children: readonly XmlChildNode[]): readonly QAst[] {
  const result: QAst[] = [];
  for (const child of children) {
    if (isText(child)) {
      // Whitespace-only text nodes arise from indentation between child elements
      // in multi-line XML. Skip them — they are not meaningful script content.
      if (/^\s*$/.test(child.data)) continue;
      result.push(lowerTextNode(child));
    } else if (isComment(child) || isPi(child)) {
      // Drop comments and PIs inside element bodies.
    } else if (isElement(child)) {
      result.push(lowerElement(child));
    } else {
      // Unexpected CST node type inside element body — treat as skip.
    }
  }
  return result;
}

/** Lower an XmlText node to a QText QAST node. */
function lowerTextNode(text: { data: string; span: SourceSpan }): QAst {
  return makeNode(QAST_KIND.TEXT, QAST_KIND.TEXT, {}, [], text.span);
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
  ["code", QAST_KIND.CODE],
  ["compile_block", QAST_KIND.COMPILE_BLOCK],
  ["compile-block", QAST_KIND.COMPILE_BLOCK], // also allow hyphenated form
  ["for_each", QAST_KIND.FOR_EACH],
  ["for-each", QAST_KIND.FOR_EACH], // also allow hyphenated form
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
]);

/** Whether a tag is a runtime-only element (belongs inside script, not at file top). */
function isRuntimeElement(el: XmlElement): boolean {
  return RUNTIME_TAGS.has(el.tag);
}

/** Lower an XmlElement to its QAST equivalent. */
function lowerElement(el: XmlElement): QAst {
  const qkind = TAG_TO_QAST.get(el.tag);
  if (!qkind) {
    // Unknown element tag — emit an error node or throw
    throw errAt(
      el.span,
      `unknown element <${el.tag}>; expected one of: module, script, function, macro, attr, var, temp, code, if, while, for_each, break, continue, group, text, input, call, goto, return, end, alias, import, require, use, compile_block`,
    );
  }

  // Extract attrs as a plain Record
  const attrs: Record<Symbol, AttrValue> = {};
  for (const attr of el.attrs) {
    attrs[attr.name as Symbol] = attr.value;
  }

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
      const items = lowerBody(el.children);
      return makeNode(qkind, qkind, attrs, items, span);
    }
    case QAST_KIND.MODULE:
    case QAST_KIND.SCRIPT:
    case QAST_KIND.FUNCTION:
    case QAST_KIND.MACRO: {
      // Declarative containers: body becomes compile block items
      const items = lowerBody(el.children);
      return makeNode(qkind, qkind, attrs, items, span);
    }
    case QAST_KIND.ATTR:
    case QAST_KIND.VAR:
    case QAST_KIND.TEMP:
    case QAST_KIND.ALIAS:
    case QAST_KIND.IMPORT:
    case QAST_KIND.REQUIRE:
    case QAST_KIND.USE: {
      // Leaf-level declarations: no children
      return makeNode(qkind, qkind, attrs, [], span);
    }
    case QAST_KIND.IF:
    case QAST_KIND.WHILE: {
      // Control flow: body becomes compile block items
      const items = lowerBody(el.children);
      return makeNode(qkind, qkind, attrs, items, span);
    }
    case QAST_KIND.FOR_EACH: {
      // for_each: body becomes compile block items
      const items = lowerBody(el.children);
      return makeNode(qkind, qkind, attrs, items, span);
    }
    case QAST_KIND.BREAK:
    case QAST_KIND.CONTINUE:
    case QAST_KIND.END: {
      // Leaf control flow: no children
      return makeNode(qkind, qkind, attrs, [], span);
    }
    case QAST_KIND.GOTO: {
      return makeNode(qkind, qkind, attrs, [], span);
    }
    case QAST_KIND.RETURN: {
      return makeNode(qkind, qkind, attrs, [], span);
    }
    case QAST_KIND.TEXT: {
      // Text node: the literal text content is stored as element body (already
      // extracted as attrs.text above), not as XmlText children.  Interpolation
      // children (<code> elements inside <text>) would be handled here, but that
      // is future work.  For now, no interpolation children are emitted.
      // NOTE: we intentionally do NOT call lowerBody() here, because lowerBody
      // creates TEXT QAST nodes from XmlText children (which would be the raw
      // text content, not interpolation).  The raw text is already captured
      // separately; XmlText children of a <text> element are not nested TEXT nodes.
      return makeNode(qkind, qkind, attrs, [], span);
    }
    case QAST_KIND.INPUT: {
      // Input: body is a compile block (result transformation)
      const items = lowerBody(el.children);
      return makeNode(qkind, qkind, attrs, items, span);
    }
    case QAST_KIND.CALL: {
      // Call: arguments become children
      const items = lowerBody(el.children);
      return makeNode(qkind, qkind, attrs, items, span);
    }
    case QAST_KIND.GROUP: {
      const items = lowerBody(el.children);
      return makeNode(qkind, qkind, attrs, items, span);
    }
    case QAST_KIND.CODE: {
      return makeNode(qkind, qkind, attrs, [], span);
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
export function lowerFile(doc: XmlDocument): QFile {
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
          `<${node.tag}> is not allowed at file top level; expected: module, attr, temp, code, if, while, for_each, group, alias, import, require, use`,
        );
      }

      compileItems.push(lowerElement(node));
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
    meta: makeQMeta(fileSpan),
  };

  return {
    id: fileId,
    kind: QAST_KIND.FILE,
    head: QAST_KIND.FILE,
    attrs: Object.freeze(new Map()) as ReadonlyMap<Symbol, AttrValue>,
    children: Object.freeze([compileBlock]) as readonly [QCompileBlock],
    meta: makeQMeta(fileSpan),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Exports for tests
// ─────────────────────────────────────────────────────────────────────────────

export { parseXml } from "../parser/index.js";
