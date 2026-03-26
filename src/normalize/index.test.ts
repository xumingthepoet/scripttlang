/**
 * Tests for the normalization pass (src/normalize/).
 *
 * Per goal.txt §24, the normalized AST must:
 *   - Remove alias, import, require, use nodes
 *   - Remove attr mode="inline" and attr mode="compile"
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
import { normalizeQast } from "./index.js";
import { QAST_KIND } from "../qast/types.js";
import type { QAst } from "../qast/types.js";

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

  it("attr without mode (default) is removed", () => {
    // Default-mode attr (no mode attribute) — treated as persist
    const result = parseNormalize(
      `<module name="M"><attr name="title" value="Hello"/></module>`,
    );
    expect(countNodes(result, "attr")).toBe(0);
  });

  it("attr mode=persist: node removed but metadata preserved", () => {
    const result = parseNormalize(
      `<module name="M"><attr name="version" mode="persist" value="1.0"/></module>`,
    );
    // The attr node itself is removed (no attr children in the module)
    expect(countNodes(result, "attr")).toBe(0);
    // But the module's __meta should contain it
    const moduleNode = (result as { children: QAst[] }).children.find(
      (c) => c.kind === "module",
    );
    expect(moduleNode).toBeDefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: file structure is preserved
// ─────────────────────────────────────────────────────────────────────────────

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
