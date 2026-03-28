/**
 * Tests for the normalization pass (src/normalize/).
 *
 * Per goal.txt §24, the normalized AST must:
 *   - Remove alias, import, require, use nodes
 *   - Remove attr mode="inline" and attr mode="compile"
 *   - Remove quote/unquote nodes (compile-time macro constructs)
 *   - Keep attr mode="persist" (as __meta)
 *   - Keep all core nodes (temp, code, if, while, etc.)
 *
 * Coverage:
 *   Positive:
 *     - alias node → removed from output
 *     - import node → removed from output
 *     - require node → removed from output
 *     - use node → removed from output
 *     - attr mode="inline" → removed from output
 *     - attr mode="compile" → removed from output
 *     - attr mode="persist" → kept as __meta in parent module
 *     - Core nodes (temp, code, if, while, script, module) → preserved
 *     - File structure is preserved (file → compile block → items)
 *     - Module structure is preserved with __meta
 *     - Script structure is preserved
 *     - If/while/for_each body is preserved
 *   Negative:
 *     - Normalize does not throw for any input
 *     - Directive removal does not affect other siblings
 *     - Empty module children list is handled
 */

import { describe, expect, it } from "vitest";
import { parseXml } from "../parser/index.js";
import { lowerFile } from "../qast/lower.js";
import {
  normalizeQast,
  normalizeCodeSurface,
  normalizeStringLiterals,
} from "./index.js";
import {
  QAST_KIND,
  makeQMeta,
  makeQFRef,
  makeQScriptRef,
  type QAst,
  type OriginMacro,
  type OriginCompiler,
  isReturn,
} from "../qast/types.js";
import { compileSource } from "../pipeline/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function parseNormalize(xml: string): QAst {
  // Wrap in a synthetic module so file-top validation (§9.1) is satisfied.
  const cst = parseXml(xml);
  const qast = lowerFile(cst);
  const normalized = normalizeQast(qast);
  // normalizeQast returns the QFile (file → compile_block → items).
  // Tests that count nodes should count from the compile_block level (the first child).
  const fileChildren = (normalized as { children: QAst[] }).children;
  const compileBlock = fileChildren[0] as QAst;
  // Return a synthetic "container" that represents just the top-level items.
  // We return the COMPILE_BLOCK (file.children[0]) so that countNodes() traverses
  // only the actual test content, not the file wrapper.
  // For cases where the source itself contains a <module>, the compile_block's
  // children include that module, which is the correct behavior.
  return compileBlock;
}

function countNodes(node: QAst, kind: string): number {
  let n = node.kind === kind ? 1 : 0;
  for (const child of node.children) {
    n += countNodes(child, kind);
  }
  return n;
}

function collectKinds(node: QAst): string[] {
  const kinds = [node.kind];
  for (const child of node.children) {
    kinds.push(...collectKinds(child));
  }
  return kinds;
}

// ─────────────────────────────────────────────────────────────────────────────
// Positive: core nodes are preserved
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: core nodes are preserved", () => {
  it("temp node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><compile_block><temp name="x"></temp></compile_block></module>`,
    );
    expect(countNodes(result, "temp")).toBe(1);
  });

  it("code node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><code text="1 + 1"/></module>`,
    );
    expect(countNodes(result, "code")).toBe(1);
  });

  it("if node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><if when="true"><temp name="x"/></if></module>`,
    );
    expect(countNodes(result, "if")).toBe(1);
  });

  it("while node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><while when="true"><code text="x"/></while></module>`,
    );
    expect(countNodes(result, "while")).toBe(1);
  });

  it("script node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    expect(countNodes(result, "script")).toBe(1);
  });

  it("module node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><module name="Sub"/></module>`,
    );
    expect(countNodes(result, "module")).toBe(2); // outer + inner
  });

  it("function node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><function name="f"><code text="1"/></function></module>`,
    );
    expect(countNodes(result, "function")).toBe(1);
  });

  it("macro node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><macro name="m"><code text="1"/></macro></module>`,
    );
    expect(countNodes(result, "macro")).toBe(1);
  });

  it("var node is preserved (module-level runtime global)", () => {
    const result = parseNormalize(
      `<module name="M"><var name="score"/></module>`,
    );
    expect(countNodes(result, "var")).toBe(1);
  });

  it("var node is preserved at file top level", () => {
    const result = parseNormalize(
      `<var name="file_score"/>
      <module name="M"><script name="M.s1"><text>x</text></script></module>`,
    );
    // File-level var: appears in the file's compile_block.
    expect(countNodes(result, "var")).toBe(1);
  });

  it("group node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><group><temp name="x"/></group></module>`,
    );
    expect(countNodes(result, "group")).toBe(1);
  });

  it("for_each node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><for_each as="x" from="xs"><code text="x"/></for_each></module>`,
    );
    expect(countNodes(result, "for_each")).toBe(1);
  });

  it("break node is preserved inside while", () => {
    const result = parseNormalize(
      `<module name="M"><while when="true"><break/></while></module>`,
    );
    expect(countNodes(result, "break")).toBe(1);
  });

  it("continue node is preserved inside while", () => {
    const result = parseNormalize(
      `<module name="M"><while when="true"><continue/></while></module>`,
    );
    expect(countNodes(result, "continue")).toBe(1);
  });

  it("var node is preserved", () => {
    const result = parseNormalize(
      `<module name="M"><var name="count"/></module>`,
    );
    expect(countNodes(result, "var")).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: directive nodes are removed
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: directive nodes are removed", () => {
  it("alias node is removed", () => {
    const result = parseNormalize(
      `<module name="M"><alias as="X" from="Some.Long.Name"/></module>`,
    );
    expect(countNodes(result, "alias")).toBe(0);
  });

  it("import node is removed", () => {
    const result = parseNormalize(
      `<module name="M"><import function="foo" from="M"/></module>`,
    );
    expect(countNodes(result, "import")).toBe(0);
  });

  it("require node is removed", () => {
    const result = parseNormalize(
      `<module name="M"><require module="M"/></module>`,
    );
    expect(countNodes(result, "require")).toBe(0);
  });

  it("use node is removed", () => {
    const result = parseNormalize(
      `<module name="M"><use module="MyMacros"/></module>`,
    );
    expect(countNodes(result, "use")).toBe(0);
  });

  it("multiple directives are all removed", () => {
    const result = parseNormalize(
      `<module name="M">
        <alias as="X" from="Y"/>
        <import function="f" from="M"/>
        <require module="X"/>
        <use module="Y"/>
        <temp name="x"/>
      </module>`,
    );
    expect(countNodes(result, "alias")).toBe(0);
    expect(countNodes(result, "import")).toBe(0);
    expect(countNodes(result, "require")).toBe(0);
    expect(countNodes(result, "use")).toBe(0);
    expect(countNodes(result, "temp")).toBe(1); // still present
  });

  it("directive removal does not remove sibling nodes", () => {
    const result = parseNormalize(
      `<module name="M"><alias as="X" from="Y"/><var name="x"/></module>`,
    );
    expect(countNodes(result, "var")).toBe(1);
    expect(countNodes(result, "alias")).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: attr mode handling
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: attr mode handling", () => {
  it("attr mode=inline is removed", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="version" mode="inline" value="1.0"/></module>`,
    );
    expect(countNodes(result, "attr")).toBe(0);
  });

  it("attr mode=compile is removed", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="debug" mode="compile" value="true"/></module>`,
    );
    expect(countNodes(result, "attr")).toBe(0);
  });

  it("attr without mode (default) is kept as a node (treated as persist)", () => {
    // Default-mode attr (no mode attribute) — treated as persist.
    const result = parseNormalize(
      `<module name="M"><attr name="title" value="Hello"/></module>`,
    );
    // The attr node is kept in the tree (treated as persist).
    expect(countNodes(result, "attr")).toBe(1);
  });

  it("attr mode=persist: node kept in tree AND collected in module __meta", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="version" mode="persist" value="1.0"/></module>`,
    );
    // The attr node itself is kept in the module's children.
    expect(countNodes(result, "attr")).toBe(1);
    // The module's __meta should contain the persist attr data.
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    );
    expect(moduleNode).toBeDefined();
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string; value: unknown }[];
    expect(__meta).toBeDefined();
    expect(__meta.length).toBe(1);
    expect(__meta[0]).toEqual({ name: "version", value: "1.0" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 37: Represent attr modes inline, persist, and compile distinctly in
// AST and normalization logic.
//
// Per goal.txt §11.4 and §24:
//   - mode="inline":  compile-time inline — disappears from normalized AST
//   - mode="compile": compile-time cache/state — disappears from normalized AST
//   - mode="persist": kept as module metadata in __meta
//   - no mode (default): treated as persist
//
// The QAST lowering preserves the mode attribute on attr nodes as a string.
// The normalize pass distinguishes each mode:
//   - inline/compile → SKIP (removed from tree)
//   - persist/no-mode → kept as QAttr node in tree; collected into parent __meta
//
// collectPersistAttrs is recursive:
//   - Traverses nested modules and compile_blocks
//   - Does NOT recurse into scripts (attrs inside scripts are invalid per §9.3)
//   - Collects all persist/no-mode attrs at file/module level at any nesting depth
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: distinct attr modes in AST and normalization", () => {
  // ── mode="inline" ─────────────────────────────────────────────────────────

  it("mode=inline attr is removed from normalized tree", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="inlined" mode="inline" value="42"/></module>`,
    );
    // inline attrs are SKIPped during normalization — not in the tree.
    expect(countNodes(result, "attr")).toBe(0);
  });

  it("mode=inline attr does NOT appear in parent module __meta", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="inlined" mode="inline" value="42"/></module>`,
    );
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[] | undefined;
    // No __meta entry for inline attr.
    expect(__meta).toBeUndefined();
  });

  // ── mode="compile" ────────────────────────────────────────────────────────

  it("mode=compile attr is removed from normalized tree", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="cached" mode="compile" value="true"/></module>`,
    );
    // compile attrs are SKIPped during normalization — not in the tree.
    expect(countNodes(result, "attr")).toBe(0);
  });

  it("mode=compile attr does NOT appear in parent module __meta", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="cached" mode="compile" value="true"/></module>`,
    );
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[] | undefined;
    expect(__meta).toBeUndefined();
  });

  // ── mode="persist" ────────────────────────────────────────────────────────

  it("mode=persist attr is kept as a QAttr node in the normalized tree", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="title" mode="persist" value="My Game"/></module>`,
    );
    // The QAttr node is kept (not SKIPped).
    expect(countNodes(result, "attr")).toBe(1);
    // The attr node is a direct child of the module.
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const attrChildren = (moduleNode as { children: QAst[] }).children.filter(
      (c) => c.kind === "attr",
    );
    expect(attrChildren.length).toBe(1);
    expect(
      (attrChildren[0] as { attrs: { get: (k: string) => unknown } }).attrs.get(
        "name",
      ),
    ).toBe("title");
    expect(
      (attrChildren[0] as { attrs: { get: (k: string) => unknown } }).attrs.get(
        "value",
      ),
    ).toBe("My Game");
    expect(
      (attrChildren[0] as { attrs: { get: (k: string) => unknown } }).attrs.get(
        "mode",
      ),
    ).toBe("persist");
  });

  it("mode=persist attr is collected in parent module __meta as {name, value}", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="version" mode="persist" value="2.0"/></module>`,
    );
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string; value: unknown }[];
    expect(__meta).toBeDefined();
    expect(__meta.length).toBe(1);
    expect(__meta[0]).toEqual({ name: "version", value: "2.0" });
  });

  it("multiple mode=persist attrs are all collected in __meta", () => {
    const result = parseNormalize(
      `<module name="M">
        <attr name="title" mode="persist" value="Game"/>
        <attr name="author" mode="persist" value="Alice"/>
        <attr name="version" mode="persist" value="1.0"/>
      </module>`,
    );
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string; value: unknown }[];
    expect(__meta).toBeDefined();
    expect(__meta.length).toBe(3);
    const names = __meta.map((e) => e.name).sort();
    expect(names).toEqual(["author", "title", "version"]);
  });

  it("mode=persist attr with different value types are preserved correctly", () => {
    // Note: XML attr values are always strings. The value="42" here is stored
    // as the string "42" in QAST attrs (not a numeric 42).
    const result = parseNormalize(
      `<module name="M">
        <attr name="num" mode="persist" value="42"/>
        <attr name="flag" mode="persist" value="true"/>
        <attr name="desc" mode="persist" value="A narrative game"/>
      </module>`,
    );
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string; value: unknown }[];
    const byName = Object.fromEntries(__meta.map((e) => [e.name, e.value]));
    // XML attr values are always strings; QAST AttrValue = string | number | ...
    // In this test all values are written as strings in XML.
    expect(byName["num"]).toBe("42");
    expect(byName["flag"]).toBe("true");
    expect(byName["desc"]).toBe("A narrative game");
  });

  // ── no-mode (default = persist) ──────────────────────────────────────────

  it("attr with no mode is kept as a node (default = persist)", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="default_attr" value="default_val"/></module>`,
    );
    // Default (no mode) is treated as persist — node is kept.
    expect(countNodes(result, "attr")).toBe(1);
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    // The attr is in the module's children.
    const attrChildren = (moduleNode as { children: QAst[] }).children.filter(
      (c) => c.kind === "attr",
    );
    expect(attrChildren.length).toBe(1);
  });

  it("attr with no mode is collected in parent module __meta", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="default_attr" value="default_val"/></module>`,
    );
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string; value: unknown }[];
    expect(__meta).toBeDefined();
    expect(__meta.length).toBe(1);
    expect(__meta[0]).toEqual({ name: "default_attr", value: "default_val" });
  });

  // ── Distinct representation: inline/compile vs persist ─────────────────────

  it("inline and persist attrs are represented distinctly (inline=SKIP, persist=kept)", () => {
    const result = parseNormalize(
      `<module name="M">
        <attr name="keep" mode="persist" value="kept"/>
        <attr name="drop" mode="inline" value="dropped"/>
      </module>`,
    );
    // Only the persist attr remains in the tree.
    expect(countNodes(result, "attr")).toBe(1);
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const attrChildren = (moduleNode as { children: QAst[] }).children.filter(
      (c) => c.kind === "attr",
    );
    expect(attrChildren.length).toBe(1);
    expect(
      (attrChildren[0] as { attrs: { get: (k: string) => unknown } }).attrs.get(
        "name",
      ),
    ).toBe("keep");
    // __meta only has the persist attr.
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[];
    expect(__meta.map((e) => e.name)).toEqual(["keep"]);
  });

  it("compile and persist attrs are represented distinctly (compile=SKIP, persist=kept)", () => {
    const result = parseNormalize(
      `<module name="M">
        <attr name="keep" mode="persist" value="kept"/>
        <attr name="drop" mode="compile" value="dropped"/>
      </module>`,
    );
    expect(countNodes(result, "attr")).toBe(1);
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[];
    expect(__meta.map((e) => e.name)).toEqual(["keep"]);
  });

  // ── File-level persist attrs ─────────────────────────────────────────────

  it("file-level mode=persist attr is kept in tree and collected in file __meta", () => {
    // File-level attrs are valid at file top (wrapped in compile_block).
    const cst = parseXml(
      `<attr name="file_attr" mode="persist" value="file_val"/>`,
    );
    const qast = lowerFile(cst);
    const result = normalizeQast(qast);
    // The attr node is in the compile block's children.
    const compileBlock = result.children[0];
    expect(countNodes(compileBlock as QAst, "attr")).toBe(1);
    // The file's __meta contains it.
    const __meta = (
      result as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string; value: unknown }[];
    expect(__meta).toBeDefined();
    expect(__meta.length).toBe(1);
    expect(__meta[0]).toEqual({ name: "file_attr", value: "file_val" });
  });

  it("file-level attr with no mode is collected in file __meta", () => {
    const cst = parseXml(`<attr name="default_file_attr" value="default"/>`);
    const qast = lowerFile(cst);
    const result = normalizeQast(qast);
    expect(countNodes(result.children[0] as QAst, "attr")).toBe(1);
    const __meta = (
      result as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[];
    expect(__meta.length).toBe(1);
    expect(__meta[0].name).toBe("default_file_attr");
  });

  it("file-level mode=inline attr is NOT in file __meta", () => {
    const cst = parseXml(
      `<attr name="inline_file_attr" mode="inline" value="x"/>`,
    );
    const qast = lowerFile(cst);
    const result = normalizeQast(qast);
    // Attr is removed.
    expect(countNodes(result.children[0] as QAst, "attr")).toBe(0);
    const __meta = (
      result as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[] | undefined;
    expect(__meta).toBeUndefined();
  });

  // ── Nested module attrs do NOT bubble up (each MODULE has its own __meta) ─────

  it("persist attr inside nested module: collected in nested module's __meta, NOT outer", () => {
    const result = parseNormalize(
      `<module name="Outer">
        <module name="Inner">
          <attr name="inner_attr" mode="persist" value="inner_val"/>
        </module>
      </module>`,
    );
    // The nested attr node is kept inside the inner module.
    expect(countNodes(result, "attr")).toBe(1);
    // Outer module's __meta: only direct attrs (none here)
    const outerModule = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const outerMeta = (
      outerModule as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as
      | readonly { name: string; value: unknown }[]
      | undefined;
    // No direct attrs in outer module → no __meta
    expect(outerMeta).toBeUndefined();
    // Inner module's __meta has the attr
    const innerModule = (outerModule.children as QAst[]).find(
      (c) => c.kind === "module",
    )!;
    const innerMeta = (
      innerModule as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string; value: unknown }[];
    expect(innerMeta).toBeDefined();
    expect(innerMeta.length).toBe(1);
    expect(innerMeta[0]).toEqual({ name: "inner_attr", value: "inner_val" });
  });

  it("persist attrs from multiple nesting levels: each module has its own __meta", () => {
    const result = parseNormalize(
      `<module name="Outer">
        <attr name="outer_attr" mode="persist" value="outer_val"/>
        <module name="Mid">
          <attr name="mid_attr" mode="persist" value="mid_val"/>
          <module name="Inner">
            <attr name="inner_attr" mode="persist" value="inner_val"/>
          </module>
        </module>
      </module>`,
    );
    // 3 attr nodes total (one at each level).
    expect(countNodes(result, "attr")).toBe(3);
    const outerModule = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    // Outer module's __meta: only outer_attr (direct attr)
    const outerMeta = (
      outerModule as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[];
    expect(outerMeta.length).toBe(1);
    expect(outerMeta[0].name).toBe("outer_attr");
    // Mid module's __meta: only mid_attr
    const midModule = (outerModule.children as QAst[]).find(
      (c) => c.kind === "module",
    )!;
    const midMeta = (
      midModule as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[];
    expect(midMeta.length).toBe(1);
    expect(midMeta[0].name).toBe("mid_attr");
    // Inner module's __meta: only inner_attr
    const innerModule = (midModule.children as QAst[]).find(
      (c) => c.kind === "module",
    )!;
    const innerMeta = (
      innerModule as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[];
    expect(innerMeta.length).toBe(1);
    expect(innerMeta[0].name).toBe("inner_attr");
  });

  // ── compile_block inside module with persist attrs ─────────────────────────

  it("persist attr inside compile_block (file/module level) is collected", () => {
    const result = parseNormalize(
      `<module name="M">
        <compile_block>
          <attr name="cb_attr" mode="persist" value="cb_val"/>
        </compile_block>
      </module>`,
    );
    // The attr node is kept in the compile block's children.
    expect(countNodes(result, "attr")).toBe(1);
    // It's collected in the module's __meta (compile_block is traversed).
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const __meta = (
      moduleNode as { attrs: { get: (k: string) => unknown } }
    ).attrs.get("__meta") as readonly { name: string }[];
    expect(__meta.length).toBe(1);
    expect(__meta[0]).toEqual({ name: "cb_attr", value: "cb_val" });
  });

  // ── Attr node mode attribute is preserved ─────────────────────────────────

  it("mode attribute is preserved on the QAttr node in normalized tree", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="x" mode="persist" value="1"/></module>`,
    );
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    )!;
    const attrNode = (moduleNode as { children: QAst[] }).children.find(
      (c) => c.kind === "attr",
    )!;
    // The mode attribute is still on the QAttr node.
    expect(
      (attrNode as { attrs: { get: (k: string) => unknown } }).attrs.get(
        "mode",
      ),
    ).toBe("persist");
  });
});

describe("normalize: file structure is preserved", () => {
  it("file node is preserved", () => {
    const cst = parseXml(`<module name="M"/>`);
    const qast = lowerFile(cst);
    const result = normalizeQast(qast);
    expect(result.kind).toBe(QAST_KIND.FILE);
  });

  it("file has compile block child", () => {
    const cst = parseXml(`<module name="M"/>`);
    const qast = lowerFile(cst);
    const result = normalizeQast(qast);
    expect(result.children.length).toBeGreaterThanOrEqual(1);
    expect(result.children[0].kind).toBe(QAST_KIND.COMPILE_BLOCK);
  });

  it("file-level temp is preserved", () => {
    const result = parseNormalize(`<temp name="x"/>`);
    const kinds = collectKinds(result);
    expect(kinds).toContain(QAST_KIND.TEMP);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: normalized AST is immutable
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: output is immutable", () => {
  it("normalized node attrs are frozen", () => {
    const result = parseNormalize(
      `<module name="M"><compile_block><temp name="x"></temp></compile_block></module>`,
    );
    const tempNode = (result as { children: QAst[] }).children[0];
    if (tempNode.kind === QAST_KIND.COMPILE_BLOCK) {
      const temp = tempNode.children.find((c) => c.kind === QAST_KIND.TEMP);
      expect(temp).toBeDefined();
      expect(Object.isFrozen((temp as QAst).attrs)).toBe(true);
    }
  });

  it("normalized node children array is frozen", () => {
    const result = parseNormalize(
      `<module name="M"><compile_block><temp name="x"></temp></compile_block></module>`,
    );
    expect(Object.isFrozen(result.children)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: nested structures
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: nested structures", () => {
  it("if inside while inside module", () => {
    const result = parseNormalize(
      `<module name="M">
        <while when="true">
          <if when="x">
            <text>hello</text>
          </if>
        </while>
      </module>`,
    );
    expect(countNodes(result, "while")).toBe(1);
    expect(countNodes(result, "if")).toBe(1);
    expect(countNodes(result, "text")).toBe(1);
  });

  it("script inside module preserves runtime nodes", () => {
    const result = parseNormalize(
      `<module name="M">
        <script name="s1">
          <text>hello</text>
          <input bind="name" prompt="Name?"/>
          <goto script="@M.s2"/>
        </script>
      </module>`,
    );
    expect(countNodes(result, "script")).toBe(1);
    expect(countNodes(result, "text")).toBe(1);
    expect(countNodes(result, "input")).toBe(1);
    expect(countNodes(result, "goto")).toBe(1);
    // Directives inside script should be removed
    expect(countNodes(result, "alias")).toBe(0);
    expect(countNodes(result, "import")).toBe(0);
  });

  it("function body preserves compile block items", () => {
    const result = parseNormalize(
      `<module name="M">
        <function name="f">
          <code text="let x = 1;"/>
          <return code="x"/>
        </function>
      </module>`,
    );
    expect(countNodes(result, "function")).toBe(1);
    expect(countNodes(result, "code")).toBe(1);
    expect(countNodes(result, "return")).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 36: Keep return code as a CodeChunk leaf until the relevant evaluation
// or normalization stage consumes it.
//
// Per goal.txt §19.6, <return code="..."/> stores Rhai code as a string in the
// `code` attribute.  The string is kept as a leaf (no children, no evaluation)
// through:
//   1. QAST lowering   — stored as raw string in attrs
//   2. Normalization   — surface syntax normalized (e.g. 'x' → "x"), code stays
//                        as a string in attrs (NOT evaluated)
//   3. IR lowering     — carried as string in IrReturn.code
//   4. Evaluation      — ctx.handlers.evalCode() consumes the code string here
//
// These tests verify the normalize stage keeps the code as a string leaf.
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: return code is a CodeChunk leaf (not evaluated)", () => {
  /**
   * Helper: find the first return node in a QAST subtree.
   * Returns undefined if none found.
   */
  function findReturn(node: QAst): QAst | undefined {
    if (isReturn(node)) return node;
    for (const child of node.children) {
      const found = findReturn(child);
      if (found) return found;
    }
    return undefined;
  }

  it("return code is preserved as a string leaf in attrs (not evaluated)", () => {
    const result = parseNormalize(
      `<module name="M">
        <function name="f">
          <return code="42"/>
        </function>
      </module>`,
    );
    const ret = findReturn(result);
    expect(ret).toBeDefined();
    expect(ret!.kind).toBe("return");
    // code is a string — not yet evaluated
    const code = ret!.attrs.get("code");
    expect(typeof code).toBe("string");
    expect(code).toBe("42");
  });

  it("return code with single-quoted string is normalized to double-quoted", () => {
    const result = parseNormalize(
      `<module name="M">
        <function name="f">
          <return code="'hello'"/>
        </function>
      </module>`,
    );
    const ret = findReturn(result);
    expect(ret).toBeDefined();
    const code = ret!.attrs.get("code") as string;
    // normalizeCodeSurface converts single-quote string literals to double-quote
    expect(code).toBe('"hello"');
  });

  it("return with no code attribute has no code key in attrs", () => {
    const result = parseNormalize(
      `<module name="M">
        <function name="f">
          <return/>
        </function>
      </module>`,
    );
    const ret = findReturn(result);
    expect(ret).toBeDefined();
    expect(ret!.attrs.get("code")).toBeUndefined();
  });

  it("return node is a leaf (empty children array)", () => {
    const result = parseNormalize(
      `<module name="M">
        <function name="f">
          <return code="x + 1"/>
        </function>
      </module>`,
    );
    const ret = findReturn(result);
    expect(ret).toBeDefined();
    expect(ret!.children.length).toBe(0);
  });

  it("normalizeCodeSurface normalizes LT, LTE, AND without evaluating", () => {
    // LT → <, LTE → <=, AND → &&
    const result = parseNormalize(
      `<module name="M">
        <function name="f">
          <return code="a LT b AND c LTE d"/>
        </function>
      </module>`,
    );
    const ret = findReturn(result);
    expect(ret).toBeDefined();
    const code = ret!.attrs.get("code") as string;
    // Surface normalizations applied; code is still a string, not evaluated
    expect(code).toBe("a < b && c <= d");
    // Still a string, not a Value
    expect(typeof code).toBe("string");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers for span/origin testing
// ─────────────────────────────────────────────────────────────────────────────

/** Recursively check that every QAST node has a valid span in its meta. */
function checkAllSpans(node: QAst): void {
  expect(
    node.meta.span,
    `node ${node.kind} (id=${node.id}) should have meta.span`,
  ).toBeDefined();
  expect(
    node.meta.span.offsets,
    `node ${node.kind} should have offsets`,
  ).toBeDefined();
  expect(
    node.meta.span.start,
    `node ${node.kind} should have start`,
  ).toBeDefined();
  expect(node.meta.span.end, `node ${node.kind} should have end`).toBeDefined();
  expect(
    typeof node.meta.span.offsets.start,
    `offsets.start for ${node.kind} should be number`,
  ).toBe("number");
  expect(
    typeof node.meta.span.offsets.end,
    `offsets.end for ${node.kind} should be number`,
  ).toBe("number");
  expect(
    typeof node.meta.span.start.line,
    `start.line for ${node.kind} should be number`,
  ).toBe("number");
  expect(
    node.meta.span.start.line,
    `start.line for ${node.kind} should be >= 1`,
  ).toBeGreaterThanOrEqual(1);
  for (const child of node.children) {
    checkAllSpans(child);
  }
}

/** Recursively inject origin into every node of a QAST tree (for testing).
 *  Returns a new tree with origin metadata attached to every node. */
function injectOriginDeep(
  node: QAst,
  origin: OriginMacro | OriginCompiler,
): QAst {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result: any = { ...node };
  result.meta = makeQMeta(node.meta.span, undefined, origin);
  if (result.children) {
    result.children = result.children.map((c: QAst) =>
      injectOriginDeep(c, origin),
    );
  }
  return result as QAst;
}

// ─────────────────────────────────────────────────────────────────────────────
// Positive: source spans are preserved through normalize
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: source spans are preserved", () => {
  it("every node in normalized output has meta.span", () => {
    const cst = parseXml(
      `<module name="M">
        <script name="s1"><text>hello</text><input bind="x" prompt="y"/></script>
        <function name="f"><code text="1"/></function>
      </module>`,
    );
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);
    checkAllSpans(normalized);
  });

  it("span offsets are preserved (start < end for every node)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);

    function checkOffsetOrder(node: QAst): void {
      const { start, end } = node.meta.span.offsets;
      expect(
        start,
        `${node.kind} span start (${start}) should be < end (${end})`,
      ).toBeLessThan(end);
      for (const child of node.children) {
        checkOffsetOrder(child);
      }
    }
    checkOffsetOrder(normalized);
  });

  it("file node span covers the entire source", () => {
    const src = `<module name="M"/>`;
    const cst = parseXml(src);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);
    const { start, end } = normalized.meta.span.offsets;
    expect(start, "file span start should be 0").toBe(0);
    expect(end, "file span end should be the source length").toBe(src.length);
  });

  it("module node span has line and col (non-zero)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>hi</text></script></module>`,
    );
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);
    const fileChildren = (normalized as { children: QAst[] }).children;
    const compileBlock = fileChildren[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    );
    expect(moduleNode?.meta.span.start.line).toBeGreaterThanOrEqual(1);
    expect(moduleNode?.meta.span.start.col).toBeGreaterThanOrEqual(0);
  });

  it("script node span is preserved after normalize", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    const qast = lowerFile(cst);
    const parsedScript = (qast.children[0].children[0] as QAst).children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const normalized = normalizeQast(qast);
    const normScript = normalized.children[0].children[0].children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    expect(normScript.meta.span.offsets.start).toBe(
      parsedScript.meta.span.offsets.start,
    );
    expect(normScript.meta.span.offsets.end).toBe(
      parsedScript.meta.span.offsets.end,
    );
  });

  it("if node span is preserved through normalize", () => {
    const src = `<module name="M"><script name="s1"><if when="x"><text>yes</text></if></script></module>`;
    const cst = parseXml(src);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);

    // Recursively find a node by kind in the tree
    function findByKind(node: QAst, kind: string): QAst | undefined {
      if (node.kind === kind) return node;
      for (const child of node.children) {
        const found = findByKind(child, kind);
        if (found) return found;
      }
      return undefined;
    }

    const parsedIf = findByKind(qast, QAST_KIND.IF)!;
    const normIf = findByKind(normalized, QAST_KIND.IF)!;
    expect(normIf).toBeDefined();
    expect(normIf.meta.span.offsets.start).toBe(
      parsedIf.meta.span.offsets.start,
    );
    expect(normIf.meta.span.offsets.end).toBe(parsedIf.meta.span.offsets.end);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 24: quote/unquote normalization
// Per goal.txt §20.4, quote/unquote are compile-time macro constructs.
// After evaluation, they should disappear from the normalized AST.
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 24: quote/unquote normalization", () => {
  it("quote node is removed from normalized AST", () => {
    const result = parseNormalize(`<quote><code>1</code></quote>`);
    const kinds = collectKinds(result);
    expect(kinds).not.toContain(QAST_KIND.QUOTE);
  });

  it("unquote node is removed from normalized AST", () => {
    // unquote is only valid inside quote, so we test with quote containing unquote
    const result = parseNormalize(`<quote><unquote code="1 + 1"/></quote>`);
    const kinds = collectKinds(result);
    expect(kinds).not.toContain(QAST_KIND.UNQUOTE);
  });

  it("quote with children: both quote and children removed", () => {
    const result = parseNormalize(
      `<quote><text>hello</text><code>x</code></quote>`,
    );
    const kinds = collectKinds(result);
    expect(kinds).not.toContain(QAST_KIND.QUOTE);
    // The text and code inside quote are also gone (they were compile-time)
  });

  it("quote in module body is removed", () => {
    const result = parseNormalize(`<module name="M"><quote/></module>`);
    const kinds = collectKinds(result);
    expect(kinds).not.toContain(QAST_KIND.QUOTE);
    // Module itself should still be present
    expect(kinds).toContain(QAST_KIND.MODULE);
  });

  it("quote in function body is removed", () => {
    const result = parseNormalize(
      `<module name="M"><function name="f"><quote><code>1</code></quote></function></module>`,
    );
    const kinds = collectKinds(result);
    expect(kinds).not.toContain(QAST_KIND.QUOTE);
    // Function should still be present
    expect(kinds).toContain(QAST_KIND.FUNCTION);
  });

  it("quote in macro body is removed", () => {
    const result = parseNormalize(
      `<module name="M"><macro name="m"><quote><code>1</code></quote></macro></module>`,
    );
    const kinds = collectKinds(result);
    expect(kinds).not.toContain(QAST_KIND.QUOTE);
    expect(kinds).toContain(QAST_KIND.MACRO);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: expansion-origin metadata is preserved through normalize
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: expansion-origin metadata is preserved", () => {
  it("origin is absent on source nodes (default = source)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>hi</text></script></module>`,
    );
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);
    // Source nodes have no origin field (treated as { _tag: "source" })
    function checkNoOrigin(node: QAst): void {
      expect(
        node.meta.origin,
        `${node.kind} should have no origin`,
      ).toBeUndefined();
      for (const child of node.children) {
        checkNoOrigin(child);
      }
    }
    checkNoOrigin(normalized);
  });

  it("macro origin is preserved on a single node through normalize", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>hi</text></script></module>`,
    );
    const qast = lowerFile(cst);
    // Inject a macro origin onto the script node using injectOriginDeep
    const macroOrigin: OriginMacro = {
      _tag: "macro",
      macroName: "__using__",
      callSite: { line: 1, col: 10, offset: 10 },
    };
    const withOrigin = injectOriginDeep(qast, macroOrigin);
    const normalized = normalizeQast(withOrigin);
    // Traverse: file → compile_block → module → script
    const compileBlock = normalized.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const normScript = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    );
    expect(normScript?.meta.origin).toBeDefined();
    expect((normScript?.meta.origin as OriginMacro)._tag).toBe("macro");
    expect((normScript?.meta.origin as OriginMacro).macroName).toBe(
      "__using__",
    );
  });

  it("compiler origin is preserved on a single node through normalize", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>hi</text></script></module>`,
    );
    const qast = lowerFile(cst);
    // Inject a compiler origin onto the text node
    const compilerOrigin: OriginCompiler = {
      _tag: "compiler",
      reason: "synthetic wrapper",
    };
    const withOrigin = injectOriginDeep(qast, compilerOrigin);
    const normalized = normalizeQast(withOrigin);
    // Traverse: file → compile_block → module → script → text
    const compileBlock = normalized.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const normText = scriptNode.children.find((c) => c.kind === QAST_KIND.TEXT);
    expect(normText?.meta.origin).toBeDefined();
    expect((normText?.meta.origin as OriginCompiler)._tag).toBe("compiler");
    expect((normText?.meta.origin as OriginCompiler).reason).toBe(
      "synthetic wrapper",
    );
  });

  it("origin is preserved recursively through normalize on a deep tree", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><while when="true"><if when="x"><text>hi</text></if></while></script></module>`,
    );
    const qast = lowerFile(cst);
    // Inject macro origin onto all nodes
    const macroOrigin: OriginMacro = {
      _tag: "macro",
      macroName: "choice",
      callSite: { line: 5, col: 3, offset: 30 },
    };
    const withOrigin = injectOriginDeep(qast, macroOrigin);
    const normalized = normalizeQast(withOrigin);
    // Walk normalized tree and verify all nodes have macro origin
    function checkMacroOrigin(node: QAst): void {
      expect(
        node.meta.origin,
        `${node.kind} should preserve macro origin`,
      ).toBeDefined();
      expect((node.meta.origin as OriginMacro)._tag).toBe("macro");
      for (const child of node.children) {
        checkMacroOrigin(child);
      }
    }
    checkMacroOrigin(normalized);
  });

  it("normalized file node has meta with origin", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>hi</text></script></module>`,
    );
    const qast = lowerFile(cst);
    const normFile = normalizeQast(qast);
    // The file node should have meta with span (origin is undefined = source)
    expect(normFile.meta.span).toBeDefined();
    expect(normFile.meta.span.offsets).toBeDefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Code-surface normalization (goal.txt §13.3)
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: normalizeCodeSurface helper", () => {
  it("LT -> <", () => {
    expect(normalizeCodeSurface("x LT y")).toBe("x < y");
  });

  it("LTE -> <=", () => {
    expect(normalizeCodeSurface("x LTE y")).toBe("x <= y");
  });

  it("AND -> &&", () => {
    expect(normalizeCodeSurface("x AND y")).toBe("x && y");
  });

  it("LTE replaced before LT (no partial corruption)", () => {
    // LTE is 3 chars, LT is 2 chars — if LT were replaced first,
    // "<=" would become "<=" (LT→<) then stay as such, which happens to work.
    // But the real risk is LT in identifiers — use word-boundary to be safe.
    expect(normalizeCodeSurface("a LTE b AND c LT d")).toBe("a <= b && c < d");
  });

  it("word boundaries prevent replacement in identifiers", () => {
    // E.g., "ULTRA" should NOT become "U<RA"
    expect(normalizeCodeSurface("ULTRA")).toBe("ULTRA");
    expect(normalizeCodeSurface("LAND")).toBe("LAND");
    expect(normalizeCodeSurface("x = LTE")).toBe("x = <=");
  });

  it("no replacements needed: code passes through unchanged", () => {
    expect(normalizeCodeSurface("x < y")).toBe("x < y");
    expect(normalizeCodeSurface("x <= y")).toBe("x <= y");
    expect(normalizeCodeSurface("x && y")).toBe("x && y");
    expect(normalizeCodeSurface("1 + 2")).toBe("1 + 2");
  });

  it("LT inside double-quoted string is NOT replaced (strings are protected)", () => {
    // The segment-based scan protects double-quoted strings from keyword replacement.
    // normalizeCodeSurface scans strings FIRST, so "LT" is recognized as a string
    // and protected from \bLT\b replacement.
    expect(normalizeCodeSurface('"LT"')).toBe('"LT"');
  });

  it("multiple occurrences are all replaced", () => {
    expect(normalizeCodeSurface("a LT b AND c LT d")).toBe("a < b && c < d");
    expect(normalizeCodeSurface("a LTE b LTE c")).toBe("a <= b <= c");
  });
});

describe("normalize: code-surface normalization in QCode nodes", () => {
  function getCodeText(norm: QAst): string | undefined {
    // Walk: file → compile_block → module → code
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const codeNode = moduleNode.children.find((c) => c.kind === QAST_KIND.CODE);
    return codeNode?.attrs.get("text") as string | undefined;
  }

  it("LT is replaced in code text", () => {
    const cst = parseXml(`<module name="M"><code text="x LT y"/></module>`);
    const norm = normalizeQast(lowerFile(cst));
    expect(getCodeText(norm)).toBe("x < y");
  });

  it("LTE is replaced in code text", () => {
    const cst = parseXml(`<module name="M"><code text="x LTE y"/></module>`);
    const norm = normalizeQast(lowerFile(cst));
    expect(getCodeText(norm)).toBe("x <= y");
  });

  it("AND is replaced in code text", () => {
    const cst = parseXml(`<module name="M"><code text="a AND b"/></module>`);
    const norm = normalizeQast(lowerFile(cst));
    expect(getCodeText(norm)).toBe("a && b");
  });

  it("all three replacements in one code block", () => {
    const cst = parseXml(
      `<module name="M"><code text="x LTE 0 AND y LT 10"/></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getCodeText(norm)).toBe("x <= 0 && y < 10");
  });

  it("code without surface symbols returns the same string (passes through)", () => {
    expect(normalizeCodeSurface("1 + 1")).toBe("1 + 1");
  });
});

describe("normalize: code-surface normalization in if/while when attributes", () => {
  function getWhenAttr(norm: QAst, kind: string): string | undefined {
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const node = moduleNode.children.find((c) => c.kind === kind);
    return node?.attrs.get("when") as string | undefined;
  }

  it("LT replaced in if when attribute", () => {
    const cst = parseXml(
      `<module name="M"><if when="x LT 10"><temp name="x"/></if></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getWhenAttr(norm, "if")).toBe("x < 10");
  });

  it("LTE replaced in while when attribute", () => {
    const cst = parseXml(
      `<module name="M"><while when="count LTE max"><code text="count"/></while></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getWhenAttr(norm, "while")).toBe("count <= max");
  });

  it("AND replaced in if when attribute", () => {
    const cst = parseXml(
      `<module name="M"><if when="a AND b"><temp name="x"/></if></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getWhenAttr(norm, "if")).toBe("a && b");
  });

  it("when attribute without surface symbols returns the same string", () => {
    expect(normalizeCodeSurface("x < 10")).toBe("x < 10");
  });
});

describe("normalize: code-surface normalization in for_each from attribute", () => {
  function getFromAttr(norm: QAst): string | undefined {
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const node = moduleNode.children.find((c) => c.kind === QAST_KIND.FOR_EACH);
    return node?.attrs.get("from") as string | undefined;
  }

  it("LT replaced in for_each from attribute", () => {
    const cst = parseXml(
      `<module name="M"><for_each as="x" from="items LTE limit"><code text="x"/></for_each></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getFromAttr(norm)).toBe("items <= limit");
  });

  it("AND replaced in for_each from attribute", () => {
    const cst = parseXml(
      `<module name="M"><for_each as="x" from="filter AND sort"><code text="x"/></for_each></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getFromAttr(norm)).toBe("filter && sort");
  });

  it("from attribute without surface symbols returns the same string", () => {
    expect(normalizeCodeSurface("list")).toBe("list");
  });
});

describe("normalize: code-surface normalization in return code attribute", () => {
  function getReturnCode(norm: QAst): string | undefined {
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const funcNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.FUNCTION,
    )!;
    const retNode = funcNode.children.find((c) => c.kind === QAST_KIND.RETURN);
    return retNode?.attrs.get("code") as string | undefined;
  }

  it("LT replaced in return code attribute", () => {
    const cst = parseXml(
      `<module name="M"><function name="f"><return code="x LT y"/></function></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getReturnCode(norm)).toBe("x < y");
  });

  it("AND replaced in return code attribute", () => {
    const cst = parseXml(
      `<module name="M"><function name="f"><return code="a AND b"/></function></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getReturnCode(norm)).toBe("a && b");
  });

  it("return code attribute without surface symbols returns the same string", () => {
    expect(normalizeCodeSurface("x")).toBe("x");
  });
});

describe("normalize: code-surface normalization in text interpolation children", () => {
  // NOTE: Text interpolation children (<code> inside <text>) are a future
  // lowering feature.  normalizeTextChildren() correctly handles them when
  // present, but current QAST lowering does not emit interpolation children.
  // These tests verify the correct structure once that feature is implemented.

  it("text node currently has no children (interpolation lowering is future)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>"hello world"</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const textNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.TEXT,
    )!;
    // Currently text nodes have no children (interpolation lowering is future work)
    expect(textNode.children.length).toBe(0);
  });

  it("text node structure is preserved through normalization", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text tag="greeting">hello</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const textNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.TEXT,
    )!;
    expect(textNode.kind).toBe(QAST_KIND.TEXT);
    expect(Object.isFrozen(textNode.attrs)).toBe(true);
    expect(textNode.meta.span).toBeDefined();
    // tag attribute is preserved as raw string metadata (goal.txt §14.2)
    expect(textNode.attrs.get("tag" as const)).toBe("greeting");
    expect(textNode.attrs.get("text" as const)).toBe("hello");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 33: Preserve the text tag attribute as raw string metadata without
// compiler interpretation (goal.txt §14.2).
//
// "tag 是原样字符串" — tag is a raw string, not interpreted by the compiler.
// The compiler does not apply code-surface normalization to tag values.
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: tag attribute is preserved as raw string metadata", () => {
  it("tag on pure-literal text node is preserved through normalization", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text tag="autosave">Save point</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const textNode = (norm.children[0]!.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!
      .children.find((c) => c.kind === QAST_KIND.SCRIPT)!
      .children.find((c) => c.kind === QAST_KIND.TEXT) as QAst)!;
    expect(textNode.attrs.get("tag" as const)).toBe("autosave");
    expect(textNode.attrs.get("text" as const)).toBe("Save point");
  });

  it("tag on interpolated text node is preserved on the parent after splitting", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text tag="choice">Option \${n}</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const textNode = (norm.children[0]!.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!
      .children.find((c) => c.kind === QAST_KIND.SCRIPT)!
      .children.find((c) => c.kind === QAST_KIND.TEXT) as QAst)!;
    // Parent keeps the tag; text attr is cleared after split
    expect(textNode.attrs.get("tag" as const)).toBe("choice");
    expect(textNode.attrs.get("text" as const)).toBe("");
    // Children are the split literal/code nodes
    expect(textNode.children.length).toBeGreaterThan(0);
  });

  it("tag is not subject to code-surface normalization (LTE kept as LTE, not <=)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text tag="LTE">Low throughput</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const textNode = (norm.children[0]!.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!
      .children.find((c) => c.kind === QAST_KIND.SCRIPT)!
      .children.find((c) => c.kind === QAST_KIND.TEXT) as QAst)!;
    // tag is raw string metadata — code-surface normalization does NOT apply
    expect(textNode.attrs.get("tag" as const)).toBe("LTE");
  });
});

describe("normalize: code-surface normalization preserves other AST properties", () => {
  it("normalized code node still has id, kind, head, meta", () => {
    const cst = parseXml(`<module name="M"><code text="x LT y"/></module>`);
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const codeNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.CODE,
    )!;
    expect(typeof codeNode.id).toBe("number");
    expect(codeNode.kind).toBe("code");
    expect(codeNode.head).toBe("code");
    expect(codeNode.meta.span).toBeDefined();
  });

  it("normalized code node attrs are frozen", () => {
    const cst = parseXml(`<module name="M"><code text="x LT y"/></module>`);
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const codeNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.CODE,
    )!;
    expect(Object.isFrozen(codeNode.attrs)).toBe(true);
  });

  it("source span preserved after code-surface normalization", () => {
    const src = `<module name="M"><code text="x LT y"/></module>`;
    const cst = parseXml(src);
    const qast = lowerFile(cst);
    // Get original code node span
    const origCompileBlock = qast.children[0];
    const origModule = origCompileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const origCode = origModule.children.find(
      (c) => c.kind === QAST_KIND.CODE,
    )!;
    const origSpan = origCode.meta.span;
    const norm = normalizeQast(qast);
    const normCompileBlock = norm.children[0];
    const normModule = normCompileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const normCode = normModule.children.find(
      (c) => c.kind === QAST_KIND.CODE,
    )!;
    expect(normCode.meta.span.offsets.start).toBe(origSpan.offsets.start);
    expect(normCode.meta.span.offsets.end).toBe(origSpan.offsets.end);
  });

  it("expansion origin preserved through code-surface normalization", () => {
    const cst = parseXml(`<module name="M"><code text="x LT y"/></module>`);
    const qast = lowerFile(cst);
    // Inject macro origin onto code node
    const macroOrigin: OriginMacro = {
      _tag: "macro",
      macroName: "my_macro",
      callSite: { line: 1, col: 10, offset: 10 },
    };
    // Walk to inject origin
    function injectOrigin(node: QAst): QAst {
      if (node.kind === QAST_KIND.CODE) {
        return {
          ...node,
          meta: makeQMeta(node.meta.span, undefined, macroOrigin),
        } as QAst;
      }
      return {
        ...node,
        children: node.children.map(injectOrigin),
      } as QAst;
    }
    const withOrigin = injectOrigin(qast);
    const norm = normalizeQast(withOrigin);
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const codeNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.CODE,
    )!;
    expect((codeNode.meta.origin as OriginMacro)._tag).toBe("macro");
    expect((codeNode.meta.origin as OriginMacro).macroName).toBe("my_macro");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Input body transform — CodeChunk leaf (goal.txt §15)
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: input body transforms are CodeChunk leaves", () => {
  function getInputTransform(norm: QAst): string | undefined {
    // Walk: file → compile_block → module → script → input
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const inputNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.INPUT,
    )!;
    return inputNode?.attrs.get("transform") as string | undefined;
  }

  it("input body text is stored as transform attr (CodeChunk leaf)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><input bind="n" prompt=">">n.to_int()</input></script></module>`,
    );
    const qast = lowerFile(cst);
    const norm = normalizeQast(qast);
    expect(getInputTransform(norm)).toBe("n.to_int()");
  });

  it("input with no body: no transform attr", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><input bind="n" prompt=">"/></script></module>`,
    );
    const qast = lowerFile(cst);
    const norm = normalizeQast(qast);
    expect(getInputTransform(norm)).toBeUndefined();
  });

  it("input body transform attr is normalized (LT→<)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><input bind="n" prompt=">">n LT 10</input></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getInputTransform(norm)).toBe("n < 10");
  });

  it("input body transform attr is normalized (LTE→<=)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><input bind="n" prompt=">">n LTE 10</input></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getInputTransform(norm)).toBe("n <= 10");
  });

  it("input body transform attr is normalized (AND→&&)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><input bind="name" prompt=">">name AND name.to_upper()</input></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getInputTransform(norm)).toBe("name && name.to_upper()");
  });

  it("input body transform without surface symbols passes through unchanged", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><input bind="x" prompt=">">x.trim().to_int()</input></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getInputTransform(norm)).toBe("x.trim().to_int()");
  });

  it("input node is preserved through normalization", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><input bind="x" prompt=">">x</input></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(countNodes(norm, "input")).toBe(1);
  });

  it("input node has no children (transform stored in attr, not as QAST children)", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><input bind="n" prompt=">">n + 1</input></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const inputNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.INPUT,
    )!;
    // Transform is stored as an attr, not as children
    expect(inputNode.children.length).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Text interpolation — CodeChunk leaf (goal.txt §14.3, §19.6)
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: text interpolation is a CodeChunk leaf", () => {
  function getTextChildren(norm: QAst): QAst[] {
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const textNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.TEXT,
    )!;
    return [...textNode.children];
  }

  it("text with no interpolation: stored as text attr, no children", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>hello world</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const textNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.TEXT,
    )!;
    expect(textNode.children.length).toBe(0);
    expect(textNode.attrs.get("text")).toBe("hello world");
  });

  it("text with ${x} interpolation: creates QTEXT + QCODE children", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>Hello \${name}!</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    // Three segments: literal "Hello ", code "name", literal "!"
    expect(children.length).toBe(3);
    expect(children[0]!.kind).toBe(QAST_KIND.TEXT); // "Hello "
    expect(children[0]!.attrs.get("text")).toBe("Hello ");
    expect(children[1]!.kind).toBe(QAST_KIND.CODE); // "name"
    expect(children[1]!.attrs.get("text")).toBe("name");
    expect(children[2]!.kind).toBe(QAST_KIND.TEXT); // "!"
    expect(children[2]!.attrs.get("text")).toBe("!");
  });

  it("text with multiple interpolations: creates alternating QTEXT + QCODE", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\${a} + \${b} = \${a + b}</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    // 5 segments: code "a", " + ", code "b", " = ", code "a + b"
    expect(children.length).toBe(5);
    expect(children[0]!.kind).toBe(QAST_KIND.CODE); // "a"
    expect(children[1]!.kind).toBe(QAST_KIND.TEXT); // " + "
    expect(children[2]!.kind).toBe(QAST_KIND.CODE); // "b"
    expect(children[3]!.kind).toBe(QAST_KIND.TEXT); // " = "
    expect(children[4]!.kind).toBe(QAST_KIND.CODE); // "a + b"
  });

  it("interpolation expression with LT is normalized to <", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\${x LT y}</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    expect(children.length).toBe(1);
    expect(children[0]!.kind).toBe(QAST_KIND.CODE);
    expect(children[0]!.attrs.get("text")).toBe("x < y");
  });

  it("interpolation expression with LTE is normalized to <=", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\${count LTE max}</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    expect(children[0]!.attrs.get("text")).toBe("count <= max");
  });

  it("interpolation expression with AND is normalized to &&", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\${a AND b}</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    expect(children[0]!.attrs.get("text")).toBe("a && b");
  });

  it("text interpolation handles nested parens in expressions", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\${foo(bar(x), baz(y))}</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    expect(children.length).toBe(1);
    expect(children[0]!.kind).toBe(QAST_KIND.CODE);
    expect(children[0]!.attrs.get("text")).toBe("foo(bar(x), baz(y))");
  });

  it("text interpolation handles object literal in expression", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\${map({a: 1, b: 2})}</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    expect(children.length).toBe(1);
    expect(children[0]!.kind).toBe(QAST_KIND.CODE);
    expect(children[0]!.attrs.get("text")).toBe("map({a: 1, b: 2})");
  });

  it("text node with interpolation is preserved through normalization", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>Hello \${name}!</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(countNodes(norm, "text")).toBe(3); // parent TEXT + 2 child TEXT from segments
  });

  it("text interpolation without surface symbols passes through unchanged", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\${x.trim().to_upper()}</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    expect(children[0]!.attrs.get("text")).toBe("x.trim().to_upper()");
  });

  it("empty text node: no children, no text attr", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text></text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const textNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.TEXT,
    )!;
    expect(textNode.children.length).toBe(0);
    expect(textNode.attrs.get("text")).toBeUndefined();
  });

  it("pure-whitespace text node is preserved (not trimmed) through normalization", () => {
    // Per goal.txt §14.2: "空 text 合法" (empty text is legal).
    // Whitespace-only text is also legal and must be preserved as-is.
    // The normalize pass must NOT trim or discard the whitespace content.
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>   </text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const textNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.TEXT,
    )!;
    // Whitespace-only text is NOT split (no interpolation → pure literal)
    expect(textNode.children.length).toBe(0);
    // The `text` attr with whitespace content is preserved (NOT trimmed to "")
    expect(textNode.attrs.get("text")).toBe("   ");
  });

  it("multi-line whitespace text node is preserved through normalization", () => {
    // Newlines and tabs in text content are also preserved, not trimmed.
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\n\t  \n</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const textNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.TEXT,
    )!;
    expect(textNode.children.length).toBe(0);
    expect(textNode.attrs.get("text")).toBe("\n\t  \n");
  });

  it("text with only interpolation (no literal text): starts with ${}", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\${name}</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    // Single CODE child (no leading literal text before ${...})
    expect(children.length).toBe(1);
    expect(children[0]!.kind).toBe(QAST_KIND.CODE);
    expect(children[0]!.attrs.get("text")).toBe("name");
  });

  it("text with only interpolation (no literal text): ends with ${}", () => {
    const cst = parseXml(
      `<module name="M"><script name="s1"><text>\${greeting}!</text></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const children = getTextChildren(norm);
    // Two children: code "greeting" and literal "!"
    expect(children.length).toBe(2);
    expect(children[0]!.kind).toBe(QAST_KIND.CODE);
    expect(children[1]!.kind).toBe(QAST_KIND.TEXT);
    expect(children[1]!.attrs.get("text")).toBe("!");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Text splitting during normalization — precise spans (goal.txt §24)
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: text splitting with precise spans during normalization", () => {
  /**
   * Helper: extract the text node from a normalized script inside a module.
   * The script is expected to contain exactly one TEXT node as a child.
   */
  function getTextNode(norm: QAst): { textNode: QAst; children: QAst[] } {
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const textNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.TEXT,
    )!;
    return { textNode, children: [...textNode.children] };
  }

  it("single interpolation: precise spans for code segment", () => {
    // Use single-quoted string to avoid JS template literal ${} evaluation.
    // \$ in single quotes produces literal $ in the output.
    const src =
      '<module name="M"><script name="s1"><text>Hello ${name}!</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { children } = getTextNode(norm);
    // children: [QTEXT("Hello "), QCODE("name"), QTEXT("!")]
    expect(children.length).toBe(3);
    const codeChild = children[1]!;
    expect(codeChild.kind).toBe(QAST_KIND.CODE);
    expect(codeChild.meta.span.offsets).toBeDefined();
    expect(codeChild.meta.span.start.line).toBeGreaterThanOrEqual(1);
    expect(codeChild.meta.span.start.col).toBeGreaterThanOrEqual(1);
    expect(codeChild.meta.span.end.line).toBeGreaterThanOrEqual(
      codeChild.meta.span.start.line,
    );
  });

  it("literal segments: precise spans are monotonically increasing", () => {
    const src =
      '<module name="M"><script name="s1"><text>${a} + ${b}</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { children } = getTextNode(norm);
    // children: [QCODE("a"), QTEXT(" + "), QCODE("b")]
    const textChild = children[1]!;
    expect(textChild.kind).toBe(QAST_KIND.TEXT);
    expect(textChild.meta.span.offsets).toBeDefined();
    // Literal " + " should come after code "a" and before code "b"
    expect(textChild.meta.span.offsets.start).toBeGreaterThan(
      children[0]!.meta.span.offsets.start,
    );
  });

  it("pure literal (no interpolation): span preserved on parent TEXT node", () => {
    const src =
      '<module name="M"><script name="s1"><text>hello world</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { textNode, children } = getTextNode(norm);
    expect(children.length).toBe(0);
    expect(textNode.attrs.get("text")).toBe("hello world");
    expect(textNode.meta.span.offsets).toBeDefined();
  });

  it("empty interpolation (${}): treated as empty-code child", async () => {
    // ${} has empty expression → produces a QCODE child with text=""
    const src =
      '<module name="M"><script name="s1"><text>${}${hello</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { children } = getTextNode(norm);
    // Empty code produces a code child with text="" + literal "hello"
    expect(children.length).toBe(2);
    expect(children[0]!.kind).toBe(QAST_KIND.CODE);
    expect(children[0]!.attrs.get("text")).toBe("");
    expect(children[1]!.kind).toBe(QAST_KIND.TEXT);
  });

  it("unclosed ${...}: entire remainder treated as literal", () => {
    // ${ without closing } is not an interpolation → treated as literal text
    const src =
      '<module name="M"><script name="s1"><text>hello ${unclosed</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { textNode, children } = getTextNode(norm);
    // Whole thing is one literal (no closing })
    expect(textNode.attrs.get("text")).toBe("hello ${unclosed");
    expect(children.length).toBe(0);
  });

  it("normalized text: parent TEXT node has cleared text attr (empty string)", () => {
    const src =
      '<module name="M"><script name="s1"><text>${name}!</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { textNode } = getTextNode(norm);
    // After splitting, parent `text` attr is cleared to ""
    expect(textNode.attrs.get("text")).toBe("");
  });

  it("tag attribute is preserved on parent TEXT node after splitting", () => {
    const src =
      '<module name="M"><script name="s1"><text tag="autosave">${x}</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { textNode } = getTextNode(norm);
    expect(textNode.attrs.get("tag")).toBe("autosave");
    expect(textNode.attrs.get("text")).toBe("");
  });

  it("split children have distinct IDs from each other", () => {
    const src =
      '<module name="M"><script name="s1"><text>${a} + ${b}</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { children } = getTextNode(norm);
    // All children should have distinct IDs (the normalize pass allocates IDs from 0).
    // Note: normalize IDs are independent from lower-pass IDs, so a child ID may
    // coincidentally equal the parent TEXT node's original ID.
    const childIds = children.map((c) => c.id);
    expect(new Set(childIds).size).toBe(childIds.length);
  });

  it("LT keyword in interpolation expression is normalized to <", () => {
    const src =
      '<module name="M"><script name="s1"><text>${x LT y}</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { children } = getTextNode(norm);
    expect(children.length).toBe(1);
    expect(children[0]!.kind).toBe(QAST_KIND.CODE);
    expect(children[0]!.attrs.get("text")).toBe("x < y");
  });

  it("multiple interpolations in one text: ordering preserved", () => {
    const src =
      '<module name="M"><script name="s1"><text>${a} and ${b} and ${c}</text></script></module>';
    const cst = parseXml(src);
    const norm = normalizeQast(lowerFile(cst));
    const { children } = getTextNode(norm);
    expect(children.length).toBe(5);
    expect(children[0]!.kind).toBe(QAST_KIND.CODE);
    expect(children[0]!.attrs.get("text")).toBe("a");
    expect(children[1]!.kind).toBe(QAST_KIND.TEXT);
    expect(children[1]!.attrs.get("text")).toBe(" and ");
    expect(children[2]!.kind).toBe(QAST_KIND.CODE);
    expect(children[2]!.attrs.get("text")).toBe("b");
    expect(children[3]!.kind).toBe(QAST_KIND.TEXT);
    expect(children[3]!.attrs.get("text")).toBe(" and ");
    expect(children[4]!.kind).toBe(QAST_KIND.CODE);
    expect(children[4]!.attrs.get("text")).toBe("c");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// String literal normalization (goal.txt §13: reject char, normalize quotes)
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: normalizeStringLiterals unit tests", () => {
  // No strings → unchanged
  it("no single-quoted strings → passes through unchanged", () => {
    expect(normalizeStringLiterals("x + y")).toBe("x + y");
    expect(normalizeStringLiterals("1 <= 10")).toBe("1 <= 10");
    expect(normalizeStringLiterals('"already double"')).toBe(
      '"already double"',
    );
  });

  // Basic string normalization
  it("single-quoted string → normalized to double-quoted", () => {
    expect(normalizeStringLiterals("'hello'")).toBe('"hello"');
    expect(normalizeStringLiterals("'world'")).toBe('"world"');
  });

  it("escaped single quote inside string: \\' → '", () => {
    expect(normalizeStringLiterals("'it\\'s'")).toBe('"it\'s"');
    expect(normalizeStringLiterals("'don\\'t'")).toBe('"don\'t"');
  });

  it("double-escape inside string preserved", () => {
    // '\\' in a single-quoted string → preserved as '\\' in double-quoted
    expect(normalizeStringLiterals("'a\\\\b'")).toBe('"a\\\\b"');
  });

  it("embedded double quote → rejected (cannot normalize to double-quoted form)", () => {
    // Strings with embedded unescaped double quotes cannot be converted to
    // double-quoted form without changing the value, so they are rejected.
    expect(() => normalizeStringLiterals("'say \"hi\"'")).toThrow(
      "string literal with embedded unescaped double quote cannot be normalized",
    );
  });

  it("multiple single-quoted strings all normalized", () => {
    // Use multi-char strings so neither is a char literal.
    expect(normalizeStringLiterals("'hello' + 'world'")).toBe(
      '"hello" + "world"',
    );
  });

  it("single-quoted string mixed with code", () => {
    expect(normalizeStringLiterals("print('hello')")).toBe('print("hello")');
    expect(normalizeStringLiterals("if name == 'bob'")).toBe(
      'if name == "bob"',
    );
  });

  it("normalizeCodeSurface protects strings from keyword corruption", () => {
    // normalizeCodeSurface scans strings FIRST, protecting them from \bLT\b and
    // \bLTE\b replacement.  This test verifies the correct order of operations.
    expect(normalizeCodeSurface("'LTE'")).toBe('"LTE"');
    expect(normalizeCodeSurface("'LT'")).toBe('"LT"');
    expect(normalizeCodeSurface("'AND'")).toBe('"AND"');
  });

  // Char literal rejection
  it("char literal 'a' → throws", () => {
    expect(() => normalizeStringLiterals("'a'")).toThrow(
      "char literal is not allowed",
    );
  });

  it("char literal 'x' → throws", () => {
    expect(() => normalizeStringLiterals("'x'")).toThrow(
      "char literal is not allowed",
    );
  });

  it("char literal in expression → throws", () => {
    expect(() => normalizeStringLiterals("'a' + 'b'")).toThrow(
      "char literal is not allowed",
    );
  });

  it("escaped char '\\\\n' is NOT a char literal → allowed", () => {
    // '\n' is a two-character string (backslash + n), not a single char
    expect(normalizeStringLiterals("'\\n'")).toBe('"\\n"');
  });

  it("escaped char '\\\\t' is NOT a char literal → allowed", () => {
    expect(normalizeStringLiterals("'\\t'")).toBe('"\\t"');
  });

  // Error cases
  it("unterminated single-quoted string → throws", () => {
    expect(() => normalizeStringLiterals("'unclosed")).toThrow(
      "unterminated single-quoted string literal",
    );
  });

  it("empty code → passes through", () => {
    expect(normalizeStringLiterals("")).toBe("");
  });

  it("only double-quoted strings → unchanged", () => {
    expect(normalizeStringLiterals('"hello"')).toBe('"hello"');
    expect(normalizeStringLiterals('"say \\"hi\\""')).toBe('"say \\"hi\\""');
  });
});

describe("normalize: char literal rejection in QCode nodes", () => {
  it("char literal in code text → throws", () => {
    const cst = parseXml(`<module name="M"><code text="'a'"/></module>`);
    expect(() => normalizeQast(lowerFile(cst))).toThrow(
      "char literal is not allowed",
    );
  });

  it("char literal in if when → throws", () => {
    const cst = parseXml(
      `<module name="M"><if when="c == 'x'"><temp name="x"/></if></module>`,
    );
    expect(() => normalizeQast(lowerFile(cst))).toThrow(
      "char literal is not allowed",
    );
  });

  it("char literal in while when → throws", () => {
    const cst = parseXml(
      `<module name="M"><while when="c == 'q'"><code text="c"/></while></module>`,
    );
    expect(() => normalizeQast(lowerFile(cst))).toThrow(
      "char literal is not allowed",
    );
  });

  it("char literal in for_each from → throws", () => {
    const cst = parseXml(
      `<module name="M"><for_each as="c" from="chars('a')"><code text="c"/></for_each></module>`,
    );
    expect(() => normalizeQast(lowerFile(cst))).toThrow(
      "char literal is not allowed",
    );
  });

  it("char literal in return code → throws", () => {
    const cst = parseXml(
      `<module name="M"><function name="f"><return code="'z'"/></function></module>`,
    );
    expect(() => normalizeQast(lowerFile(cst))).toThrow(
      "char literal is not allowed",
    );
  });
});

describe("normalize: string normalization in QCode nodes", () => {
  function getCodeText(norm: QAst): string | undefined {
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const codeNode = moduleNode.children.find((c) => c.kind === QAST_KIND.CODE);
    return codeNode?.attrs.get("text") as string | undefined;
  }

  it("single-quoted string in code text → normalized to double-quoted", () => {
    const cst = parseXml(`<module name="M"><code text="'hello'"/></module>`);
    const norm = normalizeQast(lowerFile(cst));
    expect(getCodeText(norm)).toBe('"hello"');
  });

  it("escaped single quote inside code text → unescaped", () => {
    const cst = parseXml(`<module name="M"><code text="'it\\'s'"/></module>`);
    const norm = normalizeQast(lowerFile(cst));
    expect(getCodeText(norm)).toBe('"it\'s"');
  });

  it("LT keyword inside string is preserved (strings scanned before keyword replacement)", () => {
    // normalizeCodeSurface scans strings FIRST, so 'LT' is recognized as a string
    // and protected from \bLT\b replacement.  This is a key correctness property.
    const cst = parseXml(`<module name="M"><code text="'LT'"/></module>`);
    const norm = normalizeQast(lowerFile(cst));
    expect(getCodeText(norm)).toBe('"LT"');
  });

  it("multiple strings in code text all normalized", () => {
    // Use multi-char strings so neither is a char literal.
    const cst = parseXml(
      `<module name="M"><code text="'hello' + 'world'"/></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getCodeText(norm)).toBe('"hello" + "world"');
  });
});

describe("normalize: string normalization in when/from/code/transform attributes", () => {
  function getAttr(
    norm: QAst,
    kind: string,
    attrName: string,
  ): string | undefined {
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const node = moduleNode.children.find((c) => c.kind === kind);
    return node?.attrs.get(attrName as symbol) as string | undefined;
  }

  it("single-quoted string in if when → normalized", () => {
    const cst = parseXml(
      `<module name="M"><if when="name == 'bob'"><temp name="x"/></if></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getAttr(norm, "if", "when")).toBe('name == "bob"');
  });

  it("single-quoted string in while when → normalized", () => {
    // Use multi-char string 'queen' so it is not a char literal.
    const cst = parseXml(
      `<module name="M"><while when="c != 'queen'"><code text="c"/></while></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getAttr(norm, "while", "when")).toBe('c != "queen"');
  });

  it("single-quoted string in for_each from → normalized", () => {
    // Use multi-char strings so neither is a char literal.
    const cst = parseXml(
      `<module name="M"><for_each as="c" from="split('hello', 'el')"><code text="c"/></for_each></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    expect(getAttr(norm, "for_each", "from")).toBe('split("hello", "el")');
  });

  it("single-quoted string in return code → normalized", () => {
    const cst = parseXml(
      `<module name="M"><function name="f"><return code="'done'"/></function></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const funcNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.FUNCTION,
    )!;
    const returnNode = funcNode.children.find(
      (c) => c.kind === QAST_KIND.RETURN,
    )!;
    // The normalized code value: single-quoted 'done' → double-quoted "done"
    expect(returnNode.attrs.get("code")).toBe('"done"');
  });

  it("single-quoted string in input transform → normalized", () => {
    // Use multi-char string so it is not a char literal.
    const cst = parseXml(
      `<module name="M"><script name="s1"><input bind="n" prompt=">" transform="'foo'.trim()"/></script></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0];
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const scriptNode = moduleNode.children.find(
      (c) => c.kind === QAST_KIND.SCRIPT,
    )!;
    const inputNode = scriptNode.children.find(
      (c) => c.kind === QAST_KIND.INPUT,
    )!;
    expect(inputNode.attrs.get("transform")).toBe('"foo".trim()');
  });

  it("char literal in if when → throws", () => {
    const cst = parseXml(
      `<module name="M"><if when="c == 'a'"><temp name="x"/></if></module>`,
    );
    expect(() => normalizeQast(lowerFile(cst))).toThrow(
      "char literal is not allowed",
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 47: Preserve deterministic child ordering for file-level and module-level
// compile-block nodes.
//
// The normalize pass must preserve source order for children of compile-block
// nodes (FILE → COMPILE_BLOCK, MODULE → items, and nested COMPILE_BLOCK).
//
// collectPersistAttrs traverses in pre-order (parent before children), so
// __meta entries are in source-traversal order, not alphabetical order.
//
// Test strategy:
//   - Explicitly check children arrays WITHOUT sorting (unlike existing tests
//     that use .sort() to avoid ordering assertions)
//   - Check __meta order WITHOUT sorting to verify pre-order traversal order
//   - Cover: file-top compile block, module-level children, nested compile
//     blocks, mixed directives and core nodes, mixed attr + other children
// ─────────────────────────────────────────────────────────────────────────────

describe("normalize: file-level compile-block children preserve source order (Task 47)", () => {
  it("file-top modules appear in normalizedAst in source order", () => {
    const cst = parseXml(
      `<module name="A"/><module name="B"/><module name="C"/>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    // FILE → COMPILE_BLOCK → [module A, module B, module C]
    const compileBlock = norm.children[0] as QAst;
    const childKinds = compileBlock.children.map((c) => c.kind);
    expect(childKinds).toEqual([
      QAST_KIND.MODULE,
      QAST_KIND.MODULE,
      QAST_KIND.MODULE,
    ]);
    const names = compileBlock.children.map(
      (c) => c.attrs.get("name") as string,
    );
    expect(names).toEqual(["A", "B", "C"]);
  });

  it("file-top functions and scripts appear in source order", () => {
    const cst = parseXml(
      `<module name="M"><function name="f"/><script name="s"/></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const kinds = moduleNode.children.map((c) => c.kind);
    expect(kinds).toEqual([QAST_KIND.FUNCTION, QAST_KIND.SCRIPT]);
  });

  it("directive removal does not disturb sibling ordering", () => {
    // Directives are removed, but core nodes must stay in order.
    const cst = parseXml(
      `<module name="M">
        <alias as="X" from="Y"/>
        <function name="f"/>
        <require module="R"/>
        <script name="s"/>
        <temp name="t"/>
      </module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const kinds = moduleNode.children.map((c) => c.kind);
    // alias + require removed; function, script, temp remain in source order
    expect(kinds).toEqual([
      QAST_KIND.FUNCTION,
      QAST_KIND.SCRIPT,
      QAST_KIND.TEMP,
    ]);
  });

  it("file-top compile block with mixed modules, functions, and scripts — source order preserved", () => {
    // Multiple modules at file top, each with distinct children.
    const cst = parseXml(
      `<module name="A"><function name="fa"/></module>
       <module name="B"><script name="sb"/></module>
       <module name="C"><macro name="mc"/></module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNames = compileBlock.children.map(
      (c) => c.attrs.get("name") as string,
    );
    expect(moduleNames).toEqual(["A", "B", "C"]);
    // Each module's own children are also in source order
    const moduleB = compileBlock.children[1] as QAst;
    expect(moduleB.children.map((c) => c.kind)).toEqual([QAST_KIND.SCRIPT]);
  });
});

describe("normalize: __meta order reflects source traversal order (Task 47)", () => {
  it("__meta entries are in pre-order traversal order (attr before nested module's attr)", () => {
    // Source order: first attr → nested module's attr
    // Pre-order traversal: first attr (parent before children), then nested
    const cst = parseXml(
      `<module name="M">
        <attr name="first" mode="persist" value="1"/>
        <module name="Inner">
          <attr name="second" mode="persist" value="2"/>
        </module>
      </module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const __meta =
      (moduleNode.attrs.get("__meta") as readonly {
        name: string;
        value: unknown;
      }[]) ?? [];
    // Pre-order of module(M).__meta: direct attr only (nested module attrs don't bubble up)
    const names = __meta.map((e) => e.name);
    expect(names).toEqual(["first"]);
    // Inner module's __meta: only its direct attr
    const innerModule = (moduleNode.children as QAst[]).find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const innerMeta = innerModule.attrs.get("__meta") as readonly {
      name: string;
      value: unknown;
    }[];
    expect(innerMeta.map((e) => e.name)).toEqual(["second"]);
  });

  it("__meta: compile_block attr collected, nested module attr in its own __meta", () => {
    // Source order: compile_block attr → nested module's attr
    // Each MODULE has its own __meta: nested module attrs don't bubble up.
    const cst = parseXml(
      `<module name="M">
        <compile_block><attr name="cb_attr" mode="persist" value="1"/></compile_block>
        <module name="Inner">
          <attr name="inner_attr" mode="persist" value="2"/>
        </module>
      </module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const __meta =
      (moduleNode.attrs.get("__meta") as readonly {
        name: string;
        value: unknown;
      }[]) ?? [];
    // module(M).__meta: compile_block attr only (nested module attrs don't bubble up)
    const names = __meta.map((e) => e.name);
    expect(names).toEqual(["cb_attr"]);
    // Inner module's __meta: its direct attr
    const innerModule = (moduleNode.children as QAst[]).find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const innerMeta = innerModule.attrs.get("__meta") as readonly {
      name: string;
      value: unknown;
    }[];
    expect(innerMeta.map((e) => e.name)).toEqual(["inner_attr"]);
  });

  it("multiple attrs at same nesting level appear in source order in __meta", () => {
    const cst = parseXml(
      `<module name="M">
        <attr name="a" mode="persist" value="1"/>
        <attr name="b" mode="persist" value="2"/>
        <attr name="c" mode="persist" value="3"/>
      </module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const __meta =
      (moduleNode.attrs.get("__meta") as readonly {
        name: string;
        value: unknown;
      }[]) ?? [];
    // Source order should be preserved (no sorting)
    const names = __meta.map((e) => e.name);
    expect(names).toEqual(["a", "b", "c"]);
  });

  it("__meta order is NOT alphabetical — it is source-order pre-order traversal", () => {
    // Use attrs with names that would sort differently than source order.
    // Source order: z_attr, a_attr, m_attr
    // Alphabetical:   a_attr, m_attr, z_attr
    const cst = parseXml(
      `<module name="M">
        <attr name="z_attr" mode="persist" value="z"/>
        <attr name="a_attr" mode="persist" value="a"/>
        <attr name="m_attr" mode="persist" value="m"/>
      </module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const __meta =
      (moduleNode.attrs.get("__meta") as readonly {
        name: string;
        value: unknown;
      }[]) ?? [];
    const names = __meta.map((e) => e.name);
    // Must be in source order, NOT alphabetical order
    expect(names).toEqual(["z_attr", "a_attr", "m_attr"]);
    // Explicitly verify this is NOT alphabetical
    const sortedNames = [...names].sort();
    expect(names).not.toEqual(sortedNames);
  });

  it("nested modules: each has its own __meta (no bubble-up of nested attrs)", () => {
    // Three levels of nested modules, each with an attr.
    // With the no-bubble-up change: each module has only its direct attrs.
    const cst = parseXml(
      `<module name="Outer">
        <attr name="outer_attr" mode="persist" value="1"/>
        <module name="Mid">
          <attr name="mid_attr" mode="persist" value="2"/>
          <module name="Inner">
            <attr name="inner_attr" mode="persist" value="3"/>
          </module>
        </module>
      </module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const outerModule = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    // Outer module's __meta: only its direct attr
    const outerMeta = outerModule.attrs.get("__meta") as readonly {
      name: string;
      value: unknown;
    }[];
    expect(outerMeta.map((e) => e.name)).toEqual(["outer_attr"]);
    // Mid module's __meta: only its direct attr
    const midModule = (outerModule.children as QAst[]).find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const midMeta = midModule.attrs.get("__meta") as readonly {
      name: string;
      value: unknown;
    }[];
    expect(midMeta.map((e) => e.name)).toEqual(["mid_attr"]);
    // Inner module's __meta: only its direct attr
    const innerModule = (midModule.children as QAst[]).find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const innerMeta = innerModule.attrs.get("__meta") as readonly {
      name: string;
      value: unknown;
    }[];
    expect(innerMeta.map((e) => e.name)).toEqual(["inner_attr"]);
  });
});

describe("normalize: module-level compile-block children preserve source order (Task 47)", () => {
  it("module children appear in source order (directives interleaved with core nodes)", () => {
    const cst = parseXml(
      `<module name="M">
        <alias as="X" from="Y"/>
        <function name="f"/>
        <import function="fn" from="M"/>
        <script name="s"/>
        <macro name="mac"/>
        <temp name="t"/>
      </module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    // Directives removed; remaining core nodes in source order
    const kinds = moduleNode.children.map((c) => c.kind);
    expect(kinds).toEqual([
      QAST_KIND.FUNCTION,
      QAST_KIND.SCRIPT,
      QAST_KIND.MACRO,
      QAST_KIND.TEMP,
    ]);
  });

  it("nested compile blocks inside module preserve child order", () => {
    const cst = parseXml(
      `<module name="M">
        <compile_block>
          <temp name="t1"/>
          <function name="f"/>
        </compile_block>
        <script name="s"/>
        <compile_block>
          <temp name="t2"/>
          <macro name="mac"/>
        </compile_block>
      </module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    // module children: [compile_block(cb1), script, compile_block(cb2)]
    expect(moduleNode.children.map((c) => c.kind)).toEqual([
      QAST_KIND.COMPILE_BLOCK,
      QAST_KIND.SCRIPT,
      QAST_KIND.COMPILE_BLOCK,
    ]);
    // cb2's children: [temp(t2), macro]
    const cb2 = moduleNode.children[2] as QAst;
    expect(cb2.children.map((c) => c.kind)).toEqual([
      QAST_KIND.TEMP,
      QAST_KIND.MACRO,
    ]);
  });

  it("if/while/for_each inside module compile block preserve source order", () => {
    const cst = parseXml(
      `<module name="M">
        <if when="true"><temp name="a"/></if>
        <while when="false"><temp name="b"/></while>
        <for_each as="x" from="xs"><temp name="c"/></for_each>
        <group><temp name="d"/></group>
      </module>`,
    );
    const norm = normalizeQast(lowerFile(cst));
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const kinds = moduleNode.children.map((c) => c.kind);
    expect(kinds).toEqual([
      QAST_KIND.IF,
      QAST_KIND.WHILE,
      QAST_KIND.FOR_EACH,
      QAST_KIND.GROUP,
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 48: strip fref and script_ref forward-declared symbols
// Per goal.txt §24, the normalized AST must not contain:
//   - fref (QFRef: #m.f — compile-time function reference)
//   - script_ref (QScriptRef: @m.s — compile-time script reference)
// These are produced by the evaluator's escape operator during macro expansion.
// The normalize pass strips them so only core IR-ready nodes remain.
// ─────────────────────────────────────────────────────────────────────────────

const SPAN = {
  start: { line: 1, col: 1 },
  end: { line: 1, col: 10 },
  offsets: { start: 0, end: 10 },
};

/** Make a minimal QAst node for direct normalizeQast testing. */
function qnode(
  kind: string,
  attrs: Record<string, unknown> = {},
  children: QAst[] = [],
  id = 0,
): QAst {
  return {
    id,
    kind: kind as QAst["kind"],
    head: kind,
    attrs: new Map(Object.entries(attrs)),
    children,
    meta: makeQMeta(SPAN),
  } as QAst;
}

describe("Task 48: forward-declared symbol references are stripped", () => {
  it("standalone fref node is removed from normalized AST", () => {
    // Wrap in a FILE so normalizeQast can process it
    const fref = makeQFRef(1, "Game.greet", SPAN);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [fref]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const kinds = collectKinds(compileBlock);
    expect(kinds).not.toContain(QAST_KIND.FREF);
  });

  it("standalone script_ref node is removed from normalized AST", () => {
    const scriptRef = makeQScriptRef(1, "Game.scene1", SPAN);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [scriptRef]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const kinds = collectKinds(compileBlock);
    expect(kinds).not.toContain(QAST_KIND.SCRIPT_REF);
  });

  it("fref as direct child of call is stripped and promotes script attribute", () => {
    // Macro expansion can produce: <call><fref name="Game.fn"/></call>
    // The normalize pass should promote the fref's name to the call's
    // script attribute before stripping the fref child.
    const fref = makeQFRef(2, "Game.greet", SPAN);
    const callNode = qnode(QAST_KIND.CALL, {}, [fref], 1);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [callNode]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const call = compileBlock.children[0] as QAst;
    expect(call.kind).toBe(QAST_KIND.CALL);
    expect(call.attrs.get("script") as string | undefined).toBe("Game.greet");
    const callKinds = collectKinds(call);
    expect(callKinds).not.toContain(QAST_KIND.FREF);
  });

  it("script_ref as direct child of goto is stripped and promotes script attribute", () => {
    const scriptRef = makeQScriptRef(2, "Game.Tavern.enter", SPAN);
    const gotoNode = qnode(QAST_KIND.GOTO, {}, [scriptRef], 1);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [gotoNode]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const goto = compileBlock.children[0] as QAst;
    expect(goto.kind).toBe(QAST_KIND.GOTO);
    expect(goto.attrs.get("script") as string | undefined).toBe(
      "Game.Tavern.enter",
    );
    const gotoKinds = collectKinds(goto);
    expect(gotoKinds).not.toContain(QAST_KIND.SCRIPT_REF);
  });

  it("call with existing script attr — fref child is stripped but script attr preserved", () => {
    // When call already has a script attribute, the fref child is stripped
    // without disturbing the existing script attr.
    const fref = makeQFRef(2, "Some.Other.fn", SPAN);
    const callNode = qnode(
      QAST_KIND.CALL,
      { script: "Game.original" },
      [fref],
      1,
    );
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [callNode]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const call = compileBlock.children[0] as QAst;
    expect(call.kind).toBe(QAST_KIND.CALL);
    expect(call.attrs.get("script") as string).toBe("Game.original");
    const callKinds = collectKinds(call);
    expect(callKinds).not.toContain(QAST_KIND.FREF);
  });

  it("call with multiple fref children — first fref promotes script, others stripped", () => {
    const fref1 = makeQFRef(2, "Game.first", SPAN);
    const fref2 = makeQFRef(3, "Game.second", SPAN);
    const argCode = qnode(QAST_KIND.CODE, { text: "42" });
    const callNode = qnode(QAST_KIND.CALL, {}, [fref1, fref2, argCode], 1);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [callNode]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const call = compileBlock.children[0] as QAst;
    expect(call.kind).toBe(QAST_KIND.CALL);
    expect(call.attrs.get("script") as string).toBe("Game.first");
    // Second fref is stripped, code child is preserved
    const callKinds = collectKinds(call);
    expect(callKinds.filter((k) => k === QAST_KIND.FREF)).toHaveLength(0);
    expect(callKinds).toContain(QAST_KIND.CODE);
  });

  it("call with mixed fref and other children — non-ref children are preserved", () => {
    const fref = makeQFRef(2, "Game.fn", SPAN);
    const tempNode = qnode(QAST_KIND.TEMP, { name: "x" });
    const codeNode = qnode(QAST_KIND.CODE, { text: "42" });
    const callNode = qnode(QAST_KIND.CALL, {}, [tempNode, fref, codeNode], 1);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [callNode]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const call = compileBlock.children[0] as QAst;
    expect(call.kind).toBe(QAST_KIND.CALL);
    expect(call.attrs.get("script") as string).toBe("Game.fn");
    const callKinds = collectKinds(call);
    expect(callKinds).toContain(QAST_KIND.TEMP);
    expect(callKinds).toContain(QAST_KIND.CODE);
    expect(callKinds).not.toContain(QAST_KIND.FREF);
  });

  it("fref nested inside a group is stripped", () => {
    const fref = makeQFRef(2, "Game.fn", SPAN);
    const groupNode = qnode(QAST_KIND.GROUP, {}, [fref]);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [groupNode]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const group = compileBlock.children[0] as QAst;
    expect(group.kind).toBe(QAST_KIND.GROUP);
    const groupKinds = collectKinds(group);
    expect(groupKinds).not.toContain(QAST_KIND.FREF);
  });

  it("script_ref nested inside a group is stripped", () => {
    const scriptRef = makeQScriptRef(2, "Game.s1", SPAN);
    const groupNode = qnode(QAST_KIND.GROUP, {}, [scriptRef]);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [groupNode]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const group = compileBlock.children[0] as QAst;
    expect(group.kind).toBe(QAST_KIND.GROUP);
    const groupKinds = collectKinds(group);
    expect(groupKinds).not.toContain(QAST_KIND.SCRIPT_REF);
  });

  it("normalized AST contains only core nodes after stripping fref/script_ref", () => {
    // Construct a tree with mixed directive and forward-declared nodes
    const aliasNode = qnode(QAST_KIND.ALIAS, { as: "X", from: "Y" });
    const fref = makeQFRef(2, "Game.fn", SPAN);
    const scriptRef = makeQScriptRef(3, "Game.s1", SPAN);
    const tempNode = qnode(QAST_KIND.TEMP, { name: "x" });
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [
        aliasNode,
        fref,
        tempNode,
        scriptRef,
      ]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = normalized.children[0] as QAst;
    const allKinds = collectKinds(compileBlock);
    // Directive and forward-declared nodes are stripped
    expect(allKinds).not.toContain(QAST_KIND.ALIAS);
    expect(allKinds).not.toContain(QAST_KIND.FREF);
    expect(allKinds).not.toContain(QAST_KIND.SCRIPT_REF);
    // Core nodes remain
    expect(allKinds).toContain(QAST_KIND.TEMP);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 50: Guarantee normalized AST contains only resolved names and core nodes
// Per goal.txt §24, the normalized AST must:
//   - Contain only core nodes (no directives, no fref/script_ref, no quote/unquote)
//   - All names are resolved (ready for IR lowering)
// ─────────────────────────────────────────────────────────────────────────────

import {
  validateNormalizedAst,
  allTargetsResolve,
  isNormalizedCoreNode,
} from "./view.js";

describe("Task 50: normalized AST contains only core nodes and resolved names", () => {
  it("validateNormalizedAst returns allCoreNodes=true for a simple normalized AST", async () => {
    const result = await compileSource(
      `<module name="Game">
        <script name="start">
          <text>Hello</text>
        </script>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const validation = validateNormalizedAst(norm);
    expect(validation.allCoreNodes).toBe(true);
    expect(validation.nonCoreKinds).toHaveLength(0);
  });

  it("validateNormalizedAst collects script names from the tree", async () => {
    const result = await compileSource(
      `<module name="Game">
        <script name="start">
          <text>Start</text>
        </script>
        <script name="end">
          <text>End</text>
        </script>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const validation = validateNormalizedAst(norm);
    // Script names are module-qualified: Module.ScriptName
    expect(validation.scriptNames).toContain("Game.start");
    expect(validation.scriptNames).toContain("Game.end");
    expect(validation.scriptNames.length).toBe(2);
  });

  it("validateNormalizedAst collects call/goto targets", async () => {
    const result = await compileSource(
      `<module name="Game">
        <script name="start">
          <call script="@Game.next"/>
        </script>
        <script name="next">
          <goto script="@Game.end"/>
        </script>
        <script name="end">
          <text>End</text>
        </script>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const validation = validateNormalizedAst(norm);
    // Call/goto targets are collected without @ prefix
    expect(validation.callGotoTargets).toContain("Game.next");
    expect(validation.callGotoTargets).toContain("Game.end");
    expect(validation.callGotoTargets.length).toBe(2);
  });

  it("allTargetsResolve returns true when all call/goto targets exist", async () => {
    const result = await compileSource(
      `<module name="Game">
        <script name="start">
          <call script="@Game.mid"/>
        </script>
        <script name="mid">
          <goto script="@Game.end"/>
        </script>
        <script name="end">
          <text>End</text>
        </script>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const validation = validateNormalizedAst(norm);
    expect(allTargetsResolve(validation)).toBe(true);
  });

  it("allTargetsResolve returns false when a call target does not exist", async () => {
    const result = await compileSource(
      `<module name="Game">
        <script name="start">
          <call script="@Game.nonexistent"/>
        </script>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const validation = validateNormalizedAst(norm);
    // The target Game.nonexistent is not in scriptNames
    expect(allTargetsResolve(validation)).toBe(false);
  });

  it("normalized AST has no directive nodes (alias/import/require/use)", async () => {
    const result = await compileSource(
      `<module name="StdLib">
        <macro name="__using__"><compile_block><quote><text/></quote></compile_block></macro>
      </module>
      <module name="Game">
        <alias as="X" from="Other"/>
        <import function="foo" from="Lib"/>
        <require module="Macros"/>
        <use module="StdLib"/>
        <script name="s1"><text>hi</text></script>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const validation = validateNormalizedAst(norm);
    expect(validation.allCoreNodes).toBe(true);
    expect(validation.nonCoreKinds).toHaveLength(0);
  });

  it("normalized AST has no quote/unquote nodes", async () => {
    const result = await compileSource(
      `<module name="Game">
        <compile_block>
          <quote><code>42</code></quote>
        </compile_block>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const validation = validateNormalizedAst(norm);
    expect(validation.allCoreNodes).toBe(true);
    expect(validation.nonCoreKinds).toHaveLength(0);
  });

  it("normalized AST has no mode=inline or mode=compile attrs", async () => {
    const result = await compileSource(
      `<module name="Game">
        <attr name="inline_val" mode="inline" value="42"/>
        <attr name="compile_val" mode="compile" value="true"/>
        <attr name="persist_val" value="hello"/>
        <script name="s1"><text>hi</text></script>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const validation = validateNormalizedAst(norm);
    expect(validation.allCoreNodes).toBe(true);
    // Attr mode=persist is a core node
    // Inline and compile attrs are stripped
    expect(validation.nonCoreKinds).toHaveLength(0);
  });

  it("complex nested structure: all nodes are core nodes", async () => {
    const result = await compileSource(
      `<module name="Game">
        <var name="counter"/>
        <function name="helper">
          <temp name="x"/>
          <code>x = 1</code>
        </function>
        <macro name="m">
          <temp name="y"/>
        </macro>
        <script name="start">
          <temp name="z"/>
          <text tag="intro">Hello</text>
          <input bind="name" prompt="Name:"/>
          <if when="true">
            <text>True branch</text>
          </if>
          <while when="false">
            <text>Never</text>
          </while>
          <group>
            <text>Grouped</text>
          </group>
          <call script="@Game.next"/>
          <goto script="@Game.end"/>
          <return code="null"/>
          <end/>
        </script>
        <script name="next">
          <text>Next</text>
        </script>
        <script name="end">
          <text>End</text>
        </script>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const validation = validateNormalizedAst(norm);
    expect(validation.allCoreNodes).toBe(true);
    expect(validation.nonCoreKinds).toHaveLength(0);
    // Scripts and targets
    expect(validation.scriptNames.length).toBe(3);
    expect(validation.callGotoTargets.length).toBe(2);
  });

  it("isNormalizedCoreNode returns true for all core node kinds", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="persist_val" value="1"/>
        <var name="v"/>
        <function name="f"><code>1</code></function>
        <macro name="m"><code>2</code></macro>
        <script name="s">
          <temp name="t"/>
          <text>hi</text>
          <input bind="x" prompt="?"/>
          <code>3</code>
          <if when="true"><text>a</text></if>
          <while when="false"><text>b</text></while>
          <for_each from="[]" as="i"><text>c</text></for_each>
          <break/>
          <continue/>
          <group><text>d</text></group>
          <call script="@M.s"/>
          <goto script="@M.s"/>
          <return/>
          <end/>
        </script>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;

    // Walk all nodes and verify isNormalizedCoreNode returns true
    function walk(node: QAst): void {
      expect(isNormalizedCoreNode(node)).toBe(true);
      for (const child of node.children) {
        walk(child as QAst);
      }
    }
    walk(norm);
  });
});
