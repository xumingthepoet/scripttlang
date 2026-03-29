/**
 * Tests for the XML CST parser.
 *
 * These tests verify that the parser:
 *   1. Parses XML source into a CST with correct node kinds
 *   2. Preserves top-level item order
 *   3. Tracks source spans (offset, line, column) accurately
 *   4. Handles edge cases: comments, PIs, CDATA, self-closing tags, whitespace
 *   5. Reports syntax errors with meaningful locations
 */

import { describe, expect, it } from "vitest";
import { parseXml } from "./index.js";
import {
  CST_KIND,
  isDocument,
  isElement,
  isText,
  isComment,
  isPi,
  isCdata,
} from "./cst.js";

type XmlElement = import("./cst.js").XmlElement;
type XmlText = import("./cst.js").XmlText;
type XmlComment = import("./cst.js").XmlComment;
type XmlPi = import("./cst.js").XmlPi;
type XmlCdata = import("./cst.js").XmlCdata;

// ─────────────────────────────────────────────────────────────────────────────
// Structural tests
// ─────────────────────────────────────────────────────────────────────────────

describe("parseXml — structural", () => {
  it("parses an empty document", () => {
    const doc = parseXml("");
    expect(doc.kind).toBe(CST_KIND.DOCUMENT);
    expect(doc.children).toHaveLength(0);
    expect(doc.sourceText).toBe("");
  });

  it("parses a single empty element", () => {
    const doc = parseXml("<module/>");
    expect(doc.children).toHaveLength(1);
    const el = doc.children[0] as XmlElement;
    expect(el.kind).toBe(CST_KIND.ELEMENT);
    expect(el.tag).toBe("module");
    expect(el.attrs).toHaveLength(0);
    expect(el.children).toHaveLength(0);
  });

  it("parses element with attributes", () => {
    const doc = parseXml(`<script name="main" id="42"/>`);
    const el = doc.children[0] as XmlElement;
    expect(el.tag).toBe("script");
    expect(el.attrs).toHaveLength(2);
    expect(el.attrs[0]!.name).toBe("name");
    expect(el.attrs[0]!.value).toBe("main");
    expect(el.attrs[1]!.name).toBe("id");
    expect(el.attrs[1]!.value).toBe("42");
  });

  it("parses element with single-quoted attributes", () => {
    const doc = parseXml(`<script name='main'/>`);
    const el = doc.children[0] as XmlElement;
    expect(el.attrs[0]!.name).toBe("name");
    expect(el.attrs[0]!.value).toBe("main");
  });

  it("parses nested elements", () => {
    const doc = parseXml("<outer><inner/></outer>");
    expect(doc.children).toHaveLength(1);
    const outer = doc.children[0] as XmlElement;
    expect(outer.tag).toBe("outer");
    expect(outer.children).toHaveLength(1);
    const inner = outer.children[0] as XmlElement;
    expect(inner.tag).toBe("inner");
  });

  it("parses element with text content", () => {
    const doc = parseXml("<p>Hello world</p>");
    const el = doc.children[0] as XmlElement;
    expect(el.children).toHaveLength(1);
    const text = el.children[0] as XmlText;
    expect(isText(text)).toBe(true);
    expect(text.data).toBe("Hello world");
  });

  it("parses element with mixed content (text + child elements)", () => {
    const doc = parseXml("<p>before <b>bold</b> after</p>");
    const el = doc.children[0] as XmlElement;
    expect(el.children).toHaveLength(3);
    expect(isText(el.children[0])).toBe(true);
    expect((el.children[0] as XmlText).data).toBe("before ");
    expect(isElement(el.children[1])).toBe(true);
    expect((el.children[1] as XmlElement).tag).toBe("b");
    expect(isText(el.children[2])).toBe(true);
    expect((el.children[2] as XmlText).data).toBe(" after");
  });

  it("preserves top-level item order", () => {
    const doc = parseXml("<module/><script/><compile-block/>");
    expect(doc.children).toHaveLength(3);
    expect((doc.children[0] as XmlElement).tag).toBe("module");
    expect((doc.children[1] as XmlElement).tag).toBe("script");
    expect((doc.children[2] as XmlElement).tag).toBe("compile-block");
  });

  it("preserves top-level order with mixed node kinds", () => {
    const doc = parseXml("<module/>text<!-- comment --><script/>");
    expect(doc.children).toHaveLength(4);
    expect(isElement(doc.children[0])).toBe(true);
    expect(isText(doc.children[1])).toBe(true);
    expect(isComment(doc.children[2])).toBe(true);
    expect(isElement(doc.children[3])).toBe(true);
  });

  it("parses a comment at top level", () => {
    const doc = parseXml("<!-- top-level comment -->");
    expect(doc.children).toHaveLength(1);
    expect(isComment(doc.children[0])).toBe(true);
    expect((doc.children[0] as XmlComment).data).toBe(" top-level comment ");
  });

  it("parses a comment inside an element", () => {
    const doc = parseXml("<root><!-- inner comment --><child/></root>");
    const root = doc.children[0] as XmlElement;
    expect(root.children).toHaveLength(2);
    expect(isComment(root.children[0])).toBe(true);
    expect(isElement(root.children[1])).toBe(true);
  });

  it("parses a processing instruction at top level", () => {
    const doc = parseXml("<?foo bar?>");
    expect(doc.children).toHaveLength(1);
    expect(isPi(doc.children[0])).toBe(true);
    const pi = doc.children[0] as XmlPi;
    expect(pi.target).toBe("foo");
    expect(pi.data).toBe(" bar");
  });

  it("parses a CDATA section", () => {
    const doc = parseXml("<code><![CDATA[if (x < 5) { return 42; }]]></code>");
    const root = doc.children[0] as XmlElement;
    expect(root.children).toHaveLength(1);
    expect(isCdata(root.children[0])).toBe(true);
    const cdata = root.children[0] as XmlCdata;
    expect(cdata.data).toBe("if (x < 5) { return 42; }");
  });

  it("parses element with whitespace-only text", () => {
    const doc = parseXml("<p>   \n  </p>");
    const el = doc.children[0] as XmlElement;
    expect(el.children).toHaveLength(1);
    expect(isText(el.children[0])).toBe(true);
    expect((el.children[0] as XmlText).data).toBe("   \n  ");
  });

  it("parses XML declaration", () => {
    const doc = parseXml('<?xml version="1.0" encoding="UTF-8"?><module/>');
    expect(doc.children).toHaveLength(1);
    expect(isElement(doc.children[0])).toBe(true);
  });

  it("parses element with empty attribute value", () => {
    const doc = parseXml('<script name=""/>');
    const el = doc.children[0] as XmlElement;
    expect(el.attrs[0]!.name).toBe("name");
    expect(el.attrs[0]!.value).toBe("");
  });

  it("handles attributes with spaces around '='", () => {
    const doc = parseXml('<script name = "main"/>');
    const el = doc.children[0] as XmlElement;
    expect(el.attrs[0]!.name).toBe("name");
    expect(el.attrs[0]!.value).toBe("main");
  });

  it("handles multiple attributes with whitespace", () => {
    const doc = parseXml(
      `<script\n      name  =  "main"\n      id    =  "s1"\n    />`,
    );
    const el = doc.children[0] as XmlElement;
    expect(el.attrs).toHaveLength(2);
    expect(el.attrs[0]!.name).toBe("name");
    expect(el.attrs[1]!.name).toBe("id");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Source span tests
// ─────────────────────────────────────────────────────────────────────────────

describe("parseXml — source spans", () => {
  it("assigns correct offsets to a self-closing element", () => {
    const src = "<module/>";
    const doc = parseXml(src);
    const el = doc.children[0] as XmlElement;
    expect(el.span.offsets.start).toBe(0);
    expect(el.span.offsets.end).toBe(9); // "<module/>" = 9 chars, indices 0-8
  });

  it("assigns correct offsets to a nested element", () => {
    const src = "<outer><inner/></outer>";
    const doc = parseXml(src);
    const outer = doc.children[0] as XmlElement;
    expect(outer.span.offsets.start).toBe(0);
    expect(outer.span.offsets.end).toBe(src.length);
    const inner = outer.children[0] as XmlElement;
    // "<outer>" = 7 chars (0-6), so inner starts at 7
    // "<inner/>" = 8 chars, so inner ends at 7+8=15
    expect(inner.span.offsets.start).toBe(7);
    expect(inner.span.offsets.end).toBe(15);
  });

  it("assigns correct line/col for a self-closing element", () => {
    const src = "<module/>";
    const doc = parseXml(src);
    const el = doc.children[0] as XmlElement;
    expect(el.span.start.line).toBe(1);
    expect(el.span.start.col).toBe(0);
    expect(el.span.end.line).toBe(1);
    // "<module/>" = 9 chars (indices 0-8), so end col = 9
    expect(el.span.end.col).toBe(9);
  });

  it("assigns correct line/col for an element spanning multiple lines", () => {
    const src = "<module\n  attr='v'\n/>";
    const doc = parseXml(src);
    const el = doc.children[0] as XmlElement;
    expect(el.span.start.line).toBe(1);
    expect(el.span.start.col).toBe(0);
    expect(el.span.end.line).toBe(3);
    // The closing /> ends at col 2 on line 3 (after "\n/>")
    expect(el.span.end.col).toBe(2);
  });

  it("assigns correct spans to top-level elements in order", () => {
    const src = "<a/><b/><c/>";
    const doc = parseXml(src);
    const [a, b, c] = doc.children as XmlElement[];
    // "<a/>" = 4 chars: indices 0-3, so span [0, 4)
    expect(a.span.offsets.start).toBe(0);
    expect(a.span.offsets.end).toBe(4);
    // "<b/>" = 4 chars: indices 4-7, so span [4, 8)
    expect(b.span.offsets.start).toBe(4);
    expect(b.span.offsets.end).toBe(8);
    // "<c/>" = 4 chars: indices 8-11, so span [8, 12)
    expect(c.span.offsets.start).toBe(8);
    expect(c.span.offsets.end).toBe(12);
  });

  it("assigns correct span to an attribute", () => {
    const src = '<module name="main"/>';
    const doc = parseXml(src);
    const el = doc.children[0] as XmlElement;
    const attr = el.attrs[0]!;
    // '<module ' = 8 chars, so attr starts at offset 8
    expect(attr.span.offsets.start).toBe(8);
    expect(attr.name).toBe("name");
    expect(attr.value).toBe("main");
  });

  it("assigns correct span to a text node", () => {
    const src = "<p>hello</p>";
    const doc = parseXml(src);
    const el = doc.children[0] as XmlElement;
    const text = el.children[0] as XmlText;
    // "<p>" = 3 chars (0-2), so text starts at 3
    expect(text.span.offsets.start).toBe(3);
    expect(text.span.offsets.end).toBe(8); // "hello" = 5 chars, 3+5=8
  });

  it("assigns correct span to a comment node", () => {
    // "<!-- hello -->" = 14 chars, indices 0-13, span [0, 14)
    const src = "<!-- hello -->";
    const doc = parseXml(src);
    const comment = doc.children[0] as XmlComment;
    expect(comment.span.offsets.start).toBe(0);
    expect(comment.span.offsets.end).toBe(14);
    expect(comment.span.start.line).toBe(1);
    expect(comment.span.start.col).toBe(0);
    expect(comment.span.end.line).toBe(1);
    expect(comment.span.end.col).toBe(14);
  });

  it("assigns correct span to a PI node", () => {
    // "<?foo bar?>" = 11 chars, indices 0-10, span [0, 11)
    const src = "<?foo bar?>";
    const doc = parseXml(src);
    const pi = doc.children[0] as XmlPi;
    expect(pi.span.offsets.start).toBe(0);
    expect(pi.span.offsets.end).toBe(11);
    expect(pi.target).toBe("foo");
  });

  it("assigns correct span to a CDATA node", () => {
    // "<![CDATA[x < 5]]>" = 17 chars, indices 0-16, span [0, 17)
    const src = "<![CDATA[x < 5]]>";
    const doc = parseXml(src);
    const cdata = doc.children[0] as XmlCdata;
    expect(cdata.span.offsets.start).toBe(0);
    expect(cdata.span.offsets.end).toBe(17);
    expect(cdata.data).toBe("x < 5");
  });
});

describe("parseXml — document spans", () => {
  it("assigns a full-document span covering the entire source", () => {
    const src = "  <module/>  ";
    const doc = parseXml(src);
    expect(doc.span.offsets.start).toBe(0);
    expect(doc.span.offsets.end).toBe(src.length);
  });

  it("assigns correct line/col start for multi-line document", () => {
    const src = "\n<module\n  name='x'\n/>\n";
    const doc = parseXml(src);
    expect(doc.span.start.line).toBe(1);
    expect(doc.span.start.col).toBe(0);
  });
});

describe("parseXml — narrative language elements", () => {
  it("parses a realistic narrative module structure", () => {
    const src = [
      '<module name="intro">',
      '<script name="start">',
      "<text>Welcome to the story.</text>",
      '<input bind="player_name" prompt="What is your name?"/>',
      "</script>",
      "</module>",
    ].join("\n");
    const doc = parseXml(src);
    expect(isDocument(doc)).toBe(true);
    expect(doc.children).toHaveLength(1);
    const mod = doc.children[0] as XmlElement;
    expect(mod.tag).toBe("module");
    expect(mod.attrs[0]!.name).toBe("name");
    expect(mod.attrs[0]!.value).toBe("intro");
    // Module has text (newline after open tag) + script + text (newline before close)
    expect(mod.children.length).toBeGreaterThanOrEqual(2);
    const script = mod.children.find(
      (c) => isElement(c) && (c as XmlElement).tag === "script",
    ) as XmlElement;
    expect(script).toBeDefined();
    expect(script.children.length).toBeGreaterThanOrEqual(2);
  });

  it("preserves source spans in realistic narrative structure", () => {
    // Source: <module name="intro"><text>Hello.</text></module>
    // Opening tag: "<module name=\"intro\">" = 21 chars, so <text> starts at 21
    const src = '<module name="intro"><text>Hello.</text></module>';
    const doc = parseXml(src);
    const mod = doc.children[0] as XmlElement;
    expect(mod.span.offsets.start).toBe(0);
    expect(mod.span.offsets.end).toBe(src.length);
    // First child of module is the <text> element
    const textEl = mod.children[0] as XmlElement;
    expect(textEl.tag).toBe("text");
    // Its child is the text "Hello."
    const text = textEl.children[0] as XmlText;
    expect(text.data).toBe("Hello.");
    // Opening tag is 21 chars (<module name="intro">), so <text> starts at 21
    expect(textEl.span.offsets.start).toBe(21);
    // "Hello." starts after <text> (6 chars): 21 + 6 = 27
    expect(text.span.offsets.start).toBe(27);
  });
});

describe("parseXml — error cases", () => {
  it("throws on unclosed element", () => {
    expect(() => parseXml("<module")).toThrow();
  });

  it("throws on mismatched closing tag", () => {
    expect(() => parseXml("<outer></inner>")).toThrow();
  });

  it("throws on unterminated attribute value", () => {
    expect(() => parseXml('<script name="unclosed>')).toThrow();
  });

  it("throws on unclosed comment", () => {
    expect(() => parseXml("<!-- unclosed")).toThrow();
  });

  it("throws on unclosed PI", () => {
    expect(() => parseXml("<?foo")).toThrow();
  });

  it("throws on unclosed CDATA", () => {
    expect(() => parseXml("<![CDATA[unclosed")).toThrow();
  });

  it("throws XmlSyntaxError with span info on mismatched tag", () => {
    try {
      parseXml("<outer></inner>");
    } catch (e) {
      const err = e as {
        message: string;
        span: { line: number; col: number; offset: number };
      };
      expect(err.message).toContain("mismatched");
      expect(typeof err.span.line).toBe("number");
      expect(typeof err.span.col).toBe("number");
      expect(typeof err.span.offset).toBe("number");
    }
  });

  it("keeps syntax messages concise for malformed element and attribute syntax", () => {
    expect(() => parseXml("<module")).toThrowError(
      "expected '>' after <module",
    );
    expect(() => parseXml("<tag a=1/>")).toThrowError(
      "expected quote for attribute value",
    );
  });
});

describe("parseXml — ordering guarantee", () => {
  it("document children are in source order for complex mixed content", () => {
    // Note: <?xml?> is consumed as XML prolog and does not appear in children.
    // Use a non-xml PI like <?foo?> to test PI ordering.
    const src = [
      "<?foo bar?>", // PI (not xml — kept in children)
      "<!-- top comment -->", // comment
      '<module name="a"/>', // element
      "text between", // text
      "<!-- another comment -->", // comment
      '<script name="s1"/>', // element
      "<compile-block>", // element
      "<text>inside compile</text>", // element
      "</compile-block>",
    ].join("\n");

    const doc = parseXml(src);
    expect(doc.children[0]!.kind).toBe(CST_KIND.PI);
    expect(doc.children[1]!.kind).toBe(CST_KIND.COMMENT);
    expect((doc.children[2] as XmlElement).tag).toBe("module");
    expect(doc.children[3]!.kind).toBe(CST_KIND.TEXT);
    expect(doc.children[4]!.kind).toBe(CST_KIND.COMMENT);
    expect((doc.children[5] as XmlElement).tag).toBe("script");
    expect((doc.children[6] as XmlElement).tag).toBe("compile-block");
  });
});
