/**
 * XML surface-syntax parser.
 *
 * Produces a CST (Concrete Syntax Tree) that:
 *   1. preserves the exact source byte offsets for every node
 *   2. preserves top-level item order (children of the document root are in source order)
 *
 * The CST is the first compiler artifact.  Downstream tasks lower it to QAST.
 */

import { SrcCursor } from "../utils/span.js";
import type { PosSnapshot } from "../utils/span.js";
import {
  CST_KIND,
  type XmlDocument,
  type XmlElement,
  type XmlText,
  type XmlComment,
  type XmlPi,
  type XmlCdata,
  type XmlAttr,
  type XmlChildNode,
  type XmlTopLevelNode,
} from "./cst.js";

// ─────────────────────────────────────────────────────────────────────────────
// Diagnostics
// ─────────────────────────────────────────────────────────────────────────────

export interface XmlSyntaxError {
  readonly message: string;
  readonly span: {
    readonly line: number;
    readonly col: number;
    readonly offset: number;
  };
}

function errAt(snapshot: PosSnapshot, message: string): XmlSyntaxError {
  return {
    message,
    span: { line: snapshot.line + 1, col: snapshot.col, offset: snapshot.pos },
  };
}

function err(cursor: SrcCursor, message: string): XmlSyntaxError {
  return errAt(cursor.snapshot(), message);
}

// ─────────────────────────────────────────────────────────────────────────────
// Character-class predicates
// ─────────────────────────────────────────────────────────────────────────────

// ASCII ranges (all single-byte in UTF-8)
const DIGIT = (c: number) => c >= 0x30 && c <= 0x39;
const WS = (c: number) => c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a;
const NAME_START = (c: number) =>
  (c >= 0x41 && c <= 0x5a) ||
  c === 0x5f ||
  (c >= 0x61 && c <= 0x7a) ||
  (c >= 0xc0 && c <= 0xd6) ||
  (c >= 0xd8 && c <= 0xf6) ||
  (c >= 0xf8 && c <= 0x2ff) ||
  (c >= 0x370 && c <= 0x37d) ||
  (c >= 0x37f && c <= 0x1fff) ||
  (c >= 0x200c && c <= 0x200d) ||
  (c >= 0x2070 && c <= 0x218f) ||
  (c >= 0x2c00 && c <= 0x2fef) ||
  (c >= 0x3001 && c <= 0xd7ff) ||
  (c >= 0xf900 && c <= 0xfdcf) ||
  (c >= 0xfdf0 && c <= 0xfffd);
const NAME_CHAR = (c: number) =>
  NAME_START(c) || DIGIT(c) || c === 0x2d || c === 0x2e || c === 0xb7;

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

/** Parse a full XML source string into a CST document. */
export function parseXml(source: string): XmlDocument {
  const cursor = new SrcCursor(source);
  skipProlog(cursor);
  const children = parseTopLevelChildren(cursor);
  if (!cursor.eof) {
    throw err(
      cursor,
      `unexpected content after end of document: ${reprChar(cursor.peek())}`,
    );
  }
  return {
    kind: CST_KIND.DOCUMENT,
    span: cursor.span(0, source.length),
    sourceText: source,
    children,
    rawSeps: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Prolog (XML declaration)
// ─────────────────────────────────────────────────────────────────────────────

function skipProlog(cur: SrcCursor): void {
  skipWhitespace(cur);
  if (match(cur, "<") && cur.peekN(1) === 0x3f /* '?' */) {
    // Processing instruction at top level (<?xml ...?>)
    const snap = cur.snapshot();
    cur.advanceN(2); // '<?'
    // PI target
    const target = parseName(cur);
    if (target !== "xml") {
      cur.restoreTo(snap);
      return; // not an xml declaration — leave it as a top-level PI
    }
    // PI content (everything until ?>)
    while (
      !cur.eof &&
      !((cur.peek() === 0x3f /* '?' */ && cur.peekN(1) === 0x3e) /* '>' */)
    ) {
      cur.advance();
    }
    if (!cur.eof) cur.advanceN(2); // '?>'
  }
  skipWhitespace(cur);
}

// ─────────────────────────────────────────────────────────────────────────────
// Top-level children (file-level items)
// ─────────────────────────────────────────────────────────────────────────────

function parseTopLevelChildren(cur: SrcCursor): readonly XmlTopLevelNode[] {
  const children: XmlTopLevelNode[] = [];
  skipWhitespace(cur);

  while (!cur.eof) {
    if (match(cur, "<")) {
      if (cur.peekN(1) === 0x21 /* '!' */) {
        if (
          cur.peekN(2) === 0x2d /* '-' */ &&
          cur.peekN(3) === 0x2d /* '-' */
        ) {
          children.push(parseComment(cur));
        } else if (
          cur.peekN(2) === 0x5b /* '[' */ &&
          cur.peekN(3) === 0x43 /* 'C' */ &&
          cur.peekN(4) === 0x44 /* 'D' */ &&
          cur.peekN(5) === 0x41 /* 'A' */ &&
          cur.peekN(6) === 0x54 /* 'T' */ &&
          cur.peekN(7) === 0x41 /* 'A' */
        ) {
          children.push(parseCdata(cur));
        } else {
          children.push(parseDoctype(cur));
        }
      } else if (cur.peekN(1) === 0x3f /* '?' */) {
        children.push(parsePi(cur));
      } else {
        children.push(parseElement(cur));
      }
    } else {
      // Bare text at file level (unusual but legal)
      children.push(parseText(cur));
    }
    skipWhitespace(cur);
  }

  return children;
}

// ─────────────────────────────────────────────────────────────────────────────
// Whitespace skipping (file-level only — NOT inside element content)
// ─────────────────────────────────────────────────────────────────────────────

function skipWhitespace(cur: SrcCursor): void {
  cur.advanceWhile(WS);
}

// ─────────────────────────────────────────────────────────────────────────────
// Element
// ─────────────────────────────────────────────────────────────────────────────

function parseElement(cur: SrcCursor): XmlElement {
  const start = cur.snapshot();
  cur.advance(); // '<'
  const tag = parseName(cur);
  if (tag === "") throw err(cur, "missing element tag name");
  skipSpaces(cur);
  const attrs = parseAttrs(cur);

  if (match(cur, "/>")) {
    // Self-closing element
    cur.advanceN(2);
    const span = cur.spanFrom(start);
    return {
      kind: CST_KIND.ELEMENT,
      span,
      tag,
      attrs,
      children: [],
      rawSeps: [],
    };
  }

  if (!match(cur, ">"))
    throw err(cur, `expected '>' after <${tag}, got ${reprChar(cur.peek())}`);
  cur.advance(); // '>'
  const { children, rawSeps } = parseElementContent(cur, tag);
  return {
    kind: CST_KIND.ELEMENT,
    span: cur.spanFrom(start),
    tag,
    attrs,
    children,
    rawSeps,
  };
}

/** Parse children of an element until the matching closing tag. */
function parseElementContent(
  cur: SrcCursor,
  tag: string,
): { children: readonly XmlChildNode[]; rawSeps: readonly string[] } {
  const children: XmlChildNode[] = [];
  const rawSeps: string[] = [];

  while (!cur.eof) {
    if (match(cur, "<")) {
      if (cur.peekN(1) === 0x2f /* '/' */) {
        // Closing tag
        const cs = cur.snapshot();
        cur.advanceN(2); // '</'
        const closeTag = parseName(cur);
        skipSpaces(cur);
        if (!match(cur, ">"))
          throw err(
            cur,
            `expected '>' after </${closeTag}, got ${reprChar(cur.peek())}`,
          );
        cur.advance();
        if (closeTag !== tag) {
          throw errAt(
            cs,
            `mismatched closing tag: expected </${tag}>, got </${closeTag}>`,
          );
        }
        return { children, rawSeps };
      }
      if (cur.peekN(1) === 0x21 /* '!' */) {
        if (cur.peekN(2) === 0x2d && cur.peekN(3) === 0x2d) {
          const raw = consumeUntil(cur, "<"); // may span multiple lines
          if (raw.length > 0)
            children.push(makeText(cur, raw, cs(startOfLastSegment(raw))));
          children.push(parseComment(cur));
          continue;
        }
        if (
          cur.peekN(2) === 0x5b &&
          cur.peekN(3) === 0x43 &&
          cur.peekN(4) === 0x44 &&
          cur.peekN(5) === 0x41 &&
          cur.peekN(6) === 0x54 &&
          cur.peekN(7) === 0x41
        ) {
          const raw = consumeUntil(cur, "<");
          if (raw.length > 0)
            children.push(makeText(cur, raw, cs(startOfLastSegment(raw))));
          children.push(parseCdata(cur));
          continue;
        }
        const raw = consumeUntil(cur, "<");
        if (raw.length > 0)
          children.push(makeText(cur, raw, cs(startOfLastSegment(raw))));
        skipDoctype(cur);
        continue;
      }
      if (cur.peekN(1) === 0x3f) {
        const raw = consumeUntil(cur, "<");
        if (raw.length > 0)
          children.push(makeText(cur, raw, cs(startOfLastSegment(raw))));
        children.push(parsePi(cur));
        continue;
      }
      // Child element
      const raw = consumeUntil(cur, "<");
      if (raw.length > 0)
        children.push(makeText(cur, raw, cs(startOfLastSegment(raw))));
      children.push(parseElement(cur));
    } else {
      children.push(parseText(cur));
    }
  }

  // EOF inside element — unmatched open tag
  throw err(
    cur,
    `unexpected end of file inside <${tag}> element (missing closing tag)`,
  );
}

// Helper: consume all text until the next '<' — used to capture raw text before elements
function consumeUntil(cur: SrcCursor, marker: string): string {
  const snap = cur.snapshot();
  cur.advanceWhile((c) => c !== charCode(marker));
  return cur.text.slice(snap.pos, cur.pos);
}

// Helper: snapshot before consuming a node so we can compute raw text span
function cs(snap: PosSnapshot): PosSnapshot {
  return snap;
}

// Helper: byte offset of the last segment of a raw string (for multi-line raw text)
function startOfLastSegment(raw: string): PosSnapshot {
  const lastNl = raw.lastIndexOf("\n");
  return { pos: 0, line: 0, col: lastNl < 0 ? 0 : lastNl + 1 };
}

function makeText(cur: SrcCursor, raw: string, snap: PosSnapshot): XmlText {
  return {
    kind: CST_KIND.TEXT,
    span: cur.spanFrom(snap),
    rawSeps: [],
    data: raw,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Attributes
// ─────────────────────────────────────────────────────────────────────────────

function parseAttrs(cur: SrcCursor): readonly XmlAttr[] {
  const attrs: XmlAttr[] = [];
  while (!cur.eof && !matchesOneOf(cur, ">", "/>")) {
    skipSpaces(cur);
    if (matchesOneOf(cur, ">", "/>")) break;
    attrs.push(parseAttr(cur));
    skipSpaces(cur);
  }
  return attrs;
}

function parseAttr(cur: SrcCursor): XmlAttr {
  const start = cur.snapshot();
  const name = parseName(cur);
  if (!name) throw err(cur, "expected attribute name");
  skipSpaces(cur);
  if (!match(cur, "="))
    throw err(cur, `expected '=' after attribute name '${name}'`);
  cur.advance();
  skipSpaces(cur);
  const quote = cur.peek();
  if (quote !== 0x22 /* '"' */ && quote !== 0x27 /* "'" */) {
    throw err(
      cur,
      `expected quote for attribute value, got ${reprChar(quote)}`,
    );
  }
  cur.advance();
  const valueStart = cur.snapshot();
  cur.advanceWhile((c) => c !== quote);
  if (cur.eof)
    throw err(cur, "unterminated attribute value (missing closing quote)");
  const value = cur.text.slice(valueStart.pos, cur.pos);
  cur.advance(); // closing quote
  return { name, value, span: cur.spanFrom(start) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Text content
// ─────────────────────────────────────────────────────────────────────────────

function parseText(cur: SrcCursor): XmlText {
  const start = cur.snapshot();
  cur.advanceWhile((c) => c !== 0x3c /* '<' */);
  const data = cur.text.slice(start.pos, cur.pos);
  return { kind: CST_KIND.TEXT, span: cur.spanFrom(start), rawSeps: [], data };
}

// ─────────────────────────────────────────────────────────────────────────────
// Comment  <!-- ... -->
// ─────────────────────────────────────────────────────────────────────────────

function parseComment(cur: SrcCursor): XmlComment {
  const start = cur.snapshot();
  cur.advanceN(4); // '<!--'
  // Stop when we hit the first '-' of the closing '-->'
  cur.advanceWhile((c) => {
    if (c !== 0x2d) return true; // not a dash — keep going
    // Stop if this is the first '-' of '-->'
    return !(cur.peekN(1) === 0x2d && cur.peekN(2) === 0x3e);
  });
  if (cur.eof) throw err(cur, "unterminated XML comment (missing '-->')");
  // cur now points at the first '-' of '-->'
  const data = cur.text.slice(start.pos + 4, cur.pos);
  cur.advanceN(3); // '-->'
  return {
    kind: CST_KIND.COMMENT,
    span: cur.span(start.pos, cur.pos),
    rawSeps: [],
    data,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Processing instruction  <?target data?>
// ─────────────────────────────────────────────────────────────────────────────

function parsePi(cur: SrcCursor): XmlPi {
  const start = cur.snapshot();
  cur.advanceN(2); // '<?'
  const target = parseName(cur);
  if (!target) throw err(cur, "missing PI target");
  // Stop at the '?' of '?>'
  cur.advanceWhile((c) => c !== 0x3f /* '?' */);
  if (cur.eof)
    throw err(cur, "unterminated processing instruction (missing '?>')");
  // cur now points at '?'
  const data = cur.text.slice(start.pos + 2 + target.length, cur.pos);
  cur.advanceN(2); // '?>'
  return {
    kind: CST_KIND.PI,
    target,
    data,
    span: cur.span(start.pos, cur.pos),
    rawSeps: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// CDATA  <![CDATA[ ... ]]>
// ─────────────────────────────────────────────────────────────────────────────

function parseCdata(cur: SrcCursor): XmlCdata {
  const start = cur.snapshot();
  cur.advanceN(9); // '<![CDATA['
  cur.advanceWhile(
    (c) => !(c === 0x5d && cur.peekN(1) === 0x5d && cur.peekN(2) === 0x3e),
  );
  if (cur.eof) throw err(cur, "unterminated CDATA section (missing ']]>')");
  const data = cur.text.slice(start.pos + 9, cur.pos);
  cur.advanceN(3); // ']]>'
  return {
    kind: CST_KIND.CDATA,
    data,
    span: cur.span(start.pos, cur.pos),
    rawSeps: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Doctype (skip — not semantically meaningful for the narrative language)
// ─────────────────────────────────────────────────────────────────────────────

function parseDoctype(cur: SrcCursor): XmlComment {
  const start = cur.snapshot();
  cur.advanceN(2); // '<!'
  cur.advanceWhile((c) => c !== 0x3e /* '>' */);
  if (cur.eof) throw err(cur, "unterminated <! declaration");
  cur.advance();
  return {
    kind: CST_KIND.COMMENT,
    span: cur.span(start.pos, cur.pos),
    rawSeps: [],
    data: cur.text.slice(start.pos, cur.pos),
  };
}

function skipDoctype(cur: SrcCursor): void {
  cur.advanceN(2); // '<!'
  cur.advanceWhile((c) => c !== 0x3e);
  if (!cur.eof) cur.advance();
}

// ─────────────────────────────────────────────────────────────────────────────
// Name / identifier
// ─────────────────────────────────────────────────────────────────────────────

function parseName(cur: SrcCursor): string {
  const start = cur.snapshot();
  if (!cur.eof && NAME_START(cur.peek())) {
    cur.advance();
    cur.advanceWhile(NAME_CHAR);
  }
  return cur.text.slice(start.pos, cur.pos);
}

// ─────────────────────────────────────────────────────────────────────────────
// Misc helpers
// ─────────────────────────────────────────────────────────────────────────────

function match(cur: SrcCursor, s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (cur.peekN(i) !== charCode(s[i])) return false;
  }
  return true;
}

function matchesOneOf(cur: SrcCursor, ...chars: string[]): boolean {
  return chars.some((ch) => match(cur, ch));
}

function skipSpaces(cur: SrcCursor): void {
  cur.advanceWhile(WS);
}

function charCode(ch: string): number {
  return ch.charCodeAt(0);
}

function reprChar(c: number): string {
  if (c < 0) return "<EOF>";
  if (c === 0x0a) return "\\n";
  if (c === 0x0d) return "\\r";
  if (c === 0x09) return "\\t";
  if (c < 0x20 || c > 0x7e) return `0x${c.toString(16)}`;
  return `'${String.fromCharCode(c)}'`;
}
