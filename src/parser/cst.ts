/**
 * Concrete Syntax Tree (CST) for the XML surface syntax.
 *
 * The CST is the first artifact produced by the compiler pipeline.
 * It preserves:
 *   - exact source byte offsets for every node (enabling precise diagnostics)
 *   - top-level item order (file children are kept in source order)
 *   - all XML node kinds: elements, text, comments, processing instructions
 *
 * The CST is NOT the canonical QAST — lowering from CST to QAST is a
 * separate, subsequent pass (task 2 and beyond).
 */

import { SourceSpan } from "../utils/span.js";

// ─────────────────────────────────────────────────────────────────────────────
// Node-type tags
// ─────────────────────────────────────────────────────────────────────────────

export const CST_KIND = {
  DOCUMENT: "cst_document",
  ELEMENT: "cst_element",
  TEXT: "cst_text",
  COMMENT: "cst_comment",
  PI: "cst_pi", // XML processing instruction  <?target data?>
  CDATA: "cst_cdata", // <![CDATA[ ... ]]>
} as const;

export type CstKind = (typeof CST_KIND)[keyof typeof CST_KIND];

// ─────────────────────────────────────────────────────────────────────────────
// Base
// ─────────────────────────────────────────────────────────────────────────────

/** Every CST node carries its kind, source span, and an optional list of
 *  "raw" children kept as raw strings between typed children.
 *  (Raw strings are used for whitespace and inter-element text.) */
export interface CstNodeBase {
  readonly kind: CstKind;
  readonly span: SourceSpan;
  /** Raw text fragments that appear between typed children in source order.
   *  Empty strings are omitted from the array. */
  readonly rawSeps: readonly string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Concrete node types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The root of a parsed source file.
 * `children` contains the top-level items in source order:
 *   - XmlElement (e.g. <module>, <script>, <compile-block>, etc.)
 *   - XmlText
 *   - XmlComment
 *   - XmlPi
 *   - XmlCdata
 */
export interface XmlDocument extends CstNodeBase {
  readonly kind: typeof CST_KIND.DOCUMENT;
  readonly children: readonly XmlTopLevelNode[];
  /** The raw text of the entire source file. */
  readonly sourceText: string;
}

export type XmlTopLevelNode =
  | XmlElement
  | XmlText
  | XmlComment
  | XmlPi
  | XmlCdata;

/** Any element node (tags like <script>, <module>, <choice>, etc.). */
export interface XmlElement extends CstNodeBase {
  readonly kind: typeof CST_KIND.ELEMENT;
  readonly tag: string; // e.g. "script", "module"
  readonly attrs: readonly XmlAttr[]; // in source order
  readonly children: readonly XmlChildNode[]; // nested content
}

export type XmlChildNode = XmlElement | XmlText | XmlComment | XmlPi | XmlCdata;

/** An XML attribute: name="value" or name='value'. */
export interface XmlAttr {
  readonly name: string;
  readonly value: string; // unquoted value — the raw string between the quotes
  readonly span: SourceSpan;
}

/** Character data — the text content of an element. */
export interface XmlText extends CstNodeBase {
  readonly kind: typeof CST_KIND.TEXT;
  readonly data: string; // decoded text
}

/** XML comment: <!-- ... -->. */
export interface XmlComment extends CstNodeBase {
  readonly kind: typeof CST_KIND.COMMENT;
  readonly data: string; // content between <!-- and -->
}

/** Processing instruction: <?target data?>. */
export interface XmlPi extends CstNodeBase {
  readonly kind: typeof CST_KIND.PI;
  readonly target: string;
  readonly data: string; // everything after the target, before ?>
}

/** CDATA section: <![CDATA[ ... ]]>. */
export interface XmlCdata extends CstNodeBase {
  readonly kind: typeof CST_KIND.CDATA;
  readonly data: string; // raw content between <![CDATA[ and ]]>
}

// ─────────────────────────────────────────────────────────────────────────────
// Convenience type guards (useful in downstream passes)
// ─────────────────────────────────────────────────────────────────────────────

export function isDocument(n: CstNodeBase): n is XmlDocument {
  return n.kind === CST_KIND.DOCUMENT;
}
export function isElement(n: CstNodeBase): n is XmlElement {
  return n.kind === CST_KIND.ELEMENT;
}
export function isText(n: CstNodeBase): n is XmlText {
  return n.kind === CST_KIND.TEXT;
}
export function isComment(n: CstNodeBase): n is XmlComment {
  return n.kind === CST_KIND.COMMENT;
}
export function isPi(n: CstNodeBase): n is XmlPi {
  return n.kind === CST_KIND.PI;
}
export function isCdata(n: CstNodeBase): n is XmlCdata {
  return n.kind === CST_KIND.CDATA;
}
