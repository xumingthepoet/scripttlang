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
 *     - Function body with a direct code chunk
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
        node(QAST_KIND.RETURN),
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

  it("returns no errors for a function with a CODE body child (direct CodeChunk)", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "double" },
      [node(QAST_KIND.CODE, { text: "x * 2" })],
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
    const cb = compileBlock([node(QAST_KIND.RETURN, {}, [], 1)], 0);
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
    expect(errors[0]!.message).toBe(
      "<text> is not allowed directly inside <module>; move it into <script> if it runs at runtime.",
    );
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
    expect(errors[0]!.message).toBe(
      "<attr> is not allowed inside <script>; move it to file or <module> compile-time scope.",
    );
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

  it("rejects temp inside function body (only CODE allowed per goal.txt §8.3)", () => {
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
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.TEMP);
  });

  it("rejects if inside function body (only CODE allowed per goal.txt §8.3)", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [node(QAST_KIND.IF, { when: "true" }, [], 1)],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.IF);
  });

  it("rejects while inside function body (only CODE allowed per goal.txt §8.3)", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [node(QAST_KIND.WHILE, { when: "true" }, [], 1)],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.WHILE);
  });

  it("rejects group inside function body (only CODE allowed per goal.txt §8.3)", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [node(QAST_KIND.GROUP, {}, [], 1)],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.GROUP);
  });

  it("rejects quote inside function body (only CODE allowed per goal.txt §8.3)", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [node(QAST_KIND.QUOTE, {}, [], 1)],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.QUOTE);
  });

  it("rejects compile_block inside function body (function is inline CodeChunk, not compile block)", () => {
    // Per goal.txt §8.3: function body must be a direct CodeChunk leaf.
    // A compile_block child is the canonical compile-block-shaped function semantics
    // that this task removes from the evaluator.
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [compileBlock([node(QAST_KIND.CODE, { text: "1" }, [], 1)], 0)],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe(QAST_KIND.COMPILE_BLOCK);
  });

  it("rejects multiple code children inside function body", () => {
    const fn = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [
        node(QAST_KIND.CODE, { text: "1" }, [], 1),
        node(QAST_KIND.CODE, { text: "2" }, [], 2),
      ],
      0,
    );
    const errors = validateQast(fn);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("at most one direct code chunk");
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

  it("error message gives a short repair hint for compile-time scope", () => {
    const cb = compileBlock([node(QAST_KIND.RETURN, { code: "1" }, [], 1)], 0);
    const [error] = validateQast(cb);
    expect(error.message).toBe(
      "<return> is not allowed in compile-time scope; move it into <script> if it runs at runtime.",
    );
  });

  it("error message gives a short repair hint for function bodies", () => {
    const cb = node(
      QAST_KIND.FUNCTION,
      { name: "f" },
      [node(QAST_KIND.END, {}, [], 1)],
      0,
    );
    const [error] = validateQast(cb);
    expect(error.message).toBe(
      "<end> is not allowed inside <function>; keep only one inline code chunk.",
    );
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
    const cb = compileBlock([node(QAST_KIND.RETURN, {}, [], 1)], 0);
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
    expect(error.message).toBe(
      "<text> is not allowed at file top level; move it into <script> if it runs at runtime.",
    );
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
// Per goal.txt §20.4, <quote> is allowed in compile-time contexts and
// <unquote> is only allowed inside a <quote> body.
// ─────────────────────────────────────────────────────────────────────────────

describe("validateQast: quote/unquote placement rules (Task 24)", () => {
  it("accepts <quote> in compile block", () => {
    const cb = compileBlock([node(QAST_KIND.QUOTE, {}, [], 1)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("rejects <unquote> in compile block", () => {
    const cb = compileBlock(
      [node(QAST_KIND.UNQUOTE, { code: "1 + 1" }, [], 1)],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      "<unquote> is only allowed inside <quote>; wrap it in <quote>...</quote>.",
    );
  });

  it("accepts <quote> inside a module body", () => {
    const m = mod("M", [node(QAST_KIND.QUOTE, {}, [], 1)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("rejects <unquote> inside a module body", () => {
    const m = mod("M", [node(QAST_KIND.UNQUOTE, { code: "42" }, [], 1)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      "<unquote> is only allowed inside <quote>; wrap it in <quote>...</quote>.",
    );
  });

  it("rejects <unquote> inside a macro body", () => {
    const mac = node(
      QAST_KIND.MACRO,
      { name: "m" },
      [node(QAST_KIND.UNQUOTE, { code: "42" }, [], 1)],
      0,
    );
    const errors = validateQast(mac);
    expect(errors).toHaveLength(1);
  });

  it("accepts <quote> at file top level", () => {
    const cb = compileBlock([node(QAST_KIND.QUOTE, {}, [], 1)], 0);
    const file = qfile(cb);
    const errors = validateQast(file);
    expect(errors).toHaveLength(0);
  });

  it("accepts <unquote> inside <quote>", () => {
    const cb = compileBlock(
      [
        node(
          QAST_KIND.QUOTE,
          {},
          [node(QAST_KIND.UNQUOTE, { code: "1 + 1" }, [], 2)],
          1,
        ),
      ],
      0,
    );
    const errors = validateQast(cb);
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

  it("accepts quoted runtime fragments without applying script placement rules inside the quote", () => {
    const cb = compileBlock(
      [
        node(
          QAST_KIND.QUOTE,
          {},
          [
            node(
              QAST_KIND.IF,
              { when: "true" },
              [node(QAST_KIND.TEXT, { tag: "quoted" }, [], 3)],
              2,
            ),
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
    expect(errors[0]!.message).toBe(
      "<unquote> is only allowed inside <quote>; wrap it in <quote>...</quote>.",
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Attribute validation (Task 43)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Task 43: Reject illegal or unexpected attributes per node with
 * deterministic diagnostics that name the node and attribute.
 *
 * Positive cases: nodes with all valid attributes → no errors.
 * Negative cases: unexpected attribute → error naming node kind + attr name.
 * Edge cases: multiple unexpected attrs; mix of valid + invalid.
 */
describe("validateQast — attribute validation (Task 43)", () => {
  // ── Positive: valid attrs produce no attribute errors ──────────────────────

  it("accepts a module with only its required 'name' attr", () => {
    const m = mod("Game", [], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts an if with only its required 'when' attr", () => {
    const cb = compileBlock([node(QAST_KIND.IF, { when: "x > 0" })], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts a for_each with both 'as' and 'from' attrs", () => {
    const cb = compileBlock(
      [node(QAST_KIND.FOR_EACH, { as: "item", from: "list" })],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts an input with all three attrs: bind, prompt, transform", () => {
    const s = script(
      "main",
      [
        node(QAST_KIND.INPUT, {
          bind: "name",
          prompt: "Name:",
          transform: "name.to_string()",
        }),
      ],
      0,
    );
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("accepts an attr with name, mode, and value attrs", () => {
    const m = mod(
      "M",
      [node(QAST_KIND.ATTR, { name: "version", mode: "persist", value: "1" })],
      0,
    );
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts alias with both 'as' and 'from' attrs", () => {
    const m = mod("M", [node(QAST_KIND.ALIAS, { as: "U", from: "Utils" })], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Task 46 — nested modules and absolute module names
  //
  // "Parse nested modules and absolute module names without confusing alias
  //  references for real module declarations."
  //
  // Key scenarios:
  //   1. <alias from="Some.Long.Name"> produces a lint warning because the dotted
  //      target looks like an absolute module name (e.g. "Game.UI"), which could
  //      be confused with a flat module named "Game.UI" vs. a nested path.
  //   2. <alias from="SimpleName"> produces no warning (no dot → not ambiguous).
  //   3. <module name="Game.UI"> (absolute name) is accepted as a single module.
  //   4. <module name="Outer"><module name="Inner"/></module> (nested) is accepted.
  // ─────────────────────────────────────────────────────────────────────────────

  it("accepts alias with simple (non-dotted) from target with no warning", () => {
    // No dot in "Utils" → not an absolute module name pattern → no warning.
    const m = mod("M", [node(QAST_KIND.ALIAS, { as: "U", from: "Utils" })], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("produces a lint warning when alias from has a dotted absolute-module-name pattern", () => {
    const m = mod(
      "M",
      [node(QAST_KIND.ALIAS, { as: "X", from: "Some.Long.Name" })],
      0,
    );
    const errors = validateQast(m);
    // The dotted from="Some.Long.Name" triggers the lint warning.
    // The alias itself is still valid (this is a warning, not an error).
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const lintWarning = errors.find(
      (e) =>
        e.message.includes("Some.Long.Name") && e.message.includes("alias"),
    );
    expect(lintWarning).toBeDefined();
    expect(lintWarning!.kind).toBe(QAST_KIND.ALIAS);
    expect(lintWarning!.nodeId).toBe(0);
    // The message explains the potential confusion with flat absolute module names.
    expect(lintWarning!.message).toContain(
      "looks like an absolute module name",
    );
    expect(lintWarning!.message).toContain("Some.Long.Name");
  });

  it("produces a lint warning for alias from with exactly one dot (e.g. Game.UI)", () => {
    const m = mod(
      "M",
      [node(QAST_KIND.ALIAS, { as: "X", from: "Game.UI" })],
      0,
    );
    const errors = validateQast(m);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const warning = errors.find((e) => e.kind === QAST_KIND.ALIAS);
    expect(warning).toBeDefined();
    expect(warning!.message).toContain("Game.UI");
  });

  it("accepts module with absolute (dotted) name as a single module declaration", () => {
    // <module name="Game.UI"> is a module whose name IS "Game.UI" (absolute name).
    // This is distinct from <module name="Game"><module name="UI"/> (nested modules).
    const m = mod("Game.UI", [], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts nested module declarations inside a module body", () => {
    // <module name="Outer"><module name="Inner"/></module> is valid.
    // The inner module is a child of the outer module.
    const innerMod = mod("Inner", [], 1);
    const outerMod = mod("Outer", [innerMod], 0);
    const errors = validateQast(outerMod);
    expect(errors).toHaveLength(0);
  });

  it("accepts deeply nested modules (3 levels)", () => {
    const deep = mod("C", [], 2);
    const mid = mod("B", [deep], 1);
    const top = mod("A", [mid], 0);
    const errors = validateQast(top);
    expect(errors).toHaveLength(0);
  });

  it("alias lint warning includes diagnostic location (nodeId and kind)", () => {
    // The alias node gets id=7 (the module wrapper gets id=9).
    const aliasNode = node(QAST_KIND.ALIAS, { as: "X", from: "A.B.C" }, [], 7);
    const m = mod("M", [aliasNode], 9);
    const errors = validateQast(m);
    const warning = errors.find((e) => e.kind === QAST_KIND.ALIAS);
    expect(warning).toBeDefined();
    expect(warning!.nodeId).toBe(7);
    expect(warning!.span).toEqual({ line: 1, col: 1, offset: 0 });
  });

  it("multiple aliases with dotted from each produce one warning each", () => {
    const a1 = node(QAST_KIND.ALIAS, { as: "X", from: "Alpha.Beta" }, [], 0);
    const a2 = node(QAST_KIND.ALIAS, { as: "Y", from: "Gamma.Delta" }, [], 1);
    const m = mod("M", [a1, a2], 0);
    const errors = validateQast(m);
    const aliasWarnings = errors.filter((e) => e.kind === QAST_KIND.ALIAS);
    expect(aliasWarnings).toHaveLength(2);
    expect(aliasWarnings[0]!.message).toContain("Alpha.Beta");
    expect(aliasWarnings[1]!.message).toContain("Gamma.Delta");
  });

  it("accepts import with 'function' and 'from' attrs", () => {
    const m = mod(
      "M",
      [node(QAST_KIND.IMPORT, { function: "foo", from: "utils" })],
      0,
    );
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts a use with 'module' and 'opts' attrs", () => {
    const m = mod("M", [node(QAST_KIND.USE, { module: "M", opts: "[]" })], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts a text node with 'text' and 'tag' attrs", () => {
    const s = script(
      "main",
      [node(QAST_KIND.TEXT, { text: "Hello", tag: "autosave" })],
      0,
    );
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("accepts a code node with 'text' attr", () => {
    const cb = compileBlock([node(QAST_KIND.CODE, { text: "x = 1" })], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts a function with 'name' attr", () => {
    const m = mod("M", [node(QAST_KIND.FUNCTION, { name: "add" })], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts a script with 'name' attr", () => {
    const m = mod("M", [script("main", [])], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts a macro with 'name' attr", () => {
    const m = mod("M", [node(QAST_KIND.MACRO, { name: "build" })], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts a var with 'name' attr", () => {
    const m = mod("M", [node(QAST_KIND.VAR, { name: "score" })], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts a temp with 'name' attr", () => {
    const cb = compileBlock([node(QAST_KIND.TEMP, { name: "x" })], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts a break with no attrs", () => {
    const cb = compileBlock([node(QAST_KIND.BREAK)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts a continue with no attrs", () => {
    const cb = compileBlock([node(QAST_KIND.CONTINUE)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts an end with no attrs", () => {
    const s = script("main", [node(QAST_KIND.END)], 0);
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("accepts a return with no attrs", () => {
    const s = script("main", [node(QAST_KIND.RETURN)], 0);
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("accepts a group with no attrs", () => {
    const cb = compileBlock([node(QAST_KIND.GROUP)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts a compile_block with no attrs", () => {
    const m = mod("M", [compileBlock([])], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  it("accepts a call with 'script' attr", () => {
    const s = script(
      "main",
      [node(QAST_KIND.CALL, { script: "@Game.enter" })],
      0,
    );
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("accepts a goto with 'script' attr", () => {
    const s = script(
      "main",
      [node(QAST_KIND.GOTO, { script: "@Game.end" })],
      0,
    );
    const errors = validateQast(s);
    expect(errors).toHaveLength(0);
  });

  it("accepts a quote with no attrs", () => {
    const cb = compileBlock(
      [node(QAST_KIND.QUOTE, {}, [node(QAST_KIND.TEXT, { text: "x" })])],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts an unquote with 'code' attr", () => {
    const cb = compileBlock(
      [node(QAST_KIND.QUOTE, {}, [node(QAST_KIND.UNQUOTE, { code: "42" })])],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(0);
  });

  it("accepts a require with 'module' attr", () => {
    const m = mod("M", [node(QAST_KIND.REQUIRE, { module: "macros" })], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(0);
  });

  // ── Negative: missing required attributes produce node-aware errors ────────

  it("rejects a module without the required 'name' attr", () => {
    const m = node(QAST_KIND.MODULE, {}, [], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      `missing required attribute "name" on <${QAST_KIND.MODULE}>`,
    );
  });

  it("rejects for_each when both required attrs are missing", () => {
    const cb = compileBlock([node(QAST_KIND.FOR_EACH, {}, [], 1)], 0);
    const errors = validateQast(cb);
    expect(errors).toHaveLength(2);
    expect(errors.map((error) => error.message)).toEqual([
      `missing required attribute "as" on <${QAST_KIND.FOR_EACH}>`,
      `missing required attribute "from" on <${QAST_KIND.FOR_EACH}>`,
    ]);
  });

  it("rejects input without the required 'prompt' attr", () => {
    const s = script(
      "main",
      [node(QAST_KIND.INPUT, { bind: "answer" }, [], 1)],
      0,
    );
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      `missing required attribute "prompt" on <${QAST_KIND.INPUT}>`,
    );
  });

  it("rejects call without the required 'script' attr", () => {
    const s = script("main", [node(QAST_KIND.CALL, {}, [], 1)], 0);
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      `missing required attribute "script" on <${QAST_KIND.CALL}>`,
    );
  });

  it("rejects use without the required 'module' attr", () => {
    const m = mod("M", [node(QAST_KIND.USE, {}, [], 1)], 0);
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      `missing required attribute "module" on <${QAST_KIND.USE}>`,
    );
  });

  it("rejects unquote without the required 'code' attr", () => {
    const cb = compileBlock(
      [node(QAST_KIND.QUOTE, {}, [node(QAST_KIND.UNQUOTE, {}, [], 2)], 1)],
      0,
    );
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      `missing required attribute "code" on <${QAST_KIND.UNQUOTE}>`,
    );
  });

  // ── Negative: unexpected attribute produces deterministic error ─────────────

  it("rejects an unexpected 'foo' attr on module (only 'name' is valid)", () => {
    const m = mod("Game", [], 0);
    // Patch in an unexpected attribute via mutation (test-only)
    (m.attrs as Map<string, unknown>).set("foo", "bar");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "foo" on <${QAST_KIND.MODULE}>; allowed: name`,
    );
    expect(errors[0].nodeId).toBe(m.id);
    expect(errors[0].kind).toBe(QAST_KIND.MODULE);
  });

  it("rejects an unexpected 'mode' attr on script (script only has 'name')", () => {
    const s = script("main", [], 0);
    (s.attrs as Map<string, unknown>).set("mode", "test");
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "mode" on <${QAST_KIND.SCRIPT}>; allowed: name`,
    );
    expect(errors[0].nodeId).toBe(s.id);
  });

  it("rejects an unexpected 'unknown' attr on if (only 'when' is valid)", () => {
    const cb = compileBlock([node(QAST_KIND.IF, { when: "true" })], 0);
    const ifNode = cb.children[0] as QAst;
    (ifNode.attrs as Map<string, unknown>).set("unknown", "val");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "unknown" on <${QAST_KIND.IF}>; allowed: when`,
    );
  });

  it("rejects an unexpected 'extra' attr on for_each", () => {
    const cb = compileBlock(
      [node(QAST_KIND.FOR_EACH, { as: "i", from: "list" })],
      0,
    );
    const feNode = cb.children[0] as QAst;
    (feNode.attrs as Map<string, unknown>).set("extra", "bad");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "extra" on <${QAST_KIND.FOR_EACH}>; allowed: as, from`,
    );
  });

  it("rejects an unexpected 'z' attr on input (bind, prompt, transform are valid)", () => {
    const s = script(
      "main",
      [node(QAST_KIND.INPUT, { bind: "n", prompt: "?" })],
      0,
    );
    const inputNode = s.children[0] as QAst;
    (inputNode.attrs as Map<string, unknown>).set("z", "bad");
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "z" on <${QAST_KIND.INPUT}>; allowed: bind, prompt, transform`,
    );
  });

  it("rejects an unexpected 'garbage' attr on while", () => {
    const cb = compileBlock([node(QAST_KIND.WHILE, { when: "true" })], 0);
    const whileNode = cb.children[0] as QAst;
    (whileNode.attrs as Map<string, unknown>).set("garbage", "bad");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "garbage" on <${QAST_KIND.WHILE}>; allowed: when`,
    );
  });

  it("rejects an unexpected 'bad' attr on break (break has no valid attrs)", () => {
    const cb = compileBlock([node(QAST_KIND.BREAK)], 0);
    const breakNode = cb.children[0] as QAst;
    (breakNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.BREAK}>; allowed: (none)`,
    );
  });

  it("rejects an unexpected 'spurious' attr on end (end has no valid attrs)", () => {
    const s = script("main", [node(QAST_KIND.END)], 0);
    const endNode = s.children[0] as QAst;
    (endNode.attrs as Map<string, unknown>).set("spurious", "val");
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "spurious" on <${QAST_KIND.END}>; allowed: (none)`,
    );
  });

  it("rejects an unexpected 'nope' attr on continue (continue has no valid attrs)", () => {
    const cb = compileBlock([node(QAST_KIND.CONTINUE)], 0);
    const contNode = cb.children[0] as QAst;
    (contNode.attrs as Map<string, unknown>).set("nope", "val");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "nope" on <${QAST_KIND.CONTINUE}>; allowed: (none)`,
    );
  });

  it("rejects an unexpected 'x' attr on return (return only allows code)", () => {
    const s = script("main", [node(QAST_KIND.RETURN)], 0);
    const retNode = s.children[0] as QAst;
    (retNode.attrs as Map<string, unknown>).set("x", "val");
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "x" on <${QAST_KIND.RETURN}>; allowed: code`,
    );
  });

  it("rejects an unexpected 'random' attr on group (group has no valid attrs)", () => {
    const cb = compileBlock([node(QAST_KIND.GROUP)], 0);
    const groupNode = cb.children[0] as QAst;
    (groupNode.attrs as Map<string, unknown>).set("random", "val");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "random" on <${QAST_KIND.GROUP}>; allowed: (none)`,
    );
  });

  it("rejects an unexpected 'bogus' attr on compile_block (no valid attrs)", () => {
    const m = mod("M", [compileBlock([])], 0);
    const cbNode = m.children[0] as QAst;
    (cbNode.attrs as Map<string, unknown>).set("bogus", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bogus" on <${QAST_KIND.COMPILE_BLOCK}>; allowed: (none)`,
    );
  });

  it("rejects an unexpected 'bad' attr on alias (alias has as, from)", () => {
    const m = mod("M", [node(QAST_KIND.ALIAS, { as: "U", from: "Utils" })], 0);
    const aliasNode = m.children[0] as QAst;
    (aliasNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.ALIAS}>; allowed: as, from`,
    );
  });

  it("rejects an unexpected 'bad' attr on import (import has function, from)", () => {
    const m = mod(
      "M",
      [node(QAST_KIND.IMPORT, { function: "foo", from: "utils" })],
      0,
    );
    const impNode = m.children[0] as QAst;
    (impNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.IMPORT}>; allowed: function, from`,
    );
  });

  it("rejects an unexpected 'bad' attr on use (use has module, opts)", () => {
    const m = mod("M", [node(QAST_KIND.USE, { module: "X", opts: "[]" })], 0);
    const useNode = m.children[0] as QAst;
    (useNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.USE}>; allowed: module, opts`,
    );
  });

  it("rejects an unexpected 'bad' attr on require (require has module)", () => {
    const m = mod("M", [node(QAST_KIND.REQUIRE, { module: "macros" })], 0);
    const reqNode = m.children[0] as QAst;
    (reqNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.REQUIRE}>; allowed: module`,
    );
  });

  it("rejects an unexpected 'bad' attr on attr (attr has name, mode, value)", () => {
    const m = mod(
      "M",
      [node(QAST_KIND.ATTR, { name: "x", mode: "persist", value: "1" })],
      0,
    );
    const attrNode = m.children[0] as QAst;
    (attrNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.ATTR}>; allowed: name, mode, value`,
    );
  });

  it("rejects an unexpected 'bad' attr on var (var has name)", () => {
    const m = mod("M", [node(QAST_KIND.VAR, { name: "score" })], 0);
    const varNode = m.children[0] as QAst;
    (varNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.VAR}>; allowed: name`,
    );
  });

  it("rejects an unexpected 'bad' attr on temp (temp has name)", () => {
    const cb = compileBlock([node(QAST_KIND.TEMP, { name: "x" })], 0);
    const tempNode = cb.children[0] as QAst;
    (tempNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.TEMP}>; allowed: name`,
    );
  });

  it("rejects an unexpected 'bad' attr on function (function has name)", () => {
    const m = mod("M", [node(QAST_KIND.FUNCTION, { name: "add" })], 0);
    const fnNode = m.children[0] as QAst;
    (fnNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.FUNCTION}>; allowed: name`,
    );
  });

  it("rejects an unexpected 'bad' attr on macro (macro has name)", () => {
    const m = mod("M", [node(QAST_KIND.MACRO, { name: "build" })], 0);
    const macNode = m.children[0] as QAst;
    (macNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.MACRO}>; allowed: name`,
    );
  });

  it("rejects an unexpected 'bad' attr on script (script has name)", () => {
    const m = mod("M", [script("main", [])], 0);
    const scriptNode = m.children[0] as QAst;
    (scriptNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(m);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.SCRIPT}>; allowed: name`,
    );
  });

  it("rejects an unexpected 'bad' attr on text (text has text, tag)", () => {
    const s = script(
      "main",
      [node(QAST_KIND.TEXT, { text: "Hello", tag: "greeting" })],
      0,
    );
    const textNode = s.children[0] as QAst;
    (textNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.TEXT}>; allowed: text, tag`,
    );
  });

  it("rejects an unexpected 'bad' attr on code (code has text)", () => {
    const cb = compileBlock([node(QAST_KIND.CODE, { text: "x = 1" })], 0);
    const codeNode = cb.children[0] as QAst;
    (codeNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.CODE}>; allowed: text, vars, funcs`,
    );
  });

  it("rejects an unexpected 'bad' attr on call (call has script)", () => {
    const s = script(
      "main",
      [node(QAST_KIND.CALL, { script: "@Game.enter" })],
      0,
    );
    const callNode = s.children[0] as QAst;
    (callNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.CALL}>; allowed: script`,
    );
  });

  it("rejects an unexpected 'bad' attr on goto (goto has script)", () => {
    const s = script(
      "main",
      [node(QAST_KIND.GOTO, { script: "@Game.end" })],
      0,
    );
    const gotoNode = s.children[0] as QAst;
    (gotoNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(s);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.GOTO}>; allowed: script`,
    );
  });

  it("rejects an unexpected 'bad' attr on quote (quote has no valid attrs)", () => {
    const cb = compileBlock(
      [node(QAST_KIND.QUOTE, {}, [node(QAST_KIND.TEXT, { text: "x" })])],
      0,
    );
    const quoteNode = cb.children[0] as QAst;
    (quoteNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.QUOTE}>; allowed: (none)`,
    );
  });

  it("rejects an unexpected 'bad' attr on unquote (unquote has code)", () => {
    const cb = compileBlock(
      [node(QAST_KIND.QUOTE, {}, [node(QAST_KIND.UNQUOTE, { code: "42" })], 1)],
      0,
    );
    const quoteNode = cb.children[0] as QAst;
    const unqNode = quoteNode.children[0] as QAst;
    (unqNode.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.UNQUOTE}>; allowed: code`,
    );
  });

  // ── Edge cases ─────────────────────────────────────────────────────────────

  it("reports one error per unexpected attribute when multiple unexpected attrs exist", () => {
    const m = mod("Game", [], 0);
    (m.attrs as Map<string, unknown>).set("a", "1");
    (m.attrs as Map<string, unknown>).set("b", "2");
    (m.attrs as Map<string, unknown>).set("c", "3");
    const errors = validateQast(m);
    expect(errors).toHaveLength(3);
    const attrNames = errors.map((e) => e.message.match(/"([^"]+)"/)?.[1]);
    expect(attrNames).toContain("a");
    expect(attrNames).toContain("b");
    expect(attrNames).toContain("c");
  });

  it("error for unexpected attr includes node kind and allowed list", () => {
    const cb = compileBlock([node(QAST_KIND.WHILE, { when: "true" })], 0);
    const whileNode = cb.children[0] as QAst;
    (whileNode.attrs as Map<string, unknown>).set("typo", "val");
    const errors = validateQast(cb);
    expect(errors).toHaveLength(1);
    // Message names the node kind and the unexpected attr
    expect(errors[0].message).toContain(QAST_KIND.WHILE);
    expect(errors[0].message).toContain("typo");
    // Message lists the allowed attribute(s)
    expect(errors[0].message).toContain("when");
  });

  it("valid attrs are not flagged even when other attrs on the same node are unexpected", () => {
    const cb = compileBlock([node(QAST_KIND.IF, { when: "true" })], 0);
    const ifNode = cb.children[0] as QAst;
    (ifNode.attrs as Map<string, unknown>).set("extra", "bad");
    const errors = validateQast(cb);
    // Only the unexpected attr produces an error — 'when' is fine
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("extra");
    // 'when' is only mentioned in the allowed list, not as an unexpected attr
    expect(errors[0].message).toContain("allowed: when");
  });

  it("error is deterministic: same node always produces same error", () => {
    const m = mod("Game", [], 0);
    (m.attrs as Map<string, unknown>).set("bad", "val");
    const errors1 = validateQast(m);
    const errors2 = validateQast(m);
    expect(errors1).toEqual(errors2);
    expect(errors1[0].message).toBe(errors2[0].message);
    expect(errors1[0].nodeId).toBe(errors2[0].nodeId);
  });

  it("errors from nested nodes are all reported (not just first)", () => {
    const m = mod(
      "M",
      [
        node(QAST_KIND.FUNCTION, { name: "f" }),
        node(QAST_KIND.MACRO, { name: "m" }),
      ],
      0,
    );
    const fnNode = m.children[0] as QAst;
    const macNode = m.children[1] as QAst;
    (fnNode.attrs as Map<string, unknown>).set("x", "1");
    (macNode.attrs as Map<string, unknown>).set("y", "2");
    const errors = validateQast(m);
    expect(errors).toHaveLength(2);
    expect(errors.map((e) => e.kind)).toContain(QAST_KIND.FUNCTION);
    expect(errors.map((e) => e.kind)).toContain(QAST_KIND.MACRO);
  });

  it("file node with unexpected attr produces an error", () => {
    const cb = compileBlock([], 0);
    const file = qfile(cb);
    (file.attrs as Map<string, unknown>).set("bad", "val");
    const errors = validateQast(file);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(
      `unexpected attribute "bad" on <${QAST_KIND.FILE}>; allowed: (none)`,
    );
  });

  it("error message is deterministic across different node kinds", () => {
    const m = mod("G", [], 0);
    (m.attrs as Map<string, unknown>).set("x", "1");
    const s = script("s", [], 0);
    (s.attrs as Map<string, unknown>).set("x", "1");
    const mErrors = validateQast(m);
    const sErrors = validateQast(s);
    // Same unexpected attr, different node kinds → different allowed lists
    expect(mErrors[0].message).not.toBe(sErrors[0].message);
    expect(mErrors[0].message).toContain(QAST_KIND.MODULE);
    expect(sErrors[0].message).toContain(QAST_KIND.SCRIPT);
  });
});
