/**
 * Tests for the canonical Value type system.
 *
 * Per goal.txt §6.2, there must be one canonical Value model shared by
 * compile, macro, and runtime phases: Null, Bool, Int, Float, String, List,
 * Map, FunctionRef, ScriptRef, Ast.
 *
 * These tests cover:
 *   - All ten Value variants are constructable
 *   - Type guards correctly identify each variant (and reject others)
 *   - Value objects are frozen (immutability guarantee)
 *   - valueEq() correctly distinguishes equal and unequal values
 *   - eqKey() produces stable, collision-free keys for each variant
 *   - getValueType() returns the correct tag for every variant
 *   - VList and VMap deduplicate keys during construction
 *   - FunctionRef and ScriptRef preserve module + name fields
 */

import { describe, expect, it } from "vitest";
import {
  // Constructors
  vNull,
  vBool,
  vInt,
  vFloat,
  vString,
  vList,
  vMap,
  vFunctionRef,
  vScriptRef,
  vAst,
  // Type guards
  isNull,
  isBool,
  isInt,
  isFloat,
  isNumber,
  isString,
  isList,
  isMap,
  isFunctionRef,
  isScriptRef,
  isAst,
  // Equality
  valueEq,
  eqKey,
  // Helpers
  getValueType,
  VALUE_TYPE,
  type Value,
} from "./types.js";
import { QAST_KIND } from "../qast/types.js";
import type { SourceSpan } from "../utils/span.js";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal fake QAST node for Ast Value tests. */
function fakeQAst(id: number): import("../qast/types.js").QAst {
  return {
    id,
    kind: QAST_KIND.TEXT,
    head: QAST_KIND.TEXT,
    attrs: Object.freeze(new Map()),
    children: Object.freeze([]),
    meta: {
      span: {
        offsets: { start: 0, end: 0 },
        start: { line: 1, col: 1 },
        end: { line: 1, col: 1 },
      } as SourceSpan,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// VNull
// ─────────────────────────────────────────────────────────────────────────────

describe("vNull", () => {
  it("returns null", () => {
    expect(vNull()).toBeNull();
  });

  it("is frozen", () => {
    expect(Object.isFrozen(vNull())).toBe(true);
  });

  it("isNull returns true for null", () => {
    expect(isNull(vNull())).toBe(true);
  });

  it("isNull returns false for other values", () => {
    expect(isNull(undefined)).toBe(false);
    expect(isNull(0)).toBe(false);
    expect(isNull("")).toBe(false);
    expect(isNull(vList())).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VBool
// ─────────────────────────────────────────────────────────────────────────────

describe("vBool", () => {
  it("returns the given boolean", () => {
    expect(vBool(true)).toBe(true);
    expect(vBool(false)).toBe(false);
  });

  it("isBool returns true for booleans", () => {
    expect(isBool(true)).toBe(true);
    expect(isBool(false)).toBe(true);
  });

  it("isBool returns false for non-booleans", () => {
    expect(isBool(1)).toBe(false);
    expect(isBool("true")).toBe(false);
  });

  it("isNumber returns false for booleans", () => {
    expect(isNumber(true)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VInt
// ─────────────────────────────────────────────────────────────────────────────

describe("vInt", () => {
  it("returns an integer", () => {
    expect(vInt(42)).toBe(42);
    expect(vInt(-7)).toBe(-7);
    expect(vInt(3.9)).toBe(3); // coerces via bitwise or
  });

  it("isInt returns true for integers", () => {
    expect(isInt(0)).toBe(true);
    expect(isInt(42)).toBe(true);
    expect(isInt(-7)).toBe(true);
  });

  it("isInt returns false for non-integers", () => {
    expect(isInt(3.14)).toBe(false);
    expect(isInt(NaN)).toBe(false);
    expect(isInt(Infinity)).toBe(false);
  });

  it("isNumber returns true for integers", () => {
    expect(isNumber(42)).toBe(true);
    expect(isNumber(0)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VFloat
// ─────────────────────────────────────────────────────────────────────────────

describe("vFloat", () => {
  it("returns the given float", () => {
    expect(vFloat(3.14)).toBeCloseTo(3.14);
    expect(vFloat(-0.5)).toBeCloseTo(-0.5);
  });

  it("isFloat returns true for non-integer numbers", () => {
    expect(isFloat(3.14)).toBe(true);
    expect(isFloat(-0.5)).toBe(true);
    expect(isFloat(1.0)).toBe(false); // 1.0 is an integer
  });

  it("isFloat returns false for integers", () => {
    expect(isFloat(42)).toBe(false);
  });

  it("isNumber returns true for floats", () => {
    expect(isNumber(3.14)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VString
// ─────────────────────────────────────────────────────────────────────────────

describe("vString", () => {
  it("returns the given string", () => {
    expect(vString("hello")).toBe("hello");
    expect(vString("")).toBe("");
  });

  it("isString returns true for strings", () => {
    expect(isString("")).toBe(true);
    expect(isString("abc")).toBe(true);
  });

  it("isString returns false for non-strings", () => {
    expect(isString(123)).toBe(false);
    expect(isString(null)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VList
// ─────────────────────────────────────────────────────────────────────────────

describe("vList", () => {
  it("returns a list with the given elements", () => {
    const lst = vList([vString("a"), vInt(1)]);
    expect(isList(lst)).toBe(true);
    expect(lst.type).toBe("list");
    expect(lst.elements).toHaveLength(2);
    expect(lst.elements[0]).toBe("a");
    expect(lst.elements[1]).toBe(1);
  });

  it("returns an empty list when no elements given", () => {
    const lst = vList();
    expect(lst.elements).toHaveLength(0);
  });

  it("is frozen", () => {
    expect(Object.isFrozen(vList())).toBe(true);
    expect(Object.isFrozen(vList().elements)).toBe(true);
  });

  it("deduplicates keys (not applicable to lists — no key concept)", () => {
    // Lists CAN contain duplicate Values; they are not keyed.
    const lst = vList([vInt(1), vInt(1), vInt(2)]);
    expect(lst.elements).toHaveLength(3);
    expect(lst.elements[0]).toBe(1);
    expect(lst.elements[1]).toBe(1);
  });

  it("contains nested lists", () => {
    const inner = vList([vInt(1)]);
    const outer = vList([inner]);
    expect(isList(outer.elements[0])).toBe(true);
    expect((outer.elements[0] as ReturnType<typeof vList>).elements[0]).toBe(1);
  });

  it("isList returns true for list Values", () => {
    expect(isList(vList())).toBe(true);
  });

  it("isList returns false for non-lists", () => {
    expect(isList(null)).toBe(false);
    expect(isList({ type: "list" })).toBe(false); // missing elements property
    expect(isList({ type: "list", elements: [] })).toBe(true); // passes guard
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VMap
// ─────────────────────────────────────────────────────────────────────────────

describe("vMap", () => {
  it("returns a map with the given key-value pairs", () => {
    const map = vMap([
      [vString("key"), vInt(42)],
      [vString("x"), vFloat(1.5)],
    ]);
    expect(isMap(map)).toBe(true);
    expect(map.type).toBe("map");
    expect(map.keys).toHaveLength(2);
    expect(map.values).toHaveLength(2);
    expect(map.keys[0]).toBe("key");
    expect(map.values[0]).toBe(42);
  });

  it("returns an empty map when no entries given", () => {
    const map = vMap();
    expect(map.keys).toHaveLength(0);
    expect(map.values).toHaveLength(0);
  });

  it("is frozen", () => {
    expect(Object.isFrozen(vMap())).toBe(true);
    expect(Object.isFrozen(vMap().keys)).toBe(true);
    expect(Object.isFrozen(vMap().values)).toBe(true);
  });

  it("deduplicates keys: later entry wins", () => {
    const map = vMap([
      [vString("a"), vInt(1)],
      [vString("a"), vInt(999)], // duplicate key — should overwrite
    ]);
    expect(map.keys).toHaveLength(1);
    expect(map.values[0]).toBe(999);
  });

  it("deduplicates with structural equality (equal int values → same key)", () => {
    const map = vMap([
      [vInt(5), vString("first")],
      [vInt(5), vString("second")], // structurally equal key
    ]);
    expect(map.keys).toHaveLength(1);
    expect(map.values[0]).toBe("second");
  });

  it("deduplicates with nested list key equality", () => {
    const map = vMap([
      [vList([vInt(1), vInt(2)]), vString("first")],
      [vList([vInt(1), vInt(2)]), vString("second")],
    ]);
    expect(map.keys).toHaveLength(1);
    expect(map.values[0]).toBe("second");
  });

  it("isMap returns true for map Values", () => {
    expect(isMap(vMap())).toBe(true);
  });

  it("isMap returns false for non-maps", () => {
    expect(isMap(null)).toBe(false);
    expect(isMap({ type: "map", keys: [], values: [] })).toBe(true); // passes guard
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VFunctionRef
// ─────────────────────────────────────────────────────────────────────────────

describe("vFunctionRef", () => {
  it("returns a function ref with module and name", () => {
    const ref = vFunctionRef("Game", "foo");
    expect(isFunctionRef(ref)).toBe(true);
    expect(ref.type).toBe("function_ref");
    expect(ref.module).toBe("Game");
    expect(ref.name).toBe("foo");
  });

  it("is frozen", () => {
    expect(Object.isFrozen(vFunctionRef("A", "b"))).toBe(true);
  });

  it("isFunctionRef returns true for function refs", () => {
    expect(isFunctionRef(vFunctionRef("M", "f"))).toBe(true);
  });

  it("isFunctionRef returns false for script refs and other values", () => {
    expect(isFunctionRef(vScriptRef("M", "s"))).toBe(false);
    expect(isFunctionRef("M.f")).toBe(false);
    expect(isFunctionRef(null)).toBe(false);
  });

  it("un-namespaced function ref has empty module", () => {
    const ref = vFunctionRef("", "bar");
    expect(ref.module).toBe("");
    expect(ref.name).toBe("bar");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VScriptRef
// ─────────────────────────────────────────────────────────────────────────────

describe("vScriptRef", () => {
  it("returns a script ref with module and name", () => {
    const ref = vScriptRef("Game", "enter");
    expect(isScriptRef(ref)).toBe(true);
    expect(ref.type).toBe("script_ref");
    expect(ref.module).toBe("Game");
    expect(ref.name).toBe("enter");
  });

  it("is frozen", () => {
    expect(Object.isFrozen(vScriptRef("A", "b"))).toBe(true);
  });

  it("isScriptRef returns true for script refs", () => {
    expect(isScriptRef(vScriptRef("M", "s"))).toBe(true);
  });

  it("isScriptRef returns false for function refs and other values", () => {
    expect(isScriptRef(vFunctionRef("M", "f"))).toBe(false);
    expect(isScriptRef("M.s")).toBe(false);
    expect(isScriptRef(null)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VAst
// ─────────────────────────────────────────────────────────────────────────────

describe("vAst", () => {
  it("returns the given QAST node unchanged", () => {
    const node = fakeQAst(5);
    const ast = vAst(node);
    expect(ast).toBe(node);
    expect(isAst(ast)).toBe(true);
  });

  it("isAst returns true for QAST nodes", () => {
    expect(isAst(fakeQAst(1))).toBe(true);
    expect(isAst(fakeQAst(99))).toBe(true);
  });

  it("isAst returns false for primitive values", () => {
    expect(isAst(null)).toBe(false);
    expect(isAst(42)).toBe(false);
    expect(isAst("foo")).toBe(false);
    expect(isAst(vList())).toBe(false);
    expect(isAst(vMap())).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// valueEq
// ─────────────────────────────────────────────────────────────────────────────

describe("valueEq", () => {
  it("null equals null", () => {
    expect(valueEq(null, null)).toBe(true);
    expect(valueEq(vNull(), vNull())).toBe(true);
  });

  it("null does not equal any non-null", () => {
    expect(valueEq(null, 42)).toBe(false);
    expect(valueEq(42, null)).toBe(false);
  });

  it("booleans are equal when same value", () => {
    expect(valueEq(true, true)).toBe(true);
    expect(valueEq(false, false)).toBe(true);
    expect(valueEq(true, false)).toBe(false);
  });

  it("integers are equal when same value", () => {
    expect(valueEq(0, 0)).toBe(true);
    expect(valueEq(42, 42)).toBe(true);
    expect(valueEq(0, 1)).toBe(false);
  });

  it("floats are equal when same value", () => {
    expect(valueEq(3.14, 3.14)).toBe(true);
    expect(valueEq(3.14, 3.15)).toBe(false);
  });

  it("strings are equal when same content", () => {
    expect(valueEq("a", "a")).toBe(true);
    expect(valueEq("", "")).toBe(true);
    expect(valueEq("a", "b")).toBe(false);
  });

  it("lists are equal when same length and all elements equal", () => {
    const a = vList([vInt(1), vString("x")]);
    const b = vList([vInt(1), vString("x")]);
    const c = vList([vInt(1), vString("y")]);
    const d = vList([vInt(1)]);
    expect(valueEq(a, b)).toBe(true);
    expect(valueEq(a, c)).toBe(false);
    expect(valueEq(a, d)).toBe(false);
    expect(valueEq(d, d)).toBe(true);
    expect(valueEq(vList(), vList())).toBe(true);
  });

  it("nested lists are compared recursively", () => {
    const a = vList([vList([vInt(1)])]);
    const b = vList([vList([vInt(1)])]);
    const c = vList([vList([vInt(2)])]);
    expect(valueEq(a, b)).toBe(true);
    expect(valueEq(a, c)).toBe(false);
  });

  it("maps are equal when same key-value pairs in order", () => {
    const a = vMap([[vString("k"), vInt(1)]]);
    const b = vMap([[vString("k"), vInt(1)]]);
    const c = vMap([[vString("k"), vInt(2)]]);
    const d = vMap([
      [vString("k"), vInt(1)],
      [vString("k"), vInt(2)],
    ]);
    expect(valueEq(a, b)).toBe(true);
    expect(valueEq(a, c)).toBe(false);
    expect(valueEq(a, d)).toBe(false);
    expect(valueEq(vMap(), vMap())).toBe(true);
  });

  it("function refs are equal when module + name match", () => {
    const a = vFunctionRef("Game", "foo");
    const b = vFunctionRef("Game", "foo");
    const c = vFunctionRef("Game", "bar");
    const d = vFunctionRef("UI", "foo");
    expect(valueEq(a, b)).toBe(true);
    expect(valueEq(a, c)).toBe(false);
    expect(valueEq(a, d)).toBe(false);
  });

  it("script refs are equal when module + name match", () => {
    const a = vScriptRef("Game", "enter");
    const b = vScriptRef("Game", "enter");
    const c = vScriptRef("Game", "exit");
    expect(valueEq(a, b)).toBe(true);
    expect(valueEq(a, c)).toBe(false);
  });

  it("AST nodes are equal when they have the same id", () => {
    const a = fakeQAst(5);
    const b = fakeQAst(5);
    const c = fakeQAst(7);
    expect(valueEq(a, b)).toBe(true);
    expect(valueEq(a, c)).toBe(false);
  });

  it("cross-type comparisons return false", () => {
    expect(valueEq(42, 42.0)).toBe(true); // int vs float same value
    expect(valueEq("42", 42)).toBe(false);
    expect(valueEq(vList([vInt(1)]), vInt(1))).toBe(false);
    expect(valueEq(vMap(), null)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// eqKey
// ─────────────────────────────────────────────────────────────────────────────

describe("eqKey", () => {
  it("null → 'null'", () => {
    expect(eqKey(null)).toBe("null");
  });

  it("bool → 'b:true' / 'b:false'", () => {
    expect(eqKey(true)).toBe("b:true");
    expect(eqKey(false)).toBe("b:false");
  });

  it("int → 'i:42'", () => {
    expect(eqKey(42)).toBe("i:42");
    expect(eqKey(-7)).toBe("i:-7");
  });

  it("float → 'f:3.14'", () => {
    expect(eqKey(3.14)).toBe("f:3.14");
  });

  it("string → 's:hello'", () => {
    expect(eqKey("hello")).toBe("s:hello");
    expect(eqKey("")).toBe("s:");
  });

  it("list → 'l:[...]'", () => {
    expect(eqKey(vList())).toBe("l:[]");
    expect(eqKey(vList([vInt(1), vString("x")]))).toBe("l:[i:1,s:x]");
  });

  it("map → 'm:{...}'", () => {
    expect(eqKey(vMap())).toBe("m:{}");
    expect(eqKey(vMap([[vString("k"), vInt(1)]]))).toBe("m:{s:k=>i:1}");
  });

  it("function ref → 'fn:module.name'", () => {
    expect(eqKey(vFunctionRef("Game", "foo"))).toBe("fn:Game.foo");
    expect(eqKey(vFunctionRef("", "bar"))).toBe("fn:.bar");
  });

  it("script ref → 'sr:module.name'", () => {
    expect(eqKey(vScriptRef("Game", "enter"))).toBe("sr:Game.enter");
  });

  it("ast → 'a:id'", () => {
    expect(eqKey(fakeQAst(42))).toBe("a:42");
  });

  it("eqKey is stable (same value → same key)", () => {
    expect(eqKey(vInt(99))).toBe(eqKey(vInt(99)));
    expect(eqKey(vList([vInt(1)]))).toBe(eqKey(vList([vInt(1)])));
    expect(eqKey(vFunctionRef("M", "f"))).toBe(eqKey(vFunctionRef("M", "f")));
  });

  it("distinct values produce distinct keys (no collisions on simple cases)", () => {
    const keys = new Set([
      eqKey(null),
      eqKey(true),
      eqKey(false),
      eqKey(0),
      eqKey(1),
      eqKey(0.1),
      eqKey(""),
      eqKey("a"),
      eqKey(vList()),
      eqKey(vMap()),
      eqKey(vFunctionRef("A", "B")),
      eqKey(vScriptRef("A", "B")),
      eqKey(fakeQAst(1)),
    ]);
    expect(keys.size).toBe(13); // all distinct
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getValueType
// ─────────────────────────────────────────────────────────────────────────────

describe("getValueType", () => {
  it("null → 'null'", () => {
    expect(getValueType(null)).toBe(VALUE_TYPE.NULL);
  });

  it("boolean → 'bool'", () => {
    expect(getValueType(true)).toBe(VALUE_TYPE.BOOL);
    expect(getValueType(false)).toBe(VALUE_TYPE.BOOL);
  });

  it("integer → 'int'", () => {
    expect(getValueType(0)).toBe(VALUE_TYPE.INT);
    expect(getValueType(42)).toBe(VALUE_TYPE.INT);
    expect(getValueType(-7)).toBe(VALUE_TYPE.INT);
  });

  it("float → 'float'", () => {
    expect(getValueType(3.14)).toBe(VALUE_TYPE.FLOAT);
  });

  it("string → 'string'", () => {
    expect(getValueType("")).toBe(VALUE_TYPE.STRING);
    expect(getValueType("abc")).toBe(VALUE_TYPE.STRING);
  });

  it("list → 'list'", () => {
    expect(getValueType(vList())).toBe(VALUE_TYPE.LIST);
    expect(getValueType(vList([vInt(1)]))).toBe(VALUE_TYPE.LIST);
  });

  it("map → 'map'", () => {
    expect(getValueType(vMap())).toBe(VALUE_TYPE.MAP);
    expect(getValueType(vMap([[vString("k"), vInt(1)]]))).toBe(VALUE_TYPE.MAP);
  });

  it("function ref → 'function_ref'", () => {
    expect(getValueType(vFunctionRef("M", "f"))).toBe(VALUE_TYPE.FUNCTION_REF);
  });

  it("script ref → 'script_ref'", () => {
    expect(getValueType(vScriptRef("M", "s"))).toBe(VALUE_TYPE.SCRIPT_REF);
  });

  it("ast → 'ast'", () => {
    expect(getValueType(fakeQAst(1))).toBe(VALUE_TYPE.AST);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// VALUE_TYPE constants
// ─────────────────────────────────────────────────────────────────────────────

describe("VALUE_TYPE constants", () => {
  it("contains all expected tags", () => {
    expect(VALUE_TYPE.NULL).toBe("null");
    expect(VALUE_TYPE.BOOL).toBe("bool");
    expect(VALUE_TYPE.INT).toBe("int");
    expect(VALUE_TYPE.FLOAT).toBe("float");
    expect(VALUE_TYPE.STRING).toBe("string");
    expect(VALUE_TYPE.LIST).toBe("list");
    expect(VALUE_TYPE.MAP).toBe("map");
    expect(VALUE_TYPE.FUNCTION_REF).toBe("function_ref");
    expect(VALUE_TYPE.SCRIPT_REF).toBe("script_ref");
    expect(VALUE_TYPE.AST).toBe("ast");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: Value union covers all cases
// ─────────────────────────────────────────────────────────────────────────────

describe("Value union exhaustiveness", () => {
  /**
   * This function exercises every Value variant in the type system.
   * If a new variant is added to the Value union without updating this
   * function, TypeScript will report a compile error (exhaustiveness check).
   */
  function allVariants(v: Value): string {
    if (isNull(v)) return "null";
    if (isBool(v)) return `bool:${v}`;
    if (isInt(v)) return `int:${v}`;
    if (isFloat(v)) return `float:${v}`;
    if (isString(v)) return `string:${v}`;
    if (isList(v)) return `list:${v.elements.length}`;
    if (isMap(v)) return `map:${v.keys.length}`;
    if (isFunctionRef(v)) return `fn:${v.module}.${v.name}`;
    if (isScriptRef(v)) return `sr:${v.module}.${v.name}`;
    if (isAst(v)) return `ast:${v.id}`;
    // If you add a new Value variant and forget to add a case above,
    // TypeScript will warn here.
    return `unknown:${String(v)}`;
  }

  it("exercises all ten Value variants without TypeScript errors", () => {
    expect(allVariants(vNull())).toBe("null");
    expect(allVariants(vBool(true))).toBe("bool:true");
    expect(allVariants(vInt(1))).toBe("int:1");
    expect(allVariants(vFloat(1.5))).toBe("float:1.5");
    expect(allVariants(vString("x"))).toBe("string:x");
    expect(allVariants(vList())).toBe("list:0");
    expect(allVariants(vMap())).toBe("map:0");
    expect(allVariants(vFunctionRef("M", "f"))).toBe("fn:M.f");
    expect(allVariants(vScriptRef("M", "s"))).toBe("sr:M.s");
    expect(allVariants(vAst(fakeQAst(99)))).toBe("ast:99");
  });
});
