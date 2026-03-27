/**
 * Tests for the QAST structural validation pass (src/validate/).
 *
 * Validates compile-block and script-block node sets against their allowed
 * positions per goal.txt §9 before evaluation begins.
 *
 * Coverage:
 *   Positive:
 *     - Compile block with all allowed compile block items (including nested compile_block)
 *     - Script with all allowed script items
 *     - Module with all allowed module children
 *     - Nested containers (compile block in module, script in module)
 *     - Function body with compile block items
 *     - Macro body with compile block items
 *     - if/while/for_each/input bodies with compile block items
 *     - Group with allowed items
 *     - Empty containers
 *
 *   Negative:
 *     - text inside compile block
 *     - input inside compile block
 *     - call inside compile block
 *     - goto inside compile block
 *     - return inside compile block
 *     - end inside compile block
 *     - script inside compile block (module child, not compile block item)
 *     - function inside script body (module child)
 *     - module inside script body (module child)
 *     - if inside module (compile block item, not module child)
 *     - temp inside module (compile block item, not module child)
 *     - text inside function body (compile block item, not allowed in function)
 *     - Multiple errors reported simultaneously
 */

import { describe, expect, it } from "vitest";
import { QAST_KIND } from "../qast/types.js";
import type { QAst } from "../qast/types.js";
import { validateQast } from "./index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Test helpers
// ─────────────────────────────────────────────────────────────────────────────

/** A minimal SourceSpan for hand-crafted test nodes. */
const SPAN = { line: 1, col: 1, offset: 0, length: 0 };
const META = { span: { start: SPAN, end: SPAN, sourceId: "test" } };

/** Make a minimal QAst node with a given kind and optional attrs/children. */
function node(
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
    meta: META as QAst["meta"],
  } as QAst;
}

/** Make a compile_block node. */
function compileBlock(children: QAst[] = [], id = 0): QAst {
  return node(QAST_KIND.COMPILE_BLOCK, {}, children, id);
}

/** Make a script node. */
function script(name: string, children: QAst[] = [], id = 0): QAst {
  return node(QAST_KIND.SCRIPT, { name }, children, id);
}

/** Make a module node. */
function mod(name: string, children: QAst[] = [], id = 0): QAst {
  return node(QAST_KIND.MODULE, { name }, children, id);
}

/** Make a QFile wrapping a compile block. */
function qfile(compileBlockChild: QAst): QAst {
  return node(QAST_KIND.FILE, {}, [compileBlockChild], 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// Positive cases — no errors expected
// ─────────────────────────────────────────────────────────────────────────────

describe("validateQast — positive cases", () => {
  it("returns no errors for a compile block with all allowed items", () => {
    const cb = compileBlock(
      [
        node(QAST_KIND.TEMP, { name: "x" }),
        node(QAST_KIND.CODE, { text: "1 + 1" }),
        node(QAST_KIND.IF, { when: "true" }),
        node(QAST_KIND.WHILE, { when: "false" }),
        node(QAST_KIND.FOR_EACH, { as: "item", from: "[]" }),
        node(QAST_KIND.BREAK),
        node(QAST_KIND.CONTINUE),
        node(QAST_KIND.GROUP),
      ],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a compile block with a nested compile block", () => {
    const inner = compileBlock([node(QAST_KIND.TEMP, { name: "inner" })], 2);
    const outer = compileBlock(
      [node(QAST_KIND.TEMP, { name: "outer" }), inner],
      0,
    );
    const errors = validateQast(outer);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a script with all allowed items", () => {
    const s = script(
      "main",
      [
        node(QAST_KIND.TEMP, { name: "x" }),
        node(QAST_KIND.TEXT),
        node(QAST_KIND.CODE, { text: "1 + 1" }),
        node(QAST_KIND.IF, { when: "true" }),
        node(QAST_KIND.WHILE, { when: "false" }),
        node(QAST_KIND.FOR_EACH, { as: "item", from: "[]" }),
        node(QAST_KIND.BREAK),
        node(QAST_KIND.CONTINUE),
        node(QAST_KIND.INPUT, { bind: "name", prompt: "Name:" }),
        node(QAST_KIND.CALL, { script: "@m.s" }),
        node(QAST_KIND.GOTO, { script: "@m.t" }),
        node(QAST_KIND.RETURN, { code: "42" }),
        node(QAST_KIND.END),
        node(QAST_KIND.GROUP),
      ],
      0,
    );
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a module with all allowed children (including compile-block items)", () => {
    // Per goal.txt §9.2, module children include compile-block nodes: temp, code,
    // if, while, for_each, break, continue, group (not just <compile_block> wrapper)
    const m = mod(
      "Game",
      [
        node(QAST_KIND.MODULE, { name: "Inner" }),
        node(QAST_KIND.ALIAS, { as: "G", from: "Game" }),
        node(QAST_KIND.IMPORT, { function: "foo", from: "utils" }),
        node(QAST_KIND.REQUIRE, { module: "macros" }),
        node(QAST_KIND.USE, { module: "opts" }),
        node(QAST_KIND.ATTR, { name: "version" }),
        node(QAST_KIND.VAR, { name: "score" }),
        node(QAST_KIND.FUNCTION, { name: "add" }),
        node(QAST_KIND.MACRO, { name: "build" }),
        node(QAST_KIND.SCRIPT, { name: "main" }),
        compileBlock([], 11),
        // compile-block items are now valid directly inside module
        node(QAST_KIND.TEMP, { name: "x" }),
        node(QAST_KIND.CODE, { text: "1" }),
        node(QAST_KIND.IF, { when: "true" }),
        node(QAST_KIND.WHILE, { when: "false" }),
        node(QAST_KIND.FOR_EACH, { as: "item", from: "[]" }),
        node(QAST_KIND.BREAK),
        node(QAST_KIND.CONTINUE),
        node(QAST_KIND.GROUP),
      ],
      0,
    );
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a module containing a script with runtime items", () => {
    const m = mod(
      "Game",
      [
        script("main", [
          node(QAST_KIND.TEXT),
          node(QAST_KIND.INPUT, { bind: "name", prompt: "?" }),
        ]),
      ],
      0,
    );
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a function with compile block items in body", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "double" },
      [
        node(QAST_KIND.TEMP, { name: "x" }),
        node(QAST_KIND.CODE, { text: "x * 2" }),
      ],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a macro with compile block items in body", () => {
    const mac = node(
      QAST_KIND.MACRO,
      { name: "build_choice" },
      [
        node(QAST_KIND.TEMP, { name: "opts" }),
        node(QAST_KIND.CODE, { text: "opts" }),
      ],
      0,
    );
    const errors = validateQast(mac);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for if/while/for_each with compile block bodies", () => {
    const nodes: QAst[] = [
      node(QAST_KIND.IF, { when: "true" }, [
        node(QAST_KIND.TEMP, { name: "x" }),
        node(QAST_KIND.CODE, { text: "42" }),
      ]),
      node(QAST_KIND.WHILE, { when: "false" }, [
        node(QAST_KIND.TEMP, { name: "i" }),
        node(QAST_KIND.CODE, { text: "i + 1" }),
      ]),
      node(QAST_KIND.FOR_EACH, { as: "item", from: "[1,2,3]" }, [
        node(QAST_KIND.CODE, { text: "item" }),
      ]),
    ];
    const errors = validateQast(nodes[0]);
    expect(errors).toHaveLength(0);
    const whileErrors = validateQast(nodes[1]);
    expect(whileErrors).toHaveLength(0);
    const feErrors = validateQast(nodes[2]);
    expect(feErrors).toHaveLength(0);
  });

  it("returns no errors for a script with empty body", () => {
    const s = script("empty", []);
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a group with allowed compile block items inside a script", () => {
    const s = script("main", [
      node(QAST_KIND.GROUP, {}, [
        node(QAST_KIND.TEMP, { name: "x" }),
        node(QAST_KIND.TEXT),
      ]),
    ]);
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a module with nested module containing a script", () => {
    const innerModule = mod("Inner", [
      script("inner_main", [node(QAST_KIND.TEXT)]),
    ]);
    const outerModule = mod("Outer", [innerModule]);
    const errors = validateQast(outerModule);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for input with compile block body inside script", () => {
    const s = script("main", [
      node(QAST_KIND.INPUT, { bind: "n", prompt: "Number:" }, [
        node(QAST_KIND.CODE, { text: "n.to_int()" }),
      ]),
    ]);
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a QFile wrapping a compile block", () => {
    const cb = compileBlock([
      mod("Game", [script("main", [node(QAST_KIND.TEXT)])]),
    ]);
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(0);
  });

  it("returns no errors for a module containing a compile block with compile block items", () => {
    const m = mod("Game", [
      compileBlock([
        node(QAST_KIND.TEMP, { name: "x" }),
        node(QAST_KIND.CODE, { text: "1" }),
      ]),
    ]);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Negative cases — errors expected
// ─────────────────────────────────────────────────────────────────────────────

describe("validateQast — negative cases", () => {
  // ── Compile block violations ─────────────────────────────────────────────

  it("rejects <text> inside compile block", () => {
    const cb = compileBlock([node(QAST_KIND.TEXT, {}, [], 1)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.TEXT);
  });

  it("rejects <input> inside compile block", () => {
    const cb = compileBlock(
      [node(QAST_KIND.INPUT, { bind: "x", prompt: "?" }, [], 1)],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.INPUT);
  });

  it("rejects <call> inside compile block", () => {
    const cb = compileBlock(
      [node(QAST_KIND.CALL, { script: "@m.s" }, [], 1)],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.CALL);
  });

  it("rejects <goto> inside compile block", () => {
    const cb = compileBlock(
      [node(QAST_KIND.GOTO, { script: "@m.t" }, [], 1)],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.GOTO);
  });

  it("rejects <return> inside compile block", () => {
    const cb = compileBlock([node(QAST_KIND.RETURN, { code: "42" }, [], 1)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.RETURN);
  });

  it("rejects <end> inside compile block", () => {
    const cb = compileBlock([node(QAST_KIND.END, {}, [], 1)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.END);
  });

  it("rejects <script> inside compile block (script is a module child)", () => {
    const cb = compileBlock([script("main", [], 1)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.SCRIPT);
  });

  it("rejects <function> inside compile block (function is a module child)", () => {
    const cb = compileBlock(
      [node(QAST_KIND.FUNCTION, { name: "f" }, [], 1)],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.FUNCTION);
  });

  // ── Module violations ───────────────────────────────────────────────────

  it("rejects <text> as direct child of module (runtime-only, not a compile-block item)", () => {
    const m = mod("Game", [node(QAST_KIND.TEXT, {}, [], 0)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.TEXT);
  });

  it("accepts <script> as direct child of module", () => {
    const m = mod("Game", [script("main", [], 0)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  // ── Compile-block items as direct module children (goal.txt §9.2) ──────────
  // Per task 13: module bodies can mix compile-block nodes directly, without
  // requiring an explicit <compile_block> wrapper.  These items are handled
  // by evalSeq in the module evaluator just like they would be in a compile block.

  it("accepts <temp> as direct child of module (compile-block item)", () => {
    const m = mod("Game", [node(QAST_KIND.TEMP, { name: "x" }, [], 0)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts <code> as direct child of module (compile-block item)", () => {
    const m = mod("Game", [node(QAST_KIND.CODE, { text: "1+1" }, [], 0)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts <if> as direct child of module (compile-block item)", () => {
    const m = mod("Game", [node(QAST_KIND.IF, { when: "true" }, [], 0)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts <while> as direct child of module (compile-block item)", () => {
    const m = mod("Game", [node(QAST_KIND.WHILE, { when: "false" }, [], 0)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts <for_each> as direct child of module (compile-block item)", () => {
    const m = mod("Game", [
      node(QAST_KIND.FOR_EACH, { as: "item", from: "[]" }, [], 0),
    ]);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts <group> as direct child of module (compile-block item)", () => {
    const m = mod("Game", [node(QAST_KIND.GROUP, {}, [], 0)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts a module with all compile-block items and directives mixed", () => {
    // Full mix of submodules, directives, attrs, vars, functions, macros,
    // scripts, and compile-block nodes per goal.txt §9.2
    const m = mod(
      "Game",
      [
        node(QAST_KIND.MODULE, { name: "Inner" }), // submodule
        node(QAST_KIND.ALIAS, { as: "U", from: "Utils" }), // directive
        node(QAST_KIND.ATTR, { name: "version" }), // attr
        node(QAST_KIND.VAR, { name: "score" }), // var
        node(QAST_KIND.FUNCTION, { name: "init" }), // function
        node(QAST_KIND.MACRO, { name: "build" }), // macro
        node(QAST_KIND.SCRIPT, { name: "main" }), // script
        node(QAST_KIND.TEMP, { name: "tmp" }), // compile-block item
        node(QAST_KIND.CODE, { text: "1" }), // compile-block item
        node(QAST_KIND.IF, { when: "true" }), // compile-block item
        node(QAST_KIND.WHILE, { when: "false" }), // compile-block item
        node(QAST_KIND.FOR_EACH, { as: "i", from: "[]" }), // compile-block item
        node(QAST_KIND.GROUP), // compile-block item
        compileBlock([], 14), // compile_block wrapper
      ],
      0,
    );
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  // ── Script body violations ──────────────────────────────────────────────

  it("rejects <function> as direct child of script body (function is a module child)", () => {
    const s = script(
      "main",
      [node(QAST_KIND.FUNCTION, { name: "f" }, [], 1)],
      0,
    );
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.FUNCTION);
  });

  it("rejects <module> as direct child of script body", () => {
    const s = script("main", [mod("Inner", [], 1)], 0);
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.MODULE);
  });

  it("rejects <attr> as direct child of script body", () => {
    const s = script("main", [node(QAST_KIND.ATTR, { name: "v" }, [], 1)], 0);
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.ATTR);
  });

  it("rejects <compile_block> as direct child of script body", () => {
    const s = script("main", [compileBlock([], 1)], 0);
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.COMPILE_BLOCK);
  });

  // ── Function / macro body violations ───────────────────────────────────

  it("rejects <text> inside function body", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [node(QAST_KIND.TEXT, {}, [], 1)],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.TEXT);
  });

  it("rejects <input> inside function body", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [node(QAST_KIND.INPUT, { bind: "x", prompt: "?" }, [], 1)],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.INPUT);
  });

  it("rejects <goto> inside macro body", () => {
    const mac = node(
      QAST_KIND.MACRO,
      { name: "m" },
      [node(QAST_KIND.GOTO, { script: "@x.y" }, [], 1)],
      0,
    );
    const errors = validateQast(mac);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.GOTO);
  });

  it("accepts compile block items in function body", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "add" },
      [
        node(QAST_KIND.TEMP, { name: "x" }, [], 1),
        node(QAST_KIND.CODE, { text: "x + 1" }, [], 2),
      ],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(0);
  });

  // ── Multiple errors ────────────────────────────────────────────────────

  it("reports violations for runtime-only items as direct children of module", () => {
    // TEMP, IF, WHILE, etc. are now valid module children (compile-block items).
    // Only runtime-only items (text, input, call, goto, return, end) are rejected.
    const m = mod(
      "Game",
      [
        node(QAST_KIND.TEMP, { name: "x" }, [], 0), // valid (compile-block item)
        node(QAST_KIND.IF, { when: "true" }, [], 1), // valid (compile-block item)
        node(QAST_KIND.TEXT, {}, [], 2), // invalid (runtime-only)
      ],
      0,
    );
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.TEXT);
  });

  it("reports errors for all violations inside a compile block with many bad items", () => {
    const cb = compileBlock(
      [
        node(QAST_KIND.TEXT, {}, [], 1),
        node(QAST_KIND.INPUT, { bind: "x", prompt: "?" }, [], 2),
        node(QAST_KIND.CALL, { script: "@m.s" }, [], 3),
      ],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(3);
    const kinds = errors.map((e) => e.kind);
    expect(kinds).toContain(QAST_KIND.TEXT);
    expect(kinds).toContain(QAST_KIND.INPUT);
    expect(kinds).toContain(QAST_KIND.CALL);
  });

  it("reports errors for violations inside nested containers", () => {
    // A compile_block inside a module contains text (bad)
    const cb = compileBlock([node(QAST_KIND.TEXT, {}, [], 2)], 1);
    const m = mod("Game", [cb], 0);
    const errors = validateQast(m);
    // Module validates compile_block (allowed) → recurses → compile_block validates TEXT (not allowed)
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.TEXT);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Error shape verification
// ─────────────────────────────────────────────────────────────────────────────

describe("validateQast — error shape", () => {
  it("includes nodeId in the error", () => {
    const cb = compileBlock([node(QAST_KIND.TEXT, {}, [], 42)], 0);
    const [error] = validateQast(cb);
    expect(error.nodeId).toBe(42);
  });

  it("includes the node kind in the error", () => {
    const cb = compileBlock(
      [node(QAST_KIND.INPUT, { bind: "x", prompt: "?" }, [], 7)],
      0,
    );
    const [error] = validateQast(cb);
    expect(error.kind).toBe(QAST_KIND.INPUT);
  });

  it("includes source location (line/col/offset) in the error", () => {
    const cb = compileBlock(
      [node(QAST_KIND.CALL, { script: "@m.s" }, [], 3)],
      0,
    );
    const [error] = validateQast(cb);
    expect(error.span).toHaveProperty("line");
    expect(error.span).toHaveProperty("col");
    expect(error.span).toHaveProperty("offset");
    expect(typeof error.span.line).toBe("number");
    expect(typeof error.span.col).toBe("number");
    expect(typeof error.span.offset).toBe("number");
  });

  it("error message mentions the container kind", () => {
    const cb = compileBlock([node(QAST_KIND.RETURN, { code: "1" }, [], 1)], 0);
    const [error] = validateQast(cb);
    expect(error.message).toContain("compile_block");
    expect(error.message).toContain("not allowed inside");
  });

  it("error message lists allowed alternatives", () => {
    const cb = compileBlock([node(QAST_KIND.END, {}, [], 1)], 0);
    const [error] = validateQast(cb);
    expect(error.message).toContain("temp");
    expect(error.message).toContain("|");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Nested structure tests
// ─────────────────────────────────────────────────────────────────────────────

describe("validateQast — nested structures", () => {
  it("validates deeply nested modules and scripts", () => {
    const innerScript = script("deep", [node(QAST_KIND.TEXT, {}, [], 2)], 1);
    const innerModule = mod("Middle", [innerScript], 0);
    const outerModule = mod("Outer", [innerModule], 0);
    const errors = validateQast(outerModule);
    expect(errors).toHaveLength(0);
  });

  it("catches violations in nested compile block inside module", () => {
    const cb = compileBlock([node(QAST_KIND.TEXT, {}, [], 2)], 1);
    const m = mod("Game", [cb], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.TEXT);
  });

  it("catches violations in nested script inside module", () => {
    const s = script(
      "main",
      [node(QAST_KIND.FUNCTION, { name: "f" }, [], 2)],
      1,
    );
    const m = mod("Game", [s], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.FUNCTION);
  });

  it("rejects <text> as direct child of module (runtime-only item)", () => {
    // IF is now a valid module child (compile-block item), but TEXT is still not.
    const textNode = node(QAST_KIND.TEXT, {}, [], 0);
    const m = mod("Game", [textNode], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.TEXT);
  });

  it("reports errors across nested containers: temp valid, text inside compile_block invalid", () => {
    // TEMP is now valid inside module. Only TEXT inside the nested compile_block is invalid.
    const cb = compileBlock([node(QAST_KIND.TEXT, {}, [], 2)], 1);
    const m = mod("Game", [node(QAST_KIND.TEMP, { name: "x" }, [], 0), cb], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    const kinds = errors.map((e) => e.kind);
    expect(kinds).toContain(QAST_KIND.TEXT);
    // TEMP is no longer an error
    expect(kinds).not.toContain(QAST_KIND.TEMP);
  });

  it("accepts a script inside a module inside a compile block inside a module", () => {
    const innerScript = script("main", [node(QAST_KIND.TEXT)]);
    const innerModule = mod("Inner", [innerScript]);
    const outerModule = mod("Outer", [innerModule]);
    const cb = compileBlock([outerModule]);
    const outerModule2 = mod("Game", [cb]);
    const errors = validateQast(outerModule2);
    expect(errors).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 14: File top level rejects runtime-only nodes
// ─────────────────────────────────────────────────────────────────────────────

describe("validateQast: file top level rejects runtime-only nodes (Task 14)", () => {
  // Each runtime-only node type (goal.txt §9.4) is not in FILE_TOP_ITEMS
  // because file top level is a compile block (§7.3), which only allows
  // §9.1/§9.2 items plus compile-block items.

  it("rejects <text> as a direct child of file (runtime-only, not a compile-block item)", () => {
    const cb = compileBlock([node(QAST_KIND.TEXT, {}, [], 1)], 0);
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.TEXT);
  });

  it("rejects <input> as a direct child of file (runtime-only)", () => {
    const cb = compileBlock(
      [node(QAST_KIND.INPUT, { bind: "x", prompt: "?" }, [], 1)],
      0,
    );
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.INPUT);
  });

  it("rejects <call> as a direct child of file (runtime-only)", () => {
    const cb = compileBlock(
      [node(QAST_KIND.CALL, { script: "@m.s" }, [], 1)],
      0,
    );
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.CALL);
  });

  it("rejects <goto> as a direct child of file (runtime-only)", () => {
    const cb = compileBlock(
      [node(QAST_KIND.GOTO, { script: "@m.t" }, [], 1)],
      0,
    );
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.GOTO);
  });

  it("rejects <return> as a direct child of file (runtime-only)", () => {
    const cb = compileBlock([node(QAST_KIND.RETURN, { code: "42" }, [], 1)], 0);
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.RETURN);
  });

  it("rejects <end> as a direct child of file (runtime-only)", () => {
    const cb = compileBlock([node(QAST_KIND.END, {}, [], 1)], 0);
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.END);
  });

  it("reports multiple file-top runtime-only violations simultaneously", () => {
    const cb = compileBlock(
      [
        node(QAST_KIND.TEXT, {}, [], 1),
        node(QAST_KIND.INPUT, { bind: "x", prompt: "?" }, [], 2),
        node(QAST_KIND.CALL, { script: "@m.s" }, [], 3),
      ],
      0,
    );
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(3);
    const kinds = errors.map((e) => e.kind);
    expect(kinds).toContain(QAST_KIND.TEXT);
    expect(kinds).toContain(QAST_KIND.INPUT);
    expect(kinds).toContain(QAST_KIND.CALL);
  });

  it("reports errors with source location for file-top violations", () => {
    const cb = compileBlock([node(QAST_KIND.TEXT, {}, [], 5)], 0);
    const file = qfile(cb);
    const [error] = validateQast(file);
    expect(error.span).toHaveProperty("line");
    expect(error.span).toHaveProperty("col");
    expect(error.message).toContain("not allowed inside");
    expect(error.message).toContain("compile_block");
  });

  it("accepts <module> at file top (module is a §9.1/§9.2 file-top item)", () => {
    const cb = compileBlock(
      [mod("Game", [script("main", [node(QAST_KIND.TEXT)])])],
      0,
    );
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(0);
  });

  it("accepts <temp> at file top (compile-block item)", () => {
    const cb = compileBlock([node(QAST_KIND.TEMP, { name: "x" }, [], 1)], 0);
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(0);
  });

  it("accepts <attr> at file top (file-top item, §7.4)", () => {
    const cb = compileBlock([node(QAST_KIND.ATTR, { name: "v" }, [], 1)], 0);
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 24: quote/unquote validation
// Per goal.txt §20.4, quote/unquote are macro-level constructs allowed
// in compile-block contexts (function body, macro body, file top, module body).
// ─────────────────────────────────────────────────────────────────────────────

describe("validateQast: quote/unquote are valid in compile-block contexts (Task 24)", () => {
  it("accepts <quote> in compile block", () => {
    const cb = compileBlock([node(QAST_KIND.QUOTE, {}, [], 1)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts <unquote> in compile block", () => {
    const cb = compileBlock(
      [node(QAST_KIND.UNQUOTE, { code: "1 + 1" }, [], 1)],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts <quote> inside a module body", () => {
    const m = mod("M", [node(QAST_KIND.QUOTE, {}, [], 1)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts <unquote> inside a module body", () => {
    const m = mod("M", [node(QAST_KIND.UNQUOTE, { code: "42" }, [], 1)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts <quote> inside a function body", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [node(QAST_KIND.QUOTE, {}, [], 1)],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(0);
  });

  it("accepts <unquote> inside a macro body", () => {
    const mac = node(
      QAST_KIND.MACRO,
      { name: "m" },
      [node(QAST_KIND.UNQUOTE, { code: "42" }, [], 1)],
      0,
    );
    const errors = validateQast(mac);
    expect(errors).toHaveLength(0);
  });

  it("accepts <quote> at file top level", () => {
    const cb = compileBlock([node(QAST_KIND.QUOTE, {}, [], 1)], 0);
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(0);
  });

  it("accepts <quote> with children in compile block", () => {
    const cb = compileBlock(
      [
        node(
          QAST_KIND.QUOTE,
          {},
          [
            node(QAST_KIND.TEXT, { tag: "hi" }, [], 2),
            node(QAST_KIND.CODE, { text: "x" }, [], 3),
          ],
          1,
        ),
      ],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("rejects <quote> inside a script body (script body ≠ compile block)", () => {
    const s = script("main", [node(QAST_KIND.QUOTE, {}, [], 1)], 0);
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.QUOTE);
  });

  it("rejects <unquote> inside a script body (script body ≠ compile block)", () => {
    const s = script(
      "main",
      [node(QAST_KIND.UNQUOTE, { code: "1" }, [], 1)],
      0,
    );
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.UNQUOTE);
  });
});
