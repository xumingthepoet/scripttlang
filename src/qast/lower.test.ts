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
