/**
 * Tests for the CST → QAST lowering pass.
 *
 * Coverage:
 *   Positive:
 *     - File with module at top level
 *     - File with multiple top-level allowed elements
 *     - File with attr, temp, code, if, while, group, alias, import, require, use
 *     - Module with nested content (nested module, function, script)
 *     - Script with runtime elements
 *     - <code> element body text preserved
 *     - <if when="..."> attribute preserved
 *     - Empty file produces empty compile block
 *     - File with only XML comments/PIs produces empty compile block
 *     - Source spans are preserved from CST to QAST
 *     - Node IDs are sequential starting at 0
 *
 *   Negative:
 *     - <text> at file top → CompileError
 *     - <input> at file top → CompileError
 *     - <call> at file top → CompileError
 *     - <goto> at file top → CompileError
 *     - <return> at file top → CompileError
 *     - <end> at file top → CompileError
 *     - Bare text at file top → CompileError
 *     - Unknown element at file top → CompileError
 */

import { describe, expect, it } from "vitest";
import { parseXml } from "../parser/index.js";
import { lowerFile } from "./lower.js";
import { QAST_KIND, type QAst, type QModule } from "./types.js";

// Helper: get an attr value from any QAst node using a readable cast
function attr(node: QAst, name: string): unknown {
  return (node.attrs as ReadonlyMap<string, unknown>).get(name);
}

describe("lowerFile", () => {
  // ─────────────────────────────────────────────────────────────────────────
  // Positive cases
  // ─────────────────────────────────────────────────────────────────────────

  it("wraps a file with <module> in a file node with compile block", () => {
    const doc = parseXml(`<module name="Game"/>`);
    const qfile = lowerFile(doc);

    expect(qfile.kind).toBe(QAST_KIND.FILE);
    expect(qfile.head).toBe(QAST_KIND.FILE);
    expect(qfile.children.length).toBe(1);
    expect(qfile.children[0].kind).toBe(QAST_KIND.COMPILE_BLOCK);
    expect(qfile.children[0].children.length).toBe(1);
  });

  it("preserves the module name attribute in QAST attrs", () => {
    const doc = parseXml(`<module name="Game"/>`);
    const qfile = lowerFile(doc);
    const moduleNode = qfile.children[0].children[0] as QModule;

    expect(moduleNode.kind).toBe(QAST_KIND.MODULE);
    expect(attr(moduleNode, "name")).toBe("Game");
  });

  it("lowers multiple top-level elements into the compile block", () => {
    const doc = parseXml(
      `<module name="A"/><module name="B"/><attr name="x" mode="persist"/>`,
    );
    const qfile = lowerFile(doc);
    const items = qfile.children[0].children;

    expect(items.length).toBe(3);
    expect(items[0].kind).toBe(QAST_KIND.MODULE);
    expect(items[1].kind).toBe(QAST_KIND.MODULE);
    expect(items[2].kind).toBe(QAST_KIND.ATTR);
    expect(attr(items[2], "name")).toBe("x");
  });

  it("accepts <attr> at file top level", () => {
    const doc = parseXml(`<attr name="title" mode="persist" value="My Game"/>`);
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.ATTR);
    expect(attr(item, "name")).toBe("title");
    expect(attr(item, "mode")).toBe("persist");
    expect(attr(item, "value")).toBe("My Game");
  });

  it("accepts <temp> at file top level", () => {
    const doc = parseXml(`<temp name="counter" init="0"/>`);
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.TEMP);
    expect(attr(item, "name")).toBe("counter");
    expect(attr(item, "init")).toBe("0");
  });

  it("accepts <code> at file top level", () => {
    const doc = parseXml(`<code>let x = 42;</code>`);
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.CODE);
    expect(attr(item, "text")).toBe("let x = 42;");
  });

  it("accepts <if> with when attribute at file top level", () => {
    const doc = parseXml(`<if when="debug"><code>log("on")</code></if>`);
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.IF);
    expect(attr(item, "when")).toBe("debug");
    expect(item.children.length).toBe(1);
  });

  it("accepts <while> with when attribute at file top level", () => {
    const doc = parseXml(
      `<while when="count > 0"><code>count = count - 1</code></while>`,
    );
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.WHILE);
    expect(attr(item, "when")).toBe("count > 0");
  });

  it("accepts <group> at file top level", () => {
    const doc = parseXml(`<group><module name="G"/></group>`);
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.GROUP);
    expect(item.children.length).toBe(1);
    expect(item.children[0].kind).toBe(QAST_KIND.MODULE);
  });

  it("accepts <alias> at file top level", () => {
    const doc = parseXml(`<alias as="G" from="Game"/>`);
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.ALIAS);
    expect(attr(item, "as")).toBe("G");
    expect(attr(item, "from")).toBe("Game");
  });

  it("accepts <import> at file top level", () => {
    const doc = parseXml(`<import function="Utils.format" from="Utils"/>`);
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.IMPORT);
    expect(attr(item, "function")).toBe("Utils.format");
    expect(attr(item, "from")).toBe("Utils");
  });

  it("accepts <require> at file top level", () => {
    const doc = parseXml(`<require module="Macros"/>`);
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.REQUIRE);
    expect(attr(item, "module")).toBe("Macros");
  });

  it("accepts <use> at file top level", () => {
    const doc = parseXml(`<use module="MyMacros" opts="foo: 1"/>`);
    const qfile = lowerFile(doc);
    const item = qfile.children[0].children[0];

    expect(item.kind).toBe(QAST_KIND.USE);
    expect(attr(item, "module")).toBe("MyMacros");
    expect(attr(item, "opts")).toBe("foo: 1");
  });

  it("accepts <break> and <continue> at file top level", () => {
    const doc = parseXml(`<break/>`);
    const qfile = lowerFile(doc);
    expect(qfile.children[0].children[0].kind).toBe(QAST_KIND.BREAK);

    const doc2 = parseXml(`<continue/>`);
    const qfile2 = lowerFile(doc2);
    expect(qfile2.children[0].children[0].kind).toBe(QAST_KIND.CONTINUE);
  });

  it("produces an empty compile block for an empty file", () => {
    const doc = parseXml(``);
    const qfile = lowerFile(doc);

    expect(qfile.kind).toBe(QAST_KIND.FILE);
    expect(qfile.children[0].kind).toBe(QAST_KIND.COMPILE_BLOCK);
    expect(qfile.children[0].children.length).toBe(0);
  });

  it("produces an empty compile block for a file with only comments and PIs", () => {
    const doc = parseXml(`<!-- comment --><?my-pi data?><!DOCTYPE html>`);
    const qfile = lowerFile(doc);

    expect(qfile.children[0].kind).toBe(QAST_KIND.COMPILE_BLOCK);
    expect(qfile.children[0].children.length).toBe(0);
  });

  it("lowers a module with nested module, function, and script children", () => {
    const doc = parseXml(
      `<module name="Game">
         <module name="Inner"/>
         <function name="add" args="a, b"><code>a + b</code></function>
         <script name="start"><text>Hello</text></script>
       </module>`,
    );
    const qfile = lowerFile(doc);
    const outer = qfile.children[0].children[0];

    expect(outer.kind).toBe(QAST_KIND.MODULE);
    expect(outer.children.length).toBe(3);
    expect(outer.children[0].kind).toBe(QAST_KIND.MODULE);
    expect(outer.children[1].kind).toBe(QAST_KIND.FUNCTION);
    expect(outer.children[2].kind).toBe(QAST_KIND.SCRIPT);
  });

  it("preserves source spans from CST to QAST", () => {
    const src = `<module name="G"/>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);
    const moduleNode = qfile.children[0].children[0];

    // The module span should cover the full `<module name="G"/>` text
    expect(moduleNode.meta.span.offsets.start).toBe(0);
    expect(moduleNode.meta.span.offsets.end).toBe(src.length);
    expect(moduleNode.meta.span.start.line).toBe(1);
    expect(moduleNode.meta.span.start.col).toBe(0);
  });

  it("assigns sequential node IDs starting at 0 for the file", () => {
    const doc = parseXml(`<module name="A"/><module name="B"/>`);
    const qfile = lowerFile(doc);

    expect(qfile.id).toBe(0);
    // No whitespace text nodes are created (they are filtered out),
    // so IDs go: file(0) -> compileBlock(1) -> moduleA(2) -> moduleB(3)
    expect(qfile.children[0].id).toBe(1);
    expect(qfile.children[0].children[0].id).toBe(2);
    expect(qfile.children[0].children[1].id).toBe(3);
  });

  it("lowers <script> with runtime children inside a module", () => {
    // <script> is a module-level element, not a file-top element
    const doc = parseXml(
      `<module name="Game">
         <script name="main">
           <text>Welcome!</text>
           <input bind="name" prompt="Name:"/>
         </script>
       </module>`,
    );
    const qfile = lowerFile(doc);
    const scriptNode = qfile.children[0].children[0].children[0];

    expect(scriptNode.kind).toBe(QAST_KIND.SCRIPT);
    expect(scriptNode.children.length).toBe(2);
    expect(scriptNode.children[0].kind).toBe(QAST_KIND.TEXT);
    expect(scriptNode.children[1].kind).toBe(QAST_KIND.INPUT);
  });

  it("lowers <function> with a compile block body", () => {
    // <function> is a module-level element, not a file-top element
    const doc = parseXml(
      `<module name="Math">
         <function name="square" args="n"><code>n * n</code></function>
       </module>`,
    );
    const qfile = lowerFile(doc);
    const fnNode = qfile.children[0].children[0].children[0];

    expect(fnNode.kind).toBe(QAST_KIND.FUNCTION);
    expect(attr(fnNode, "name")).toBe("square");
    expect(attr(fnNode, "args")).toBe("n");
    expect(fnNode.children.length).toBe(1);
    expect(fnNode.children[0].kind).toBe(QAST_KIND.CODE);
  });

  it("accepts <compile_block> at file top level", () => {
    const doc = parseXml(`<compile_block><module name="X"/></compile_block>`);
    const qfile = lowerFile(doc);
    const cb = qfile.children[0].children[0];

    expect(cb.kind).toBe(QAST_KIND.COMPILE_BLOCK);
    expect(cb.children.length).toBe(1);
    expect(cb.children[0].kind).toBe(QAST_KIND.MODULE);
  });

  it("accepts hyphenated <compile-block> at file top level", () => {
    const doc = parseXml(`<compile-block><module name="Y"/></compile-block>`);
    const qfile = lowerFile(doc);
    const cb = qfile.children[0].children[0];

    expect(cb.kind).toBe(QAST_KIND.COMPILE_BLOCK);
    expect(cb.children.length).toBe(1);
  });

  it("accepts hyphenated <for-each> at file top level", () => {
    const doc = parseXml(
      `<for-each from="items" as="item"><code>item</code></for-each>`,
    );
    const qfile = lowerFile(doc);
    const fe = qfile.children[0].children[0];

    expect(fe.kind).toBe(QAST_KIND.FOR_EACH);
    expect(attr(fe, "from")).toBe("items");
    expect(attr(fe, "as")).toBe("item");
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Negative cases — runtime-only elements at file top level
  // ─────────────────────────────────────────────────────────────────────────

  it("rejects <text> at file top level", () => {
    expect(() => lowerFile(parseXml(`<text>Hello</text>`))).toThrow();
    try {
      lowerFile(parseXml(`<text>Hello</text>`));
    } catch (e: unknown) {
      const err = e as {
        message: string;
        span: { line: number; col: number; offset: number };
      };
      expect(err.message).toMatch("<text>");
      expect(err.span).toBeDefined();
      expect(typeof err.span.line).toBe("number");
      expect(typeof err.span.col).toBe("number");
      expect(typeof err.span.offset).toBe("number");
    }
  });

  it("rejects <input> at file top level", () => {
    expect(() => lowerFile(parseXml(`<input bind="n" prompt="?"/>`))).toThrow();
    try {
      lowerFile(parseXml(`<input bind="n" prompt="?"/>`));
    } catch (e: unknown) {
      const err = e as { message: string };
      expect(err.message).toMatch("<input>");
    }
  });

  it("rejects <call> at file top level", () => {
    expect(() => lowerFile(parseXml(`<call script="@A.b"/>`))).toThrow();
    try {
      lowerFile(parseXml(`<call script="@A.b"/>`));
    } catch (e: unknown) {
      const err = e as { message: string };
      expect(err.message).toMatch("<call>");
    }
  });

  it("rejects <goto> at file top level", () => {
    expect(() => lowerFile(parseXml(`<goto script="@A.b"/>`))).toThrow();
    try {
      lowerFile(parseXml(`<goto script="@A.b"/>`));
    } catch (e: unknown) {
      const err = e as { message: string };
      expect(err.message).toMatch("<goto>");
    }
  });

  it("rejects <return> at file top level", () => {
    expect(() => lowerFile(parseXml(`<return code="42"/>`))).toThrow();
    try {
      lowerFile(parseXml(`<return code="42"/>`));
    } catch (e: unknown) {
      const err = e as { message: string };
      expect(err.message).toMatch("<return>");
    }
  });

  it("rejects <end> at file top level", () => {
    expect(() => lowerFile(parseXml(`<end/>`))).toThrow();
    try {
      lowerFile(parseXml(`<end/>`));
    } catch (e: unknown) {
      const err = e as { message: string };
      expect(err.message).toMatch("<end>");
    }
  });

  it("rejects bare text at file top level", () => {
    const doc = parseXml(`Hello world`);
    expect(() => lowerFile(doc)).toThrow();
    try {
      lowerFile(doc);
    } catch (e: unknown) {
      const err = e as { message: string };
      expect(err.message).toMatch("bare text");
    }
  });

  it("rejects unknown element at file top level with tag name and exact span", () => {
    const src = `<foobar/>`;
    const doc = parseXml(src);
    expect(() => lowerFile(doc)).toThrow();
    try {
      lowerFile(doc);
    } catch (e: unknown) {
      const err = e as {
        message: string;
        span: { line: number; col: number; offset: number };
      };
      expect(err.message).toMatch("<foobar>");
      // Exact span fields must be present and correct for precise diagnostics
      expect(err.span).toBeDefined();
      expect(typeof err.span.line).toBe("number");
      expect(typeof err.span.col).toBe("number");
      expect(typeof err.span.offset).toBe("number");
      // <foobar/> starts at line 1, col 0, offset 0
      expect(err.span.line).toBe(1);
      expect(err.span.col).toBe(0);
      expect(err.span.offset).toBe(0);
    }
  });

  it("rejects unknown element inside module with tag name and exact span", () => {
    // Unknown element nested inside a module body also reports precise location
    const src = `<module name="M"><badtag/></module>`;
    const doc = parseXml(src);
    expect(() => lowerFile(doc)).toThrow();
    try {
      lowerFile(doc);
    } catch (e: unknown) {
      const err = e as {
        message: string;
        span: { line: number; col: number; offset: number };
      };
      expect(err.message).toMatch("<badtag>");
      expect(err.span).toBeDefined();
      expect(typeof err.span.line).toBe("number");
      expect(typeof err.span.col).toBe("number");
      expect(typeof err.span.offset).toBe("number");
      // <badtag/> is on line 1, col 17 (after <module name="M">)
      expect(err.span.line).toBe(1);
      expect(err.span.col).toBe(17);
      expect(err.span.offset).toBe(17);
    }
  });

  it("rejects unknown element inside script with tag name and exact span", () => {
    // Unknown element inside a script body also reports precise location
    // Wrap in module>compile_block since script is runtime-only at file top
    const src = `<module name="M"><script name="S"><unknown_node/></script></module>`;
    const doc = parseXml(src);
    expect(() => lowerFile(doc)).toThrow();
    try {
      lowerFile(doc);
    } catch (e: unknown) {
      const err = e as {
        message: string;
        span: { line: number; col: number; offset: number };
      };
      expect(err.message).toMatch("<unknown_node>");
      expect(err.span).toBeDefined();
      expect(typeof err.span.line).toBe("number");
      expect(typeof err.span.col).toBe("number");
      expect(typeof err.span.offset).toBe("number");
      // <unknown_node/> is on line 1, col 34 (after <module name="M"><script name="S">)
      expect(err.span.line).toBe(1);
      expect(err.span.col).toBe(34);
      expect(err.span.offset).toBe(34);
    }
  });

  it("rejects unknown element at multi-line position with exact span", () => {
    // Verify span tracks correct position across lines
    const src = `\n\n  <notanode/>`;
    const doc = parseXml(src);
    expect(() => lowerFile(doc)).toThrow();
    try {
      lowerFile(doc);
    } catch (e: unknown) {
      const err = e as {
        message: string;
        span: { line: number; col: number; offset: number };
      };
      expect(err.message).toMatch("<notanode>");
      // After two newlines + two spaces: line 3, col 2, offset 5
      expect(err.span.line).toBe(3);
      expect(err.span.col).toBe(2);
      expect(err.span.offset).toBe(4);
    }
  });

  it("error span references correct source line and column", () => {
    const src = `\n<text>nope</text>`;
    const doc = parseXml(src);
    try {
      lowerFile(doc);
      expect.fail("expected error to be thrown");
    } catch (e: unknown) {
      const err = e as { span: { line: number; col: number; offset: number } };
      expect(err.span.line).toBe(2); // line 2 because of leading newline
      expect(err.span.col).toBe(0);
      expect(err.span.offset).toBe(1); // offset 1 after the newline
    }
  });
});

/**
 * Task 3 — Canonical QAST shape tests.
 *
 * Verifies that every QAST node produced by the lowering pass has the
 * canonical shape: id, kind, head, attrs, children, meta.
 *
 * This is a structural test: we walk the tree and assert that every node
 * conforms to the QAstBase interface regardless of its specific kind.
 */
describe("canonical QAST shape", () => {
  // Helper: assert a node has all five canonical fields
  function assertCanonicalShape(node: QAst): void {
    expect(typeof node.id).toBe("number");
    expect(typeof node.kind).toBe("string");
    expect(typeof node.head).toBe("string");
    expect(node.attrs).toBeInstanceOf(Map);
    expect(Array.isArray(node.children)).toBe(true);
    expect(node.meta).toBeDefined();
    expect(node.meta.span).toBeDefined();
    expect(typeof node.meta.span.start).toBe("object");
    expect(typeof node.meta.span.end).toBe("object");
    expect(typeof node.meta.span.offsets).toBe("object");
  }

  // Walk every node in a tree and assert canonical shape
  function walkAllNodes(node: QAst): void {
    assertCanonicalShape(node);
    for (const child of node.children) {
      walkAllNodes(child);
    }
  }

  it("QFile has canonical shape", () => {
    const doc = parseXml(`<module name="Game"/>`);
    const qfile = lowerFile(doc);
    assertCanonicalShape(qfile);
    // QFile.children is [compileBlock] — check the compile block too
    assertCanonicalShape(qfile.children[0]);
  });

  it("QCompileBlock has canonical shape", () => {
    const doc = parseXml(`<code>x = 1</code>`);
    const qfile = lowerFile(doc);
    const cb = qfile.children[0];
    assertCanonicalShape(cb);
  });

  it("QModule has canonical shape", () => {
    const doc = parseXml(
      `<module name="Game"><script name="main"><text>hi</text></script></module>`,
    );
    const qfile = lowerFile(doc);
    const mod = qfile.children[0].children[0];
    assertCanonicalShape(mod);
    expect(mod.kind).toBe(QAST_KIND.MODULE);
    expect(mod.head).toBe(QAST_KIND.MODULE);
  });

  it("QScript has canonical shape", () => {
    const doc = parseXml(
      `<module name="G"><script name="main"><text>hi</text></script></module>`,
    );
    const qfile = lowerFile(doc);
    const script = qfile.children[0].children[0].children[0];
    assertCanonicalShape(script);
    expect(script.kind).toBe(QAST_KIND.SCRIPT);
    expect(script.head).toBe(QAST_KIND.SCRIPT);
  });

  it("QFunction has canonical shape", () => {
    const doc = parseXml(
      `<module name="M"><function name="f" args="x"><code>x</code></function></module>`,
    );
    const qfile = lowerFile(doc);
    const fn = qfile.children[0].children[0].children[0];
    assertCanonicalShape(fn);
    expect(fn.kind).toBe(QAST_KIND.FUNCTION);
    expect(fn.head).toBe(QAST_KIND.FUNCTION);
  });

  it("QMacro has canonical shape", () => {
    const doc = parseXml(
      `<module name="M"><macro name="m"><code>quote{ 1 }</code></macro></module>`,
    );
    const qfile = lowerFile(doc);
    const mac = qfile.children[0].children[0].children[0];
    assertCanonicalShape(mac);
    expect(mac.kind).toBe(QAST_KIND.MACRO);
    expect(mac.head).toBe(QAST_KIND.MACRO);
  });

  it("QAttr has canonical shape", () => {
    const doc = parseXml(`<attr name="title" mode="persist" value="My Game"/>`);
    const qfile = lowerFile(doc);
    const attrNode = qfile.children[0].children[0];
    assertCanonicalShape(attrNode);
    expect(attrNode.kind).toBe(QAST_KIND.ATTR);
    expect(attrNode.head).toBe(QAST_KIND.ATTR);
  });

  it("QVar has canonical shape", () => {
    const doc = parseXml(`<module name="M"><var name="score"/></module>`);
    const qfile = lowerFile(doc);
    const v = qfile.children[0].children[0].children[0];
    assertCanonicalShape(v);
    expect(v.kind).toBe(QAST_KIND.VAR);
    expect(v.head).toBe(QAST_KIND.VAR);
  });

  it("QTemp has canonical shape", () => {
    const doc = parseXml(`<temp name="counter" init="0"/>`);
    const qfile = lowerFile(doc);
    const t = qfile.children[0].children[0];
    assertCanonicalShape(t);
    expect(t.kind).toBe(QAST_KIND.TEMP);
    expect(t.head).toBe(QAST_KIND.TEMP);
  });

  it("QIf has canonical shape", () => {
    const doc = parseXml(`<if when="debug"><code>log(1)</code></if>`);
    const qfile = lowerFile(doc);
    const iff = qfile.children[0].children[0];
    assertCanonicalShape(iff);
    expect(iff.kind).toBe(QAST_KIND.IF);
    expect(iff.head).toBe(QAST_KIND.IF);
  });

  it("QWhile has canonical shape", () => {
    const doc = parseXml(`<while when="n > 0"><code>n = n - 1</code></while>`);
    const qfile = lowerFile(doc);
    const w = qfile.children[0].children[0];
    assertCanonicalShape(w);
    expect(w.kind).toBe(QAST_KIND.WHILE);
    expect(w.head).toBe(QAST_KIND.WHILE);
  });

  it("QForEach has canonical shape", () => {
    const doc = parseXml(
      `<for-each from="items" as="item"><code>item</code></for-each>`,
    );
    const qfile = lowerFile(doc);
    const fe = qfile.children[0].children[0];
    assertCanonicalShape(fe);
    expect(fe.kind).toBe(QAST_KIND.FOR_EACH);
    expect(fe.head).toBe(QAST_KIND.FOR_EACH);
  });

  it("QBreak has canonical shape", () => {
    const doc = parseXml(
      `<module name="M"><script name="s"><while when="true"><break/></while></script></module>`,
    );
    const qfile = lowerFile(doc);
    const brk =
      qfile.children[0].children[0].children[0].children[0].children[0];
    assertCanonicalShape(brk);
    expect(brk.kind).toBe(QAST_KIND.BREAK);
    expect(brk.head).toBe(QAST_KIND.BREAK);
  });

  it("QContinue has canonical shape", () => {
    const doc = parseXml(
      `<module name="M"><script name="s"><while when="true"><continue/></while></script></module>`,
    );
    const qfile = lowerFile(doc);
    const cont =
      qfile.children[0].children[0].children[0].children[0].children[0];
    assertCanonicalShape(cont);
    expect(cont.kind).toBe(QAST_KIND.CONTINUE);
    expect(cont.head).toBe(QAST_KIND.CONTINUE);
  });

  it("QGroup has canonical shape", () => {
    const doc = parseXml(`<group><module name="G"/></group>`);
    const qfile = lowerFile(doc);
    const grp = qfile.children[0].children[0];
    assertCanonicalShape(grp);
    expect(grp.kind).toBe(QAST_KIND.GROUP);
    expect(grp.head).toBe(QAST_KIND.GROUP);
  });

  it("QText (from bare text inside script) has canonical shape", () => {
    const doc = parseXml(
      `<module name="G"><script name="s"><text>Hello</text></script></module>`,
    );
    const qfile = lowerFile(doc);
    const txt = qfile.children[0].children[0].children[0].children[0];
    assertCanonicalShape(txt);
    expect(txt.kind).toBe(QAST_KIND.TEXT);
    expect(txt.head).toBe(QAST_KIND.TEXT);
  });

  it("QText (from bare text in element body) has canonical shape", () => {
    // Whitespace-only text is filtered; non-whitespace text creates QText
    const doc = parseXml(
      `<module name="G"><script name="s"><text>line 1\nline 2</text></script></module>`,
    );
    const qfile = lowerFile(doc);
    const txt = qfile.children[0].children[0].children[0].children[0];
    assertCanonicalShape(txt);
    expect(txt.kind).toBe(QAST_KIND.TEXT);
  });

  it("QInput has canonical shape", () => {
    const doc = parseXml(
      `<module name="G"><script name="s"><input bind="n" prompt="?"/></script></module>`,
    );
    const qfile = lowerFile(doc);
    const inp = qfile.children[0].children[0].children[0].children[0];
    assertCanonicalShape(inp);
    expect(inp.kind).toBe(QAST_KIND.INPUT);
    expect(inp.head).toBe(QAST_KIND.INPUT);
  });

  it("QCall has canonical shape", () => {
    const doc = parseXml(
      `<module name="G"><script name="s"><call script="@G.other"/></script></module>`,
    );
    const qfile = lowerFile(doc);
    const call = qfile.children[0].children[0].children[0].children[0];
    assertCanonicalShape(call);
    expect(call.kind).toBe(QAST_KIND.CALL);
    expect(call.head).toBe(QAST_KIND.CALL);
  });

  it("QGoto has canonical shape", () => {
    const doc = parseXml(
      `<module name="G"><script name="s"><goto script="@G.next"/></script></module>`,
    );
    const qfile = lowerFile(doc);
    const gto = qfile.children[0].children[0].children[0].children[0];
    assertCanonicalShape(gto);
    expect(gto.kind).toBe(QAST_KIND.GOTO);
    expect(gto.head).toBe(QAST_KIND.GOTO);
  });

  it("QReturn has canonical shape", () => {
    const doc = parseXml(
      `<module name="G"><script name="s"><return code="42"/></script></module>`,
    );
    const qfile = lowerFile(doc);
    const ret = qfile.children[0].children[0].children[0].children[0];
    assertCanonicalShape(ret);
    expect(ret.kind).toBe(QAST_KIND.RETURN);
    expect(ret.head).toBe(QAST_KIND.RETURN);
  });

  it("QEnd has canonical shape", () => {
    const doc = parseXml(
      `<module name="G"><script name="s"><end/></script></module>`,
    );
    const qfile = lowerFile(doc);
    const end = qfile.children[0].children[0].children[0].children[0];
    assertCanonicalShape(end);
    expect(end.kind).toBe(QAST_KIND.END);
    expect(end.head).toBe(QAST_KIND.END);
  });

  it("QAlias has canonical shape", () => {
    const doc = parseXml(`<alias as="G" from="Game"/>`);
    const qfile = lowerFile(doc);
    const al = qfile.children[0].children[0];
    assertCanonicalShape(al);
    expect(al.kind).toBe(QAST_KIND.ALIAS);
    expect(al.head).toBe(QAST_KIND.ALIAS);
  });

  it("QImport has canonical shape", () => {
    const doc = parseXml(`<import function="format" from="Utils"/>`);
    const qfile = lowerFile(doc);
    const imp = qfile.children[0].children[0];
    assertCanonicalShape(imp);
    expect(imp.kind).toBe(QAST_KIND.IMPORT);
    expect(imp.head).toBe(QAST_KIND.IMPORT);
  });

  it("QRequire has canonical shape", () => {
    const doc = parseXml(`<require module="Macros"/>`);
    const qfile = lowerFile(doc);
    const req = qfile.children[0].children[0];
    assertCanonicalShape(req);
    expect(req.kind).toBe(QAST_KIND.REQUIRE);
    expect(req.head).toBe(QAST_KIND.REQUIRE);
  });

  it("QUse has canonical shape", () => {
    const doc = parseXml(`<use module="MyMacros" opts="foo: 1"/>`);
    const qfile = lowerFile(doc);
    const use = qfile.children[0].children[0];
    assertCanonicalShape(use);
    expect(use.kind).toBe(QAST_KIND.USE);
    expect(use.head).toBe(QAST_KIND.USE);
  });

  it("QCode has canonical shape", () => {
    const doc = parseXml(`<code>let x = 42;</code>`);
    const qfile = lowerFile(doc);
    const code = qfile.children[0].children[0];
    assertCanonicalShape(code);
    expect(code.kind).toBe(QAST_KIND.CODE);
    expect(code.head).toBe(QAST_KIND.CODE);
  });

  it("walkAllNodes finds canonical shape on every node in a complex tree", () => {
    const doc = parseXml(`<module name="Game">
      <attr name="v" mode="persist" value="1"/>
      <function name="add" args="a,b"><code>a + b</code></function>
      <macro name="m"><code>quote{ 1 }</code></macro>
      <script name="main">
        <text>Hello</text>
        <input bind="n" prompt="?"/>
        <if when="debug"><code>log(1)</code></if>
        <while when="running"><code>step()</code></while>
        <goto script="@G.next"/>
        <return code="0"/>
        <end/>
      </script>
    </module>`);
    const qfile = lowerFile(doc);
    // This will walk every node in the tree and assert canonical shape
    expect(() => walkAllNodes(qfile)).not.toThrow();
  });

  it("every node in a deeply nested tree has canonical shape", () => {
    const doc = parseXml(`<module name="Outer">
      <module name="Inner">
        <function name="f"><code>1</code></function>
        <script name="s"><text>x</text></script>
      </module>
    </module>`);
    const qfile = lowerFile(doc);
    expect(() => walkAllNodes(qfile)).not.toThrow();
  });

  it("kind and head are identical for all standard node types", () => {
    const src = `<module name="M">
      <attr name="a" mode="persist" value="1"/>
      <var name="v"/>
      <temp name="t"/>
      <function name="f"><code>1</code></function>
      <macro name="m"><code>1</code></macro>
      <script name="s"><text>x</text></script>
      <code>1</code>
      <alias as="X" from="Y"/>
      <import function="f" from="M"/>
      <require module="M"/>
      <use module="M"/>
      <compile_block/>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);
    // Collect every node and verify head === kind
    const collectNodes = (n: QAst): QAst[] => [
      n,
      ...n.children.flatMap(collectNodes),
    ];
    const allNodes = collectNodes(qfile);
    for (const node of allNodes) {
      expect(node.head).toBe(node.kind);
    }
  });

  it("attrs is a frozen ReadonlyMap for every node kind", () => {
    const src = `<module name="M">
      <attr name="a" mode="persist" value="1"/>
      <function name="f" args="x"><code>x</code></function>
      <script name="s"><input bind="x" prompt="?"/></script>
      <alias as="A" from="B"/>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);
    const collectNodes = (n: QAst): QAst[] => [
      n,
      ...n.children.flatMap(collectNodes),
    ];
    const allNodes = collectNodes(qfile);
    for (const node of allNodes) {
      expect(Object.isFrozen(node.attrs)).toBe(true);
    }
  });

  it("children is an immutable array for every node kind", () => {
    const src = `<module name="M"><script name="s"><text>x</text></script></module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);
    const collectNodes = (n: QAst): QAst[] => [
      n,
      ...n.children.flatMap(collectNodes),
    ];
    const allNodes = collectNodes(qfile);
    for (const node of allNodes) {
      expect(Array.isArray(node.children)).toBe(true);
      expect(Object.isFrozen(node.children)).toBe(true);
    }
  });

  it("meta.span contains offsets, start, and end views", () => {
    const doc = parseXml(`<module name="M"/>`);
    const qfile = lowerFile(doc);
    const collectNodes = (n: QAst): QAst[] => [
      n,
      ...n.children.flatMap(collectNodes),
    ];
    const allNodes = collectNodes(qfile);
    for (const node of allNodes) {
      expect(typeof node.meta.span.offsets.start).toBe("number");
      expect(typeof node.meta.span.offsets.end).toBe("number");
      expect(typeof node.meta.span.start.line).toBe("number");
      expect(typeof node.meta.span.start.col).toBe("number");
      expect(typeof node.meta.span.end.line).toBe("number");
      expect(typeof node.meta.span.end.col).toBe("number");
    }
  });
});

/**
 * Task 21 — Mixed file fixture lowering.
 *
 * Verifies that a single source file containing ALL allowed file-top elements
 * (module, attr, temp, code, if, while, break, continue, group, alias,
 * import, require, use) is correctly lowered into canonical QAST with a
 * file-level compile block wrapping the items in source order.
 */
describe("Task 21: mixed file fixture lowering", () => {
  it("lowers a mixed file fixture with all allowed file-top elements", () => {
    // This fixture exercises every allowed file-top element in one pass.
    const src = `<alias as="G" from="Game"/>
<import function="format" from="Utils"/>
<require module="Macros"/>
<use module="MyMacros" opts="foo: 1"/>
<attr name="title" mode="persist" value="My Game"/>
<temp name="counter" init="0"/>
<code>let x = 1;</code>
<if when="debug"><code>log("on")</code></if>
<while when="running"><code>step()</code></while>
<for_each from="items" as="item"><code>item</code></for_each>
<group><module name="G"/></group>
<module name="Game"/>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    // File-level structure: file → compile_block → items
    expect(qfile.kind).toBe(QAST_KIND.FILE);
    expect(qfile.children.length).toBe(1);
    expect(qfile.children[0].kind).toBe(QAST_KIND.COMPILE_BLOCK);

    const items = qfile.children[0].children;
    // 12 items in source order
    expect(items.length).toBe(12);

    // Verify each kind appears in source order
    expect(items[0].kind).toBe(QAST_KIND.ALIAS);
    expect(attr(items[0], "as")).toBe("G");
    expect(attr(items[0], "from")).toBe("Game");

    expect(items[1].kind).toBe(QAST_KIND.IMPORT);
    expect(attr(items[1], "function")).toBe("format");
    expect(attr(items[1], "from")).toBe("Utils");

    expect(items[2].kind).toBe(QAST_KIND.REQUIRE);
    expect(attr(items[2], "module")).toBe("Macros");

    expect(items[3].kind).toBe(QAST_KIND.USE);
    expect(attr(items[3], "module")).toBe("MyMacros");
    expect(attr(items[3], "opts")).toBe("foo: 1");

    expect(items[4].kind).toBe(QAST_KIND.ATTR);
    expect(attr(items[4], "name")).toBe("title");
    expect(attr(items[4], "mode")).toBe("persist");
    expect(attr(items[4], "value")).toBe("My Game");

    expect(items[5].kind).toBe(QAST_KIND.TEMP);
    expect(attr(items[5], "name")).toBe("counter");
    expect(attr(items[5], "init")).toBe("0");

    expect(items[6].kind).toBe(QAST_KIND.CODE);
    expect(attr(items[6], "text")).toBe("let x = 1;");

    expect(items[7].kind).toBe(QAST_KIND.IF);
    expect(attr(items[7], "when")).toBe("debug");
    expect(items[7].children.length).toBe(1);
    expect(items[7].children[0].kind).toBe(QAST_KIND.CODE);

    expect(items[8].kind).toBe(QAST_KIND.WHILE);
    expect(attr(items[8], "when")).toBe("running");
    expect(items[8].children.length).toBe(1);
    expect(items[8].children[0].kind).toBe(QAST_KIND.CODE);

    expect(items[9].kind).toBe(QAST_KIND.FOR_EACH);
    expect(attr(items[9], "from")).toBe("items");
    expect(attr(items[9], "as")).toBe("item");
    expect(items[9].children.length).toBe(1);
    expect(items[9].children[0].kind).toBe(QAST_KIND.CODE);

    expect(items[10].kind).toBe(QAST_KIND.GROUP);
    expect(items[10].children.length).toBe(1);
    expect(items[10].children[0].kind).toBe(QAST_KIND.MODULE);

    expect(items[11].kind).toBe(QAST_KIND.MODULE);
    expect(attr(items[11], "name")).toBe("Game");
  });

  it("preserves source order for mixed file elements", () => {
    // Verifies that a file with interleaved elements preserves exact order.
    const src = `<attr name="a" mode="persist" value="1"/>
<code>x = 1;</code>
<alias as="G" from="Game"/>
<code>x = 2;</code>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);
    const items = qfile.children[0].children;

    expect(items.length).toBe(4);
    expect(items[0].kind).toBe(QAST_KIND.ATTR);
    expect(items[1].kind).toBe(QAST_KIND.CODE);
    expect(items[2].kind).toBe(QAST_KIND.ALIAS);
    expect(items[3].kind).toBe(QAST_KIND.CODE);
  });

  it("mixed file with module containing mixed body is lowered correctly", () => {
    // A file-level module whose body contains multiple element types
    const src = `<module name="Game">
  <attr name="v" mode="persist" value="1"/>
  <var name="score"/>
  <temp name="t" init="0"/>
  <function name="add" args="a,b"><code>a + b</code></function>
  <macro name="m"><code>quote{ 1 }</code></macro>
  <script name="main">
    <text>Hello</text>
    <input bind="name" prompt="Name:"/>
    <if when="debug"><code>log("on")</code></if>
    <while when="running"><code>step()</code></while>
    <for_each from="xs" as="x"><code>x</code></for_each>
    <group><text>grouped</text></group>
  </script>
</module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const mod = qfile.children[0].children[0];
    expect(mod.kind).toBe(QAST_KIND.MODULE);
    expect(mod.children.length).toBe(6); // attr, var, temp, function, macro, script

    // Script children: text, input, if, while, for_each, group
    const script = mod.children[5];
    expect(script.kind).toBe(QAST_KIND.SCRIPT);
    expect(script.children.length).toBe(6);
    expect(script.children[0].kind).toBe(QAST_KIND.TEXT);
    expect(script.children[1].kind).toBe(QAST_KIND.INPUT);
    expect(script.children[2].kind).toBe(QAST_KIND.IF);
    expect(script.children[3].kind).toBe(QAST_KIND.WHILE);
    expect(script.children[4].kind).toBe(QAST_KIND.FOR_EACH);
    expect(script.children[5].kind).toBe(QAST_KIND.GROUP);
  });

  it("all nodes in mixed fixture have canonical shape", () => {
    const src = `<alias as="G" from="Game"/>
<import function="f" from="M"/>
<require module="Macros"/>
<use module="MyMacros"/>
<attr name="a" mode="persist" value="1"/>
<temp name="t"/>
<code>x = 1;</code>
<if when="x"><code>x</code></if>
<while when="true"><code>x</code></while>
<for_each from="xs" as="x"><code>x</code></for_each>
<group><code>x</code></group>
<module name="M"/>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    function assertCanonicalShape(node: QAst): void {
      expect(typeof node.id).toBe("number");
      expect(typeof node.kind).toBe("string");
      expect(typeof node.head).toBe("string");
      expect(node.attrs).toBeInstanceOf(Map);
      expect(Array.isArray(node.children)).toBe(true);
      expect(Object.isFrozen(node.children)).toBe(true);
      expect(node.meta.span).toBeDefined();
    }

    function walkAllNodes(node: QAst): void {
      assertCanonicalShape(node);
      for (const child of node.children) {
        walkAllNodes(child);
      }
    }

    expect(() => walkAllNodes(qfile)).not.toThrow();
  });

  it("nested mixed fixture: outer module + inner module with all element types", () => {
    const src = `<module name="Outer">
  <alias as="G" from="Game"/>
  <attr name="v" mode="persist" value="1"/>
  <temp name="outer_t" init="0"/>
  <code>x = 1;</code>
  <module name="Inner">
    <alias as="H" from="Helper"/>
    <import function="help" from="Helpers"/>
    <require module="InnerMacros"/>
    <use module="InnerMacros"/>
    <attr name="inner_v" mode="persist" value="2"/>
    <temp name="inner_t" init="0"/>
    <code>y = 2;</code>
    <if when="y"><code>y</code></if>
    <while when="y"><code>y = y - 1</code></while>
    <for_each from="zs" as="z"><code>z</code></for_each>
    <group><code>z</code></group>
    <function name="inner_f" args="a,b"><code>a + b</code></function>
    <macro name="inner_m"><code>quote{ 1 }</code></macro>
    <var name="inner_var"/>
    <script name="inner_s"><text>inner</text></script>
  </module>
  <function name="outer_f"><code>1</code></function>
  <script name="outer_s"><text>outer</text></script>
</module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const outer = qfile.children[0].children[0];
    expect(outer.kind).toBe(QAST_KIND.MODULE);
    expect(attr(outer, "name")).toBe("Outer");
    // outer children: alias, attr, temp, code, inner module, function, script = 7
    expect(outer.children.length).toBe(7);

    const inner = outer.children[4];
    expect(inner.kind).toBe(QAST_KIND.MODULE);
    expect(attr(inner, "name")).toBe("Inner");
    // inner children: alias, import, require, use, attr, temp, code, if, while, for_each, group, function, macro, var, script = 15
    expect(inner.children.length).toBe(15);

    const innerScript = inner.children[14];
    expect(innerScript.kind).toBe(QAST_KIND.SCRIPT);
    expect(innerScript.children.length).toBe(1);
    expect(innerScript.children[0].kind).toBe(QAST_KIND.TEXT);
  });
});

/**
 * Task 24 — Quote/unquote lowering.
 *
 * Verifies that <quote> and <unquote> XML elements are correctly lowered
 * into QQuote and QUnquote QAST nodes with proper canonical shape.
 */
describe("Task 24: quote/unquote lowering", () => {
  it("lowers <quote> at file top level", () => {
    const doc = parseXml(`<quote><module name="M"/></quote>`);
    const qfile = lowerFile(doc);
    const items = qfile.children[0].children;
    expect(items.length).toBe(1);
    const q = items[0];
    expect(q.kind).toBe(QAST_KIND.QUOTE);
    expect(q.head).toBe(QAST_KIND.QUOTE);
  });

  it("rejects <unquote> at file top level (outside quote)", () => {
    const doc = parseXml(`<unquote code="1 + 1"/>`);
    expect(() => lowerFile(doc)).toThrow(
      `<unquote> is not allowed at file top level`,
    );
  });

  it("rejects unquote inside a function body (outside quote)", () => {
    const doc = parseXml(
      `<module name="M"><function name="f"><unquote code="x"/></function></module>`,
    );
    expect(() => lowerFile(doc)).toThrow(
      `<unquote> is only valid inside a <quote>`,
    );
  });

  it("rejects unquote inside a module body (outside quote)", () => {
    const doc = parseXml(`<module name="M"><unquote code="x"/></module>`);
    expect(() => lowerFile(doc)).toThrow(
      `<unquote> is only valid inside a <quote>`,
    );
  });

  it("quote stores children as QAST children", () => {
    const doc = parseXml(`<quote><text>hello</text><code>x</code></quote>`);
    const qfile = lowerFile(doc);
    const q = qfile.children[0].children[0];
    expect(q.kind).toBe(QAST_KIND.QUOTE);
    expect(q.children.length).toBe(2);
    expect(q.children[0].kind).toBe(QAST_KIND.TEXT);
    expect(q.children[1].kind).toBe(QAST_KIND.CODE);
  });

  it("unquote inside quote stores code expression as code attr", () => {
    const doc = parseXml(`<quote><unquote code="1 + 1"/></quote>`);
    const qfile = lowerFile(doc);
    const q = qfile.children[0].children[0];
    expect(q.kind).toBe(QAST_KIND.QUOTE);
    const u = q.children[0];
    expect(u.kind).toBe(QAST_KIND.UNQUOTE);
    expect(u.attrs.get("code" as string)).toBe("1 + 1");
  });

  it("quote with nested elements", () => {
    const doc = parseXml(`<quote><if when="x"><code>1</code></if></quote>`);
    const qfile = lowerFile(doc);
    const q = qfile.children[0].children[0];
    expect(q.kind).toBe(QAST_KIND.QUOTE);
    expect(q.children.length).toBe(1);
    expect(q.children[0].kind).toBe(QAST_KIND.IF);
  });

  it("unquote with nested elements inside quote", () => {
    const doc = parseXml(`<quote><unquote code="42"/><text>hi</text></quote>`);
    const qfile = lowerFile(doc);
    const q = qfile.children[0].children[0];
    expect(q.kind).toBe(QAST_KIND.QUOTE);
    expect(q.children.length).toBe(2);
    expect(q.children[0].kind).toBe(QAST_KIND.UNQUOTE);
    expect(q.children[1].kind).toBe(QAST_KIND.TEXT);
  });

  it("quote is allowed inside a module body", () => {
    const doc = parseXml(`<module name="M"><quote/></module>`);
    const qfile = lowerFile(doc);
    const mod = qfile.children[0].children[0];
    expect(mod.kind).toBe(QAST_KIND.MODULE);
    expect(mod.children.length).toBe(1);
    expect(mod.children[0].kind).toBe(QAST_KIND.QUOTE);
  });

  it("quote has canonical shape", () => {
    const doc = parseXml(`<quote><code>1</code></quote>`);
    const qfile = lowerFile(doc);
    const q = qfile.children[0].children[0];
    expect(typeof q.id).toBe("number");
    expect(typeof q.kind).toBe("string");
    expect(typeof q.head).toBe("string");
    expect(q.attrs).toBeInstanceOf(Map);
    expect(Array.isArray(q.children)).toBe(true);
    expect(Object.isFrozen(q.children)).toBe(true);
    expect(q.meta.span).toBeDefined();
  });

  it("unquote inside quote has canonical shape", () => {
    const doc = parseXml(`<quote><unquote code="x"/></quote>`);
    const qfile = lowerFile(doc);
    const q = qfile.children[0].children[0];
    const u = q.children[0];
    expect(typeof u.id).toBe("number");
    expect(typeof u.kind).toBe("string");
    expect(typeof u.head).toBe("string");
    expect(u.attrs).toBeInstanceOf(Map);
    expect(Array.isArray(u.children)).toBe(true);
    expect(Object.isFrozen(u.children)).toBe(true);
    expect(u.meta.span).toBeDefined();
  });

  it("quote inside function body", () => {
    const doc = parseXml(
      `<module name="M"><function name="f"><quote><code>1</code></quote></function></module>`,
    );
    const qfile = lowerFile(doc);
    const fn = qfile.children[0].children[0].children[0];
    expect(fn.kind).toBe(QAST_KIND.FUNCTION);
    // quote is fn.children[0]; code is fn.children[0].children[0]
    const q = fn.children[0];
    expect(q.kind).toBe(QAST_KIND.QUOTE);
  });

  it("quote inside macro body", () => {
    const doc = parseXml(
      `<module name="M"><macro name="m"><quote><code>1</code></quote></macro></module>`,
    );
    const qfile = lowerFile(doc);
    const mac = qfile.children[0].children[0].children[0];
    expect(mac.kind).toBe(QAST_KIND.MACRO);
    const q = mac.children[0];
    expect(q.kind).toBe(QAST_KIND.QUOTE);
  });
});

/**
 * Task 27: Reject attribute-level unquote in the MVP quote implementation.
 *
 * Per goal.txt §20.4 MVP rule: "不做属性级 unquote" (no attribute-level unquote).
 * The ${...} syntax used for unquote inside quote bodies must NOT appear in
 * XML attribute values.  This test suite verifies that the lower pass (CST→QAST)
 * rejects such usage with a clear compile-time error.
 */
describe("Task 27: reject attribute-level unquote", () => {
  it("rejects ${...} in a module name attribute", () => {
    const doc = parseXml(`<module name="${"${module_name}"}"/>`);
    expect(() => lowerFile(doc)).toThrow(
      `attribute "name" in <module> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in a function name attribute", () => {
    const doc = parseXml(
      `<module name="M"><function name="${"${fn}"}"/></module>`,
    );
    expect(() => lowerFile(doc)).toThrow(
      `attribute "name" in <function> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in an attr value attribute", () => {
    const doc = parseXml(`<attr name="x" value="${"${expr}"}"/>`);
    expect(() => lowerFile(doc)).toThrow(
      `attribute "value" in <attr> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in an if when attribute", () => {
    const doc = parseXml(`<if when="${"${cond}"}"/>`);
    expect(() => lowerFile(doc)).toThrow(
      `attribute "when" in <if> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in a while when attribute", () => {
    const doc = parseXml(`<while when="${"${cond}"}"><code/></while>`);
    expect(() => lowerFile(doc)).toThrow(
      `attribute "when" in <while> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in a for_each from attribute", () => {
    const doc = parseXml(`<for_each as="x" from="${"${items}"}"/>`);
    expect(() => lowerFile(doc)).toThrow(
      `attribute "from" in <for_each> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in an alias from attribute", () => {
    const doc = parseXml(`<alias as="M" from="${"${mod}"}"/>`);
    expect(() => lowerFile(doc)).toThrow(
      `attribute "from" in <alias> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in an import from attribute", () => {
    const doc = parseXml(`<import function="f" from="${"${m}"}"/>`);
    expect(() => lowerFile(doc)).toThrow(
      `attribute "from" in <import> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in a text tag attribute", () => {
    const doc = parseXml(
      `<module name="M"><script name="S"><text tag="${"${tag}"}"/></script></module>`,
    );
    expect(() => lowerFile(doc)).toThrow(
      `attribute "tag" in <text> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in a goto script attribute", () => {
    const doc = parseXml(
      `<module name="M"><script name="S"><goto script="${"${target}"}"/></script></module>`,
    );
    expect(() => lowerFile(doc)).toThrow(
      `attribute "script" in <goto> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects ${...} in a script name attribute", () => {
    const doc = parseXml(
      `<module name="M"><script name="${"${name}"}"/></module>`,
    );
    expect(() => lowerFile(doc)).toThrow(
      `attribute "name" in <script> contains ${"${...}"} unquote syntax`,
    );
  });

  it("accepts plain attribute values without ${...}", () => {
    // Sanity check: normal attribute values without ${...} are accepted.
    const doc = parseXml(`<module name="Game"/><attr name="x" value="42"/>`);
    expect(() => lowerFile(doc)).not.toThrow();
  });

  it("accepts attribute values containing just $ without ${...}", () => {
    // $ in isolation should not be treated as unquote.
    const doc = parseXml(`<attr name="currency" value="$100"/>`);
    expect(() => lowerFile(doc)).not.toThrow();
  });

  it("error span points to the attribute in the source", () => {
    const doc = parseXml(`<module name="${"${bad}"}"/>`);
    try {
      lowerFile(doc);
      expect.fail("expected error to be thrown");
    } catch (err: unknown) {
      // err should be a CompileError with a span
      if (
        err !== null &&
        typeof err === "object" &&
        "span" in err &&
        "message" in err
      ) {
        const e = err as {
          message: string;
          span: { line: number; col: number };
        };
        expect(e.message).toContain('attribute "name"');
        // The error span should have valid line/col from the attr position
        expect(typeof e.span.line).toBe("number");
        expect(typeof e.span.col).toBe("number");
      } else {
        throw err;
      }
    }
  });

  it("rejects attribute unquote inside a module body", () => {
    const doc = parseXml(
      `<module name="M"><function name="${"${name}"}"/></module>`,
    );
    expect(() => lowerFile(doc)).toThrow(
      `attribute "name" in <function> contains ${"${...}"} unquote syntax`,
    );
  });

  it("rejects attribute unquote inside a quote body", () => {
    // The rule applies everywhere — attribute values are checked regardless of
    // whether we're inside a <quote>.  This is intentional: attribute unquote
    // is a blanket ban, not conditional on quote context.
    const doc = parseXml(`<quote><module name="${"${m}"}"/></quote>`);
    expect(() => lowerFile(doc)).toThrow(
      `attribute "name" in <module> contains ${"${...}"} unquote syntax`,
    );
  });
});

/**
 * Task 22 — Lower module bodies with nested modules, vars, attrs, functions,
 * macros, scripts, and compile-block nodes into typed QAST views.
 *
 * Verifies that the CST→QAST lowering pass correctly handles all allowed
 * module-body children in isolation and in combination.
 */
describe("Task 22: lower module bodies", () => {
  // ── Module body with all declaration types ───────────────────────────────

  it("lowers module body with all declaration types", () => {
    const src = `<module name="M">
      <attr name="title" mode="persist" value="My Module"/>
      <var name="counter"/>
      <temp name="tmp" init="0"/>
      <function name="add" args="a,b"><code>a + b</code></function>
      <macro name="m"><code>quote{ 1 }</code></macro>
      <script name="main"><text>hello</text></script>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const mod = qfile.children[0].children[0];
    expect(mod.kind).toBe(QAST_KIND.MODULE);
    expect(mod.children.length).toBe(6);

    expect(mod.children[0].kind).toBe(QAST_KIND.ATTR);
    expect(attr(mod.children[0], "name")).toBe("title");
    expect(attr(mod.children[0], "mode")).toBe("persist");

    expect(mod.children[1].kind).toBe(QAST_KIND.VAR);
    expect(attr(mod.children[1], "name")).toBe("counter");

    expect(mod.children[2].kind).toBe(QAST_KIND.TEMP);
    expect(attr(mod.children[2], "name")).toBe("tmp");

    expect(mod.children[3].kind).toBe(QAST_KIND.FUNCTION);
    expect(attr(mod.children[3], "name")).toBe("add");
    expect(attr(mod.children[3], "args")).toBe("a,b");

    expect(mod.children[4].kind).toBe(QAST_KIND.MACRO);
    expect(attr(mod.children[4], "name")).toBe("m");

    expect(mod.children[5].kind).toBe(QAST_KIND.SCRIPT);
    expect(attr(mod.children[5], "name")).toBe("main");
  });

  it("lowers nested modules inside a module body", () => {
    const src = `<module name="Outer">
      <module name="Inner1">
        <script name="s1"><text>s1</text></script>
      </module>
      <module name="Inner2">
        <function name="f"><code>42</code></function>
        <module name="Deep"/>
      </module>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const outer = qfile.children[0].children[0];
    expect(outer.children.length).toBe(2);

    const inner1 = outer.children[0];
    expect(inner1.kind).toBe(QAST_KIND.MODULE);
    expect(attr(inner1, "name")).toBe("Inner1");
    expect(inner1.children.length).toBe(1);
    expect(inner1.children[0].kind).toBe(QAST_KIND.SCRIPT);

    const inner2 = outer.children[1];
    expect(inner2.kind).toBe(QAST_KIND.MODULE);
    expect(attr(inner2, "name")).toBe("Inner2");
    expect(inner2.children.length).toBe(2); // function + inner module

    const deep = inner2.children[1];
    expect(deep.kind).toBe(QAST_KIND.MODULE);
    expect(attr(deep, "name")).toBe("Deep");
  });

  it("lowers module body with compile-block nodes (if/while/for_each)", () => {
    const src = `<module name="M">
      <if when="debug">
        <code>log("debug")</code>
      </if>
      <while when="running">
        <code>step()</code>
      </while>
      <for_each from="items" as="item">
        <code>process(item)</code>
      </for_each>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const mod = qfile.children[0].children[0];
    expect(mod.children.length).toBe(3);

    const iff = mod.children[0];
    expect(iff.kind).toBe(QAST_KIND.IF);
    expect(attr(iff, "when")).toBe("debug");
    expect(iff.children.length).toBe(1);

    const w = mod.children[1];
    expect(w.kind).toBe(QAST_KIND.WHILE);
    expect(attr(w, "when")).toBe("running");
    expect(w.children.length).toBe(1);

    const fe = mod.children[2];
    expect(fe.kind).toBe(QAST_KIND.FOR_EACH);
    expect(attr(fe, "from")).toBe("items");
    expect(attr(fe, "as")).toBe("item");
    expect(fe.children.length).toBe(1);
  });

  it("lowers module body with group wrapping multiple items", () => {
    const src = `<module name="M">
      <group>
        <function name="f"><code>1</code></function>
        <function name="g"><code>2</code></function>
      </group>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const mod = qfile.children[0].children[0];
    expect(mod.children.length).toBe(1);

    const grp = mod.children[0];
    expect(grp.kind).toBe(QAST_KIND.GROUP);
    expect(grp.children.length).toBe(2);
    expect(grp.children[0].kind).toBe(QAST_KIND.FUNCTION);
    expect(grp.children[1].kind).toBe(QAST_KIND.FUNCTION);
  });

  it("lowers module body with directive nodes (alias/import/require/use)", () => {
    const src = `<module name="M">
      <alias as="G" from="Game"/>
      <import function="format" from="Utils"/>
      <require module="Macros"/>
      <use module="MyMacros" opts="opt: 1"/>
      <script name="main"><text>hi</text></script>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const mod = qfile.children[0].children[0];
    expect(mod.children.length).toBe(5);

    expect(mod.children[0].kind).toBe(QAST_KIND.ALIAS);
    expect(attr(mod.children[0], "as")).toBe("G");
    expect(attr(mod.children[0], "from")).toBe("Game");

    expect(mod.children[1].kind).toBe(QAST_KIND.IMPORT);
    expect(attr(mod.children[1], "function")).toBe("format");
    expect(attr(mod.children[1], "from")).toBe("Utils");

    expect(mod.children[2].kind).toBe(QAST_KIND.REQUIRE);
    expect(attr(mod.children[2], "module")).toBe("Macros");

    expect(mod.children[3].kind).toBe(QAST_KIND.USE);
    expect(attr(mod.children[3], "module")).toBe("MyMacros");

    expect(mod.children[4].kind).toBe(QAST_KIND.SCRIPT);
  });

  it("lowers module body with script containing all runtime node types", () => {
    const src = `<module name="M">
      <script name="s">
        <text>Hello</text>
        <input bind="name" prompt="Name:"/>
        <code>x = 1</code>
        <call script="@M.other"/>
        <goto script="@M.next"/>
        <return code="0"/>
        <end/>
      </script>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const script = qfile.children[0].children[0].children[0];
    expect(script.kind).toBe(QAST_KIND.SCRIPT);
    expect(script.children.length).toBe(7);
    expect(script.children[0].kind).toBe(QAST_KIND.TEXT);
    expect(script.children[1].kind).toBe(QAST_KIND.INPUT);
    expect(script.children[2].kind).toBe(QAST_KIND.CODE);
    expect(script.children[3].kind).toBe(QAST_KIND.CALL);
    expect(script.children[4].kind).toBe(QAST_KIND.GOTO);
    expect(script.children[5].kind).toBe(QAST_KIND.RETURN);
    expect(script.children[6].kind).toBe(QAST_KIND.END);
  });

  it("module body lowering is idempotent (re-lowering same module produces same structure)", () => {
    const src = `<module name="M">
      <attr name="v" mode="persist" value="1"/>
      <function name="f"><code>1</code></function>
      <script name="s"><text>x</text></script>
    </module>`;
    const doc1 = parseXml(src);
    const doc2 = parseXml(src);
    const qfile1 = lowerFile(doc1);
    const qfile2 = lowerFile(doc2);

    const mod1 = qfile1.children[0].children[0];
    const mod2 = qfile2.children[0].children[0];

    expect(mod1.kind).toBe(mod2.kind);
    expect(mod1.children.length).toBe(mod2.children.length);
    for (let i = 0; i < mod1.children.length; i++) {
      expect(mod1.children[i]!.kind).toBe(mod2.children[i]!.kind);
    }
  });

  it("deeply nested module body preserves canonical shape on every node", () => {
    const src = `<module name="A">
      <module name="B">
        <module name="C">
          <function name="f"><code>1</code></function>
          <macro name="m"><code>quote{ 1 }</code></macro>
          <script name="s"><text>x</text></script>
          <if when="true"><code>x</code></if>
        </module>
      </module>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    function assertCanonical(node: QAst): void {
      expect(typeof node.id).toBe("number");
      expect(typeof node.kind).toBe("string");
      expect(typeof node.head).toBe("string");
      expect(node.attrs).toBeInstanceOf(Map);
      expect(Array.isArray(node.children)).toBe(true);
      expect(Object.isFrozen(node.children)).toBe(true);
      expect(node.meta.span).toBeDefined();
    }

    function walk(node: QAst): void {
      assertCanonical(node);
      for (const child of node.children) {
        walk(child);
      }
    }

    expect(() => walk(qfile)).not.toThrow();
  });

  it("module body lowering handles whitespace-only text children correctly", () => {
    // Indentation whitespace in module body should be filtered out
    const src = `<module name="M">

      <function name="f"><code>1</code></function>

      <script name="s"><text>x</text></script>

    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const mod = qfile.children[0].children[0];
    // Only function and script remain (whitespace filtered)
    expect(mod.children.length).toBe(2);
    expect(mod.children[0].kind).toBe(QAST_KIND.FUNCTION);
    expect(mod.children[1].kind).toBe(QAST_KIND.SCRIPT);
  });

  it("module body lowering preserves source order for all children", () => {
    const src = `<module name="M">
      <attr name="a1" mode="persist" value="1"/>
      <function name="f1"><code>1</code></function>
      <script name="s1"><text>x</text></script>
      <attr name="a2" mode="persist" value="2"/>
      <function name="f2"><code>2</code></function>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const mod = qfile.children[0].children[0];
    expect(mod.children.length).toBe(5);
    expect(attr(mod.children[0], "name")).toBe("a1");
    expect(attr(mod.children[1], "name")).toBe("f1");
    expect(attr(mod.children[2], "name")).toBe("s1");
    expect(attr(mod.children[3], "name")).toBe("a2");
    expect(attr(mod.children[4], "name")).toBe("f2");
  });

  it("multiple top-level modules each have their own body correctly lowered", () => {
    const src = `<module name="A">
      <script name="a_s"><text>a</text></script>
    </module>
    <module name="B">
      <function name="b_f"><code>1</code></function>
    </module>
    <module name="C">
      <macro name="c_m"><code>quote{ 1 }</code></macro>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const items = qfile.children[0].children;
    expect(items.length).toBe(3);

    const modA = items[0];
    expect(modA.kind).toBe(QAST_KIND.MODULE);
    expect(attr(modA, "name")).toBe("A");
    expect(modA.children.length).toBe(1);
    expect(modA.children[0].kind).toBe(QAST_KIND.SCRIPT);

    const modB = items[1];
    expect(modB.kind).toBe(QAST_KIND.MODULE);
    expect(attr(modB, "name")).toBe("B");
    expect(modB.children.length).toBe(1);
    expect(modB.children[0].kind).toBe(QAST_KIND.FUNCTION);

    const modC = items[2];
    expect(modC.kind).toBe(QAST_KIND.MODULE);
    expect(attr(modC, "name")).toBe("C");
    expect(modC.children.length).toBe(1);
    expect(modC.children[0].kind).toBe(QAST_KIND.MACRO);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 46: nested modules and absolute module names
//
// "Parse nested modules and absolute module names without confusing alias
//  references for real module declarations."
//
// Key behaviors exercised here:
//   1. <module name="Game.UI"> — absolute (dotted) module name is stored as-is.
//      The module name "Game.UI" is NOT split into "Game" and "UI".
//   2. <alias from="Game.UI"> — alias stores "Game.UI" as the from target.
//      Distinct from module declaration (different node kind, different attrs).
//   3. Nested modules (<module name="Outer"><module name="Inner"/>) store
//      the inner module with name "Inner", NOT "Outer.Inner".
//   4. The distinction between absolute module name and nested path is
//      encoded in the QAST: absolute name = MODULE node with name="X.Y";
//      nested path = MODULE node containing another MODULE node.
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerFile — absolute module names (Task 46)", () => {
  it("lowers module with absolute (dotted) name as a single module with that name", () => {
    const doc = parseXml(`<module name="Game.UI"/>`);
    const qfile = lowerFile(doc);
    const mod = qfile.children[0].children[0] as QModule;

    expect(mod.kind).toBe(QAST_KIND.MODULE);
    expect(attr(mod, "name")).toBe("Game.UI");
    expect(mod.children.length).toBe(0);
  });

  it("lowers module with deeply dotted absolute name", () => {
    const doc = parseXml(`<module name="Alpha.Beta.Gamma"/>`);
    const qfile = lowerFile(doc);
    const mod = qfile.children[0].children[0] as QModule;

    expect(attr(mod, "name")).toBe("Alpha.Beta.Gamma");
  });

  it("absolute module name and nested modules are distinct in QAST structure", () => {
    // Case 1: absolute name — one MODULE node with name="A.B"
    const doc1 = parseXml(`<module name="A.B"/>`);
    const qfile1 = lowerFile(doc1);
    const absMod = qfile1.children[0].children[0];

    // Case 2: nested — MODULE "A" containing MODULE "B"
    const doc2 = parseXml(`<module name="A"><module name="B"/></module>`);
    const qfile2 = lowerFile(doc2);
    const outerMod = qfile2.children[0].children[0];
    const innerMod = outerMod.children[0];

    // Absolute name module has name "A.B" (single name)
    expect(attr(absMod, "name")).toBe("A.B");
    expect(absMod.children.length).toBe(0);

    // Nested module "A" has name "A", with child "B"
    expect(attr(outerMod, "name")).toBe("A");
    expect(outerMod.children.length).toBe(1);
    expect(attr(innerMod, "name")).toBe("B");
  });

  it("lowers alias with dotted from-target (distinct from module declaration)", () => {
    const doc = parseXml(`<alias as="X" from="Game.UI"/>`);
    const qfile = lowerFile(doc);
    const aliasNode = qfile.children[0].children[0];

    expect(aliasNode.kind).toBe(QAST_KIND.ALIAS);
    expect(attr(aliasNode, "as")).toBe("X");
    expect(attr(aliasNode, "from")).toBe("Game.UI");
    // The alias node is NOT a MODULE — the two are structurally distinct.
    expect(aliasNode.kind).not.toBe(QAST_KIND.MODULE);
  });

  it("alias from target is stored verbatim (no dot-splitting)", () => {
    const doc = parseXml(`<alias as="U" from="Utils.Nested"/>`);
    const qfile = lowerFile(doc);
    const aliasNode = qfile.children[0].children[0];

    expect(attr(aliasNode, "from")).toBe("Utils.Nested");
  });

  it("source span preserved on module with absolute (dotted) name", () => {
    const doc = parseXml(`<module name="Game.UI"/>`);
    const qfile = lowerFile(doc);
    const mod = qfile.children[0].children[0];

    expect(mod.meta.span.start.line).toBe(1);
    expect(mod.meta.span.start.col).toBe(0); // col is 0-based per span.ts
    expect(mod.meta.span.sourceFile).toBeUndefined();
  });
});

describe("lowerFile — nested vs absolute module names (Task 46)", () => {
  it("three-level nested modules each keep their own name (no flattening)", () => {
    const src = `<module name="A"><module name="B"><module name="C"/></module></module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const a = qfile.children[0].children[0];
    const b = a.children[0];
    const c = b.children[0];

    expect(attr(a, "name")).toBe("A");
    expect(attr(b, "name")).toBe("B");
    expect(attr(c, "name")).toBe("C");
  });

  it("top-level absolute module coexists with sibling nested modules", () => {
    // Mix of absolute-name module and sibling nested module.
    const src = `<module name="Flat.Name"/><module name="Outer"><module name="Inner"/></module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);
    const items = qfile.children[0].children;

    expect(items.length).toBe(2);

    const flat = items[0];
    expect(attr(flat, "name")).toBe("Flat.Name");
    expect(flat.children.length).toBe(0);

    const outer = items[1];
    expect(attr(outer, "name")).toBe("Outer");
    expect(outer.children.length).toBe(1);
    expect(attr(outer.children[0], "name")).toBe("Inner");
  });

  it("module with absolute name can contain nested child modules", () => {
    const src = `<module name="Game.UI"><module name="Helpers"/></module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);
    const mod = qfile.children[0].children[0];

    // The outer module's name IS "Game.UI" (absolute).
    expect(attr(mod, "name")).toBe("Game.UI");
    // It also contains a nested module "Helpers".
    expect(mod.children.length).toBe(1);
    expect(attr(mod.children[0], "name")).toBe("Helpers");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 23: Lower script bodies with all node types while preserving order
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerFile — script body lowering (Task 23)", () => {
  it("lowers a script body with all 13 node types in exact source order", () => {
    // The 13 node types: temp, text, code, if, while, break, continue,
    // input, call, goto, return, end, group
    const src = `<module name="M">
      <script name="main">
        <temp name="i" init="0"/>
        <text>Hello</text>
        <code>x = 1</code>
        <if when="debug">
          <text>debug mode</text>
        </if>
        <while when="running">
          <text>loop</text>
        </while>
        <break/>
        <continue/>
        <input bind="name" prompt="Name:"/>
        <call script="@M.helper"/>
        <goto script="@M.next"/>
        <return code="0"/>
        <end/>
        <group name="seq">
          <text>seq1</text>
          <text>seq2</text>
        </group>
      </script>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const script = qfile.children[0].children[0].children[0];
    expect(script.kind).toBe(QAST_KIND.SCRIPT);
    expect(script.children.length).toBe(13);

    // 0: temp
    expect(script.children[0]!.kind).toBe(QAST_KIND.TEMP);
    expect(attr(script.children[0], "name")).toBe("i");
    expect(attr(script.children[0], "init")).toBe("0");

    // 1: text
    expect(script.children[1]!.kind).toBe(QAST_KIND.TEXT);
    expect(attr(script.children[1], "text")).toBe("Hello");

    // 2: code
    expect(script.children[2]!.kind).toBe(QAST_KIND.CODE);
    expect(attr(script.children[2], "text")).toBe("x = 1");

    // 3: if
    expect(script.children[3]!.kind).toBe(QAST_KIND.IF);
    expect(attr(script.children[3], "when")).toBe("debug");
    expect(script.children[3]!.children.length).toBe(1);

    // 4: while
    expect(script.children[4]!.kind).toBe(QAST_KIND.WHILE);
    expect(attr(script.children[4], "when")).toBe("running");
    expect(script.children[4]!.children.length).toBe(1);

    // 5: break
    expect(script.children[5]!.kind).toBe(QAST_KIND.BREAK);

    // 6: continue
    expect(script.children[6]!.kind).toBe(QAST_KIND.CONTINUE);

    // 7: input
    expect(script.children[7]!.kind).toBe(QAST_KIND.INPUT);
    expect(attr(script.children[7], "bind")).toBe("name");
    expect(attr(script.children[7], "prompt")).toBe("Name:");

    // 8: call
    expect(script.children[8]!.kind).toBe(QAST_KIND.CALL);
    expect(attr(script.children[8], "script")).toBe("@M.helper");

    // 9: goto
    expect(script.children[9]!.kind).toBe(QAST_KIND.GOTO);
    expect(attr(script.children[9], "script")).toBe("@M.next");

    // 10: return
    expect(script.children[10]!.kind).toBe(QAST_KIND.RETURN);
    expect(attr(script.children[10], "code")).toBe("0");

    // 11: end
    expect(script.children[11]!.kind).toBe(QAST_KIND.END);

    // 12: group
    expect(script.children[12]!.kind).toBe(QAST_KIND.GROUP);
    expect(attr(script.children[12], "name")).toBe("seq");
    expect(script.children[12]!.children.length).toBe(2);
    expect(script.children[12]!.children[0]!.kind).toBe(QAST_KIND.TEXT);
    expect(script.children[12]!.children[1]!.kind).toBe(QAST_KIND.TEXT);
  });

  it("preserves source order for script body children", () => {
    const src = `<module name="M">
      <script name="s">
        <input bind="a"/>
        <text>first</text>
        <return code="1"/>
        <text>second</text>
        <goto script="@M.x"/>
        <text>third</text>
      </script>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const script = qfile.children[0].children[0].children[0];
    expect(script.children.length).toBe(6);
    expect(script.children[0]!.kind).toBe(QAST_KIND.INPUT);
    expect(script.children[1]!.kind).toBe(QAST_KIND.TEXT);
    expect(script.children[2]!.kind).toBe(QAST_KIND.RETURN);
    expect(script.children[3]!.kind).toBe(QAST_KIND.TEXT);
    expect(script.children[4]!.kind).toBe(QAST_KIND.GOTO);
    expect(script.children[5]!.kind).toBe(QAST_KIND.TEXT);
    expect(attr(script.children[1], "text")).toBe("first");
    expect(attr(script.children[3], "text")).toBe("second");
    expect(attr(script.children[5], "text")).toBe("third");
  });

  it("lowers nested control flow inside script bodies correctly", () => {
    const src = `<module name="M">
      <script name="s">
        <while when="true">
          <if when="done">
            <break/>
          </if>
          <if when="skip">
            <continue/>
          </if>
          <for_each from="items" as="item">
            <text>item: \${item}</text>
          </for_each>
        </while>
      </script>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const script = qfile.children[0].children[0].children[0];
    expect(script.kind).toBe(QAST_KIND.SCRIPT);
    expect(script.children.length).toBe(1);

    const whileNode = script.children[0]!;
    expect(whileNode.kind).toBe(QAST_KIND.WHILE);
    expect(whileNode.children.length).toBe(3);

    const outerIf = whileNode.children[0]!;
    expect(outerIf.kind).toBe(QAST_KIND.IF);
    expect(outerIf.children.length).toBe(1);
    expect(outerIf.children[0]!.kind).toBe(QAST_KIND.BREAK);

    const innerIf = whileNode.children[1]!;
    expect(innerIf.kind).toBe(QAST_KIND.IF);
    expect(innerIf.children.length).toBe(1);
    expect(innerIf.children[0]!.kind).toBe(QAST_KIND.CONTINUE);

    const forEach = whileNode.children[2]!;
    expect(forEach.kind).toBe(QAST_KIND.FOR_EACH);
    expect(forEach.children.length).toBe(1);
    expect(forEach.children[0]!.kind).toBe(QAST_KIND.TEXT);
  });

  it("handles empty script body without errors", () => {
    const src = `<module name="M">
      <script name="empty_script"/>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const script = qfile.children[0].children[0].children[0];
    expect(script.kind).toBe(QAST_KIND.SCRIPT);
    expect(script.children.length).toBe(0);
  });

  it("handles whitespace-only script body by filtering whitespace", () => {
    const src = `<module name="M">
      <script name="s">

        <text>content</text>

      </script>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    const script = qfile.children[0].children[0].children[0];
    expect(script.kind).toBe(QAST_KIND.SCRIPT);
    // Only non-whitespace text element remains
    expect(script.children.length).toBe(1);
    expect(script.children[0]!.kind).toBe(QAST_KIND.TEXT);
  });

  it("script body lowering is idempotent", () => {
    const src = `<module name="M">
      <script name="s">
        <temp name="x"/>
        <text>hello</text>
        <input bind="n"/>
      </script>
    </module>`;
    const doc1 = parseXml(src);
    const doc2 = parseXml(src);
    const qfile1 = lowerFile(doc1);
    const qfile2 = lowerFile(doc2);

    const s1 = qfile1.children[0].children[0].children[0];
    const s2 = qfile2.children[0].children[0].children[0];

    expect(s1.kind).toBe(s2.kind);
    expect(s1.children.length).toBe(s2.children.length);
    for (let i = 0; i < s1.children.length; i++) {
      expect(s1.children[i]!.kind).toBe(s2.children[i]!.kind);
    }
  });

  it("every node in a script body has canonical QAST shape", () => {
    const src = `<module name="M">
      <script name="s">
        <temp name="t"/>
        <text>hi</text>
        <code>x</code>
        <if when="c"><text>y</text></if>
        <while when="w"><text>w</text></while>
        <break/>
        <continue/>
        <input bind="n"/>
        <call script="@M.f"/>
        <goto script="@M.g"/>
        <return code="0"/>
        <end/>
        <group><text>g</text></group>
      </script>
    </module>`;
    const doc = parseXml(src);
    const qfile = lowerFile(doc);

    function assertCanonical(node: QAst): void {
      expect(typeof node.id).toBe("number");
      expect(typeof node.kind).toBe("string");
      expect(typeof node.head).toBe("string");
      expect(node.attrs).toBeInstanceOf(Map);
      expect(Array.isArray(node.children)).toBe(true);
      expect(Object.isFrozen(node.children)).toBe(true);
      expect(node.meta.span).toBeDefined();
    }

    function walk(node: QAst): void {
      assertCanonical(node);
      for (const child of node.children) {
        walk(child);
      }
    }

    const script = qfile.children[0].children[0].children[0];
    expect(() => walk(script)).not.toThrow();
  });
});
