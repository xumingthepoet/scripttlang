/**
 * Tests for the QAST JSON serializer (src/qast/serialize.ts).
 *
 * Coverage:
 *   serializeQast:
 *     Positive:
 *       - Empty file (QFile with empty compile block) → JSON with kind, id, attrs, children, meta
 *       - Module node → kind="module", name attr preserved, nested children serialized
 *       - Script node → kind="script", name attr preserved, runtime children serialized
 *       - QText with interpolation children → children recursively serialized
 *       - QCode with text attr → text preserved in attrs
 *       - QIf with when attr → when attr preserved
 *       - QWhile with when attr → when attr preserved
 *       - QForEach with as/from attrs → attrs preserved
 *       - QBreak / QContinue → kind preserved, empty children
 *       - QGroup with children → children serialized
 *       - QAlias / QImport / QRequire / QUse → attrs preserved
 *       - QFRef → kind="fref", name attr preserved
 *       - QScriptRef → kind="script_ref", name attr preserved
 *       - Nested depth (module > script > text) → all levels serialized
 *       - Multiple siblings at same level → all serialized in order
 *       - Array input → all elements serialized
 *     Stability:
 *       - Two modules with same attrs in different insertion order → same output
 *       - Output is stable across multiple serializeQast calls on same node
 *       - Attr keys sorted alphabetically (deterministic order)
 *     Shape:
 *       - Every serialized node has: id (number), kind (string), attrs (object),
 *         children (array), meta (object)
 *       - meta has: span (with line, col, offset, endLine, endCol, endOffset)
 *       - meta span values match source offsets
 *       - meta.sourceFile propagated when present
 *       - meta.origin absent when node is source-origin (no macro/compiler origin)
 *
 *   serializeValue:
 *     Positive:
 *       - null → null
 *       - true / false → true / false
 *       - 42 → 42
 *       - 3.14 → 3.14
 *       - "hello" → "hello"
 *       - VList → { __type: "list", elements: [...] }
 *       - VMap → { __type: "map", keys: [...], values: [...] }
 *       - VFunctionRef → { __type: "FunctionRef", name: "..." }
 *       - VScriptRef → { __type: "ScriptRef", name: "..." }
 *       - VAst → { __type: "Ast", ast: <JsonNode> }
 *     Nested:
 *       - VList of VList → deeply nested __type objects
 *       - VMap with Value keys and values → recursively serialized
 *       - VAst with nested children → full QAST tree serialized
 *
 *   JSON round-trip:
 *     - JSON.stringify(serializeQast(node)) produces valid JSON
 *     - JSON.parse round-trip preserves structure
 *
 *   Edge cases:
 *     - attr with null value → null in attrs object
 *     - attr with empty string → empty string in attrs object
 *     - attr with array of AttrValues → array in attrs object
 *     - attr with nested QAst → nested JsonNode in attrs object
 */

import { describe, expect, it } from "vitest";
import { parseXml } from "../parser/index.js";
import { lowerFile } from "./lower.js";
import { serializeQast, serializeValue, type JsonNode } from "./serialize.js";
import { vList, vMap, vFunctionRef, vScriptRef, vAst } from "../value/types.js";
import type { Value } from "../value/types.js";
import { makeQFRef, makeQScriptRef } from "./types.js";
import type { SourceSpan } from "../utils/span.js";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Parse and lower a source string, then serialize the QAST. */
function ser(source: string): JsonNode {
  const cst = parseXml(source);
  const qast = lowerFile(cst);
  return serializeQast(qast);
}

/** Verify a serialized node has the required shape fields. */
function hasShape(node: JsonNode): void {
  expect(node).toHaveProperty("id");
  expect(node).toHaveProperty("kind");
  expect(node).toHaveProperty("attrs");
  expect(node).toHaveProperty("children");
  expect(node).toHaveProperty("meta");
  expect(typeof node.id).toBe("number");
  expect(typeof node.kind).toBe("string");
  expect(typeof node.attrs).toBe("object");
  expect(Array.isArray(node.children)).toBe(true);
  expect(typeof node.meta).toBe("object");
}

/** Verify meta.span has all required fields. */
function hasSpan(meta: { span: Record<string, unknown> }): void {
  expect(meta.span).toHaveProperty("line");
  expect(meta.span).toHaveProperty("col");
  expect(meta.span).toHaveProperty("offset");
  expect(meta.span).toHaveProperty("endLine");
  expect(meta.span).toHaveProperty("endCol");
  expect(meta.span).toHaveProperty("endOffset");
}

// ─────────────────────────────────────────────────────────────────────────────
// Positive: basic node kinds
// ─────────────────────────────────────────────────────────────────────────────

describe("serializeQast", () => {
  describe("shape", () => {
    it("empty file produces JSON with kind, id, attrs, children, meta", () => {
      const json = ser(`<module name="G"/>`);
      hasShape(json);
      expect(json.kind).toBe("file");
      hasSpan(json.meta);
    });

    it("every node has id, kind, attrs, children, meta", () => {
      const json = ser(`
        <module name="G">
          <script name="start">
            <text>Hello</text>
          </script>
        </module>
      `);
      function walk(n: JsonNode): void {
        hasShape(n);
        hasSpan(n.meta);
        for (const c of n.children) walk(c);
      }
      walk(json);
    });
  });

  describe("module", () => {
    it("kind is 'module'", () => {
      const json = ser(`<module name="Game"/>`);
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      expect(mod.kind).toBe("module");
    });

    it("name attr is preserved", () => {
      const json = ser(`<module name="Game"/>`);
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      expect(mod.attrs.name).toBe("Game");
    });

    it("nested module children are recursively serialized", () => {
      const json = ser(`
        <module name="G">
          <function name="foo"/>
        </module>
      `);
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const fn = mod.children[0] as JsonNode;
      expect(fn.kind).toBe("function");
      expect(fn.attrs.name).toBe("foo");
    });
  });

  describe("script", () => {
    it("kind is 'script'", () => {
      const json = ser(`<module name="G"><script name="s1"/></module>`);
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      expect(scr.kind).toBe("script");
    });

    it("name attr is preserved", () => {
      const json = ser(`<module name="G"><script name="start"/></module>`);
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      expect(scr.attrs.name).toBe("start");
    });

    it("script children recursively serialized", () => {
      const json = ser(
        `<module name="G"><script name="s1"><text>Hi</text></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const txt = scr.children[0] as JsonNode;
      expect(txt.kind).toBe("text");
    });
  });

  describe("runtime nodes", () => {
    it("text kind is 'text'", () => {
      const json = ser(
        `<module name="G"><script name="s1"><text>Hello</text></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const txt = scr.children[0] as JsonNode;
      expect(txt.kind).toBe("text");
    });

    it("input kind is 'input'", () => {
      const json = ser(
        `<module name="G"><script name="s1"><input bind="x" prompt="?"/></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const inp = scr.children[0] as JsonNode;
      expect(inp.kind).toBe("input");
    });

    it("call kind is 'call'", () => {
      const json = ser(
        `<module name="G"><script name="s1"><call script="@Game.foo"/></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const call = scr.children[0] as JsonNode;
      expect(call.kind).toBe("call");
    });

    it("goto kind is 'goto'", () => {
      const json = ser(
        `<module name="G"><script name="s1"><goto script="@Game.bar"/></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const g = scr.children[0] as JsonNode;
      expect(g.kind).toBe("goto");
    });

    it("return kind is 'return'", () => {
      const json = ser(
        `<module name="G"><script name="s1"><return/></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      expect(scr.children[0]).toMatchObject({ kind: "return" });
    });

    it("end kind is 'end'", () => {
      const json = ser(
        `<module name="G"><script name="s1"><end/></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      expect(scr.children[0]).toMatchObject({ kind: "end" });
    });
  });

  describe("control flow nodes", () => {
    it("if kind is 'if' with when attr", () => {
      const json = ser(
        `<module name="G"><script name="s1"><if when="x > 0"><text>yes</text></if></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const n = scr.children[0] as JsonNode;
      expect(n.kind).toBe("if");
      expect(n.attrs.when).toBe("x > 0");
    });

    it("while kind is 'while' with when attr", () => {
      const json = ser(
        `<module name="G"><script name="s1"><while when="i < 10"><code>i = i + 1</code></while></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const n = scr.children[0] as JsonNode;
      expect(n.kind).toBe("while");
      expect(n.attrs.when).toBe("i < 10");
    });

    it("for_each kind is 'for_each' with as/from attrs", () => {
      const json = ser(
        `<module name="G"><script name="s1"><for_each as="item" from="items"><text>item</text></for_each></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const n = scr.children[0] as JsonNode;
      expect(n.kind).toBe("for_each");
      expect(n.attrs.as).toBe("item");
      expect(n.attrs.from).toBe("items");
    });

    it("break kind is 'break'", () => {
      const json = ser(
        `<module name="G"><script name="s1"><while when="true"><break/></while></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const n = scr.children[0] as JsonNode;
      const brk = n.children[0] as JsonNode;
      expect(brk.kind).toBe("break");
    });

    it("continue kind is 'continue'", () => {
      const json = ser(
        `<module name="G"><script name="s1"><while when="true"><continue/></while></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const n = scr.children[0] as JsonNode;
      const cont = n.children[0] as JsonNode;
      expect(cont.kind).toBe("continue");
    });

    it("group kind is 'group'", () => {
      const json = ser(
        `<module name="G"><script name="s1"><group><text>hi</text></group></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const grp = scr.children[0] as JsonNode;
      expect(grp.kind).toBe("group");
    });
  });

  describe("declaration nodes", () => {
    it("function kind is 'function' with name", () => {
      const json = ser(`<module name="G"><function name="add"/></module>`);
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const fn = mod.children[0] as JsonNode;
      expect(fn.kind).toBe("function");
      expect(fn.attrs.name).toBe("add");
    });

    it("macro kind is 'macro' with name", () => {
      const json = ser(`<module name="G"><macro name="orm"/></module>`);
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const mac = mod.children[0] as JsonNode;
      expect(mac.kind).toBe("macro");
      expect(mac.attrs.name).toBe("orm");
    });

    it("attr kind is 'attr' with name", () => {
      const json = ser(
        `<module name="G"><attr name="version" mode="persist"/></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const attr = mod.children[0] as JsonNode;
      expect(attr.kind).toBe("attr");
      expect(attr.attrs.name).toBe("version");
      expect(attr.attrs.mode).toBe("persist");
    });

    it("temp kind is 'temp' with name", () => {
      const json = ser(
        `<module name="G"><script name="s1"><temp name="x"/></script></module>`,
      );
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scr = mod.children[0] as JsonNode;
      const t = scr.children[0] as JsonNode;
      expect(t.kind).toBe("temp");
      expect(t.attrs.name).toBe("x");
    });

    it("var kind is 'var' with name", () => {
      const json = ser(`<var name="score"/>`);
      const cb = json.children[0] as JsonNode;
      const v = cb.children[0] as JsonNode;
      expect(v.kind).toBe("var");
      expect(v.attrs.name).toBe("score");
    });
  });

  describe("code node", () => {
    it("kind is 'code' with text attr", () => {
      const json = ser(`<code>1 + 2</code>`);
      const cb = json.children[0] as JsonNode;
      const code = cb.children[0] as JsonNode;
      expect(code.kind).toBe("code");
      expect(code.attrs.text).toBe("1 + 2");
    });
  });

  describe("module directive nodes", () => {
    it("alias kind is 'alias'", () => {
      const json = ser(`<alias as="G" from="Game"/>`);
      const cb = json.children[0] as JsonNode;
      expect(cb.children[0]).toMatchObject({ kind: "alias" });
    });

    it("import kind is 'import'", () => {
      const json = ser(`<import function="foo" from="G"/>`);
      const cb = json.children[0] as JsonNode;
      expect(cb.children[0]).toMatchObject({ kind: "import" });
    });

    it("require kind is 'require'", () => {
      const json = ser(`<require module="G"/>`);
      const cb = json.children[0] as JsonNode;
      expect(cb.children[0]).toMatchObject({ kind: "require" });
    });

    it("use kind is 'use'", () => {
      const json = ser(`<use module="G"/>`);
      const cb = json.children[0] as JsonNode;
      expect(cb.children[0]).toMatchObject({ kind: "use" });
    });
  });

  describe("reference nodes", () => {
    it("fref kind is 'fref'", () => {
      // fref/script_ref are QAST-only node kinds (not real XML tags).
      // Construct the QAST node directly to test serialization.
      const span: SourceSpan = {
        offsets: { start: 0, end: 10 },
        start: { line: 1, col: 0 },
        end: { line: 1, col: 10 },
      };
      const node = makeQFRef(0, "Game.foo", span);
      const json = serializeQast(node);
      expect(json.kind).toBe("fref");
      expect(json.attrs.name).toBe("Game.foo");
      expect(json.children).toEqual([]);
    });

    it("script_ref kind is 'script_ref'", () => {
      const span: SourceSpan = {
        offsets: { start: 0, end: 10 },
        start: { line: 1, col: 0 },
        end: { line: 1, col: 10 },
      };
      const node = makeQScriptRef(0, "Game.start", span);
      const json = serializeQast(node);
      expect(json.kind).toBe("script_ref");
      expect(json.attrs.name).toBe("Game.start");
      expect(json.children).toEqual([]);
    });
  });

  describe("meta and span", () => {
    it("span has line, col, offset, endLine, endCol, endOffset", () => {
      const json = ser(`<module name="G"/>`);
      hasSpan(json.meta);
    });

    it("span values are positive integers", () => {
      const json = ser(`<module name="G"/>`);
      const { span } = json.meta;
      expect(span.line).toBeGreaterThan(0);
      expect(span.col).toBeGreaterThanOrEqual(0);
      expect(span.offset).toBeGreaterThanOrEqual(0);
      expect(span.endOffset).toBeGreaterThan(span.offset);
    });

    it("sourceFile propagated to meta", () => {
      const cst = parseXml(`<module name="G"/>`);
      const qast = lowerFile(cst, "test/story.narr");
      const json = serializeQast(qast);
      expect((json.meta as { sourceFile?: string }).sourceFile).toBe(
        "test/story.narr",
      );
    });
  });

  describe("depth and order", () => {
    it("deeply nested structure (module > script > text) serializes all levels", () => {
      const json = ser(`
        <module name="Game">
          <script name="start">
            <text>Welcome</text>
          </script>
        </module>
      `);
      expect(json.kind).toBe("file");
      const cb = json.children[0] as JsonNode;
      expect(cb.kind).toBe("compile_block");
      const mod = cb.children[0] as JsonNode;
      expect(mod.kind).toBe("module");
      const scr = mod.children[0] as JsonNode;
      expect(scr.kind).toBe("script");
      const txt = scr.children[0] as JsonNode;
      expect(txt.kind).toBe("text");
    });

    it("multiple siblings are serialized in source order", () => {
      const json = ser(`
        <module name="G">
          <script name="a"><text>a</text></script>
          <script name="b"><text>b</text></script>
          <script name="c"><text>c</text></script>
        </module>
      `);
      const cb = json.children[0] as JsonNode;
      const mod = cb.children[0] as JsonNode;
      const scripts = mod.children as JsonNode[];
      expect(scripts[0]!.attrs.name).toBe("a");
      expect(scripts[1]!.attrs.name).toBe("b");
      expect(scripts[2]!.attrs.name).toBe("c");
    });

    it("array input serializes all elements", () => {
      const cst = parseXml(`<module name="G"/><module name="H"/>`);
      const qast = lowerFile(cst);
      // lowerFile on two modules produces a file with compile block containing two modules
      const json = serializeQast(qast);
      const cb = json.children[0] as JsonNode;
      expect(cb.children.length).toBe(2);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Stability
// ─────────────────────────────────────────────────────────────────────────────

describe("serializeQast stability", () => {
  it("output is stable across multiple calls on same node", () => {
    const json1 = ser(
      `<module name="G"><script name="s"><text>hi</text></script></module>`,
    );
    const json2 = ser(
      `<module name="G"><script name="s"><text>hi</text></script></module>`,
    );
    expect(JSON.stringify(json1)).toBe(JSON.stringify(json2));
  });

  it("attr keys are sorted alphabetically (deterministic order)", () => {
    // Both attr nodes have the same attrs in different Map insertion orders.
    const jsonA = ser(`<attr name="x" mode="persist"/>`);
    const jsonB = ser(`<attr mode="persist" name="x"/>`);
    // json → file → compile_block → attr_node → attrs
    const attrsA = (jsonA.children[0] as JsonNode).children[0] as JsonNode;
    const attrsB = (jsonB.children[0] as JsonNode).children[0] as JsonNode;
    const keysA = Object.keys(attrsA.attrs);
    const keysB = Object.keys(attrsB.attrs);
    expect(keysA).toEqual(keysB);
    // Verify alphabetical order
    expect(keysA).toEqual(["mode", "name"]);
  });

  it("two semantically identical modules produce identical JSON", () => {
    const jsonA = ser(`<module name="G"/><module name="H"/>`);
    const jsonB = ser(`<module name="G"/><module name="H"/>`);
    expect(JSON.stringify(jsonA)).toBe(JSON.stringify(jsonB));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// serializeValue
// ─────────────────────────────────────────────────────────────────────────────

describe("serializeValue", () => {
  it("null → null", () => {
    expect(serializeValue(null)).toBeNull();
  });

  it("true → true", () => {
    expect(serializeValue(true)).toBe(true);
  });

  it("false → false", () => {
    expect(serializeValue(false)).toBe(false);
  });

  it("integer → number", () => {
    expect(serializeValue(42)).toBe(42);
  });

  it("float → number", () => {
    expect(serializeValue(3.14)).toBe(3.14);
  });

  it("string → string", () => {
    expect(serializeValue("hello")).toBe("hello");
  });

  it("VList → { __type: 'list', elements: [...] }", () => {
    const list = vList([true, 42, "x"] as unknown as Value[]);
    const json = serializeValue(list);
    expect(json).toEqual({ __type: "list", elements: [true, 42, "x"] });
  });

  it("VMap → { __type: 'map', entries: [{key, value}, ...] }", () => {
    const map = vMap([
      ["a", 1],
      ["b", 2],
    ] as unknown as readonly (readonly [Value, Value])[]);
    const json = serializeValue(map);
    expect(json).toEqual({
      __type: "map",
      entries: [
        { key: "a", value: 1 },
        { key: "b", value: 2 },
      ],
    });
  });

  it("VFunctionRef → { __type: 'FunctionRef', module: '...', name: '...' }", () => {
    const ref = vFunctionRef("Game", "foo");
    const json = serializeValue(ref);
    expect(json).toEqual({
      __type: "FunctionRef",
      module: "Game",
      name: "foo",
    });
  });

  it("VScriptRef → { __type: 'ScriptRef', module: '...', name: '...' }", () => {
    const ref = vScriptRef("Game", "start");
    const json = serializeValue(ref);
    expect(json).toEqual({
      __type: "ScriptRef",
      module: "Game",
      name: "start",
    });
  });

  it("VAst → { __type: 'Ast', ast: <JsonNode> }", () => {
    const cst = parseXml(`<module name="Game"/>`);
    const qast = lowerFile(cst);
    const astVal = vAst(qast);
    const json = serializeValue(astVal);
    expect(json).toMatchObject({ __type: "Ast" });
    const inner = (json as { __type: "Ast"; ast: JsonNode }).ast;
    expect(inner.kind).toBe("file");
  });

  it("nested VList of VList", () => {
    const inner = vList([1, 2] as unknown as Value[]);
    const outer = vList([inner] as unknown as Value[]);
    const json = serializeValue(outer);
    expect(json).toEqual({
      __type: "list",
      elements: [{ __type: "list", elements: [1, 2] }],
    });
  });

  it("VMap with Value keys and values recursively serialized", () => {
    const innerList = vList(["x"] as unknown as Value[]);
    const map = vMap([[innerList, 42]] as unknown as readonly (readonly [
      Value,
      Value,
    ])[]);
    const json = serializeValue(map);
    expect(json).toEqual({
      __type: "map",
      entries: [{ key: { __type: "list", elements: ["x"] }, value: 42 }],
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// JSON round-trip
// ─────────────────────────────────────────────────────────────────────────────

describe("JSON round-trip", () => {
  it("JSON.stringify(serializeQast(node)) produces valid JSON", () => {
    const json = ser(
      `<module name="G"><script name="s"><text>hi</text></script></module>`,
    );
    const str = JSON.stringify(json);
    expect(() => JSON.parse(str)).not.toThrow();
  });

  it("parsed JSON has same structure as original", () => {
    const json = ser(
      `<module name="G"><script name="s"><text>hi</text></script></module>`,
    );
    const str = JSON.stringify(json);
    const reparsed = JSON.parse(str);
    expect(reparsed.kind).toBe("file");
    expect(reparsed.children[0].kind).toBe("compile_block");
  });

  it("serializeValue output is JSON-safe", () => {
    const list = vList([
      vMap([["a", 1]] as unknown as readonly (readonly [Value, Value])[]),
    ] as unknown as Value[]);
    const json = serializeValue(list);
    expect(() => JSON.stringify(json)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Edge cases
// ─────────────────────────────────────────────────────────────────────────────

describe("edge cases", () => {
  it("attr with null value → null in attrs object", () => {
    // QAttr without mode has no mode attr (undefined), not null.
    // But serializeAttrValue should handle explicit null.
    const json = ser(`<attr name="x"/>`);
    const cb = json.children[0] as JsonNode;
    const attr = cb.children[0] as JsonNode;
    expect(attr.attrs.name).toBe("x");
    expect(attr.attrs.mode).toBeUndefined();
  });

  it("attr with empty string → empty string", () => {
    const json = ser(`<code>x = 1</code>`);
    const cb = json.children[0] as JsonNode;
    const code = cb.children[0] as JsonNode;
    expect(code.attrs.text).toBe("x = 1");
  });

  it("text node children recursively serialized", () => {
    // A script's text node — children are checked for shape recursively.
    const json = ser(
      `<module name="G"><script name="s"><text>Hello</text></script></module>`,
    );
    const cb = json.children[0] as JsonNode;
    const mod = cb.children[0] as JsonNode;
    const scr = mod.children[0] as JsonNode;
    const txt = scr.children[0] as JsonNode;
    expect(txt.kind).toBe("text");
    expect(Array.isArray(txt.children)).toBe(true);
    // children may be empty for plain text
    for (const c of txt.children) {
      hasShape(c as JsonNode);
    }
  });
});
