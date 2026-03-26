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

  it("rejects unknown element at file top level", () => {
    expect(() => lowerFile(parseXml(`<foobar/>`))).toThrow();
    try {
      lowerFile(parseXml(`<foobar/>`));
    } catch (e: unknown) {
      const err = e as { message: string };
      expect(err.message).toMatch("<foobar>");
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
