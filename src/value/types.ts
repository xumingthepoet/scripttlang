/**
 * Canonical Value model for the narrative language.
 *
 * Per goal.txt §6.2, there must be exactly ONE canonical Value type shared by
 * compile, macro, and runtime phases.  The value union covers:
 *   - Null     (the null value)
 *   - Bool     (true / false)
 *   - Int      (integer number)
 *   - Float    (floating-point number)
 *   - String   (UTF-8 text)
 *   - List     (ordered sequence of Values)
 *   - Map      (ordered map of Value → Value)
 *   - FunctionRef  (#m.foo — reference to a named function)
 *   - ScriptRef    (@m.s1 — reference to a named script)
 *   - Ast      (a QAST node as a first-class value)
 *
 * All three phases share this same Value representation; the evaluator core
 * operates on Value objects regardless of phase.
 *
 * Design decisions:
 *   - Scalar primitives (Null, Bool, Int, Float, String) are plain JS values
 *     — no wrapping overhead; identical to what embedded JavaScript evaluation would produce natively.
 *   - Container and reference types are explicit tagged-object forms so that
 *     type guards (isList, isMap, isFunctionRef, …) can discriminate them from
 *     plain objects that happen to have the same shape.
 *   - List and Map contents are themselves Values (recursive definition).
 *   - All Value objects are frozen (Object.freeze) to guarantee immutability
 *     across all phases, matching the immutability coding rule.
 *   - Map keys are Values; key equality uses === plus deep structural equality
 *     for the compound key types.
 */

import type { QAst } from "../qast/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Value variants
// ─────────────────────────────────────────────────────────────────────────────

/** The null value.  Represented as the JS null literal. */
export type VNull = null;

/** A Boolean value.  Represented as the JS true / false literals. */
export type VBool = boolean;

/** An integer number.  Represented as a JS number that is an integer. */
export type VInt = number;

/** A floating-point number.  Represented as a JS number that is not an integer. */
export type VFloat = number;

/** A UTF-8 text string. */
export type VString = string;

/**
 * An ordered sequence of Values.
 *
 * The `type` tag `"list"` lets `isList()` discriminate this from a plain Array
 * that might accidentally appear in attrs.
 */
export interface VList {
  readonly type: "list";
  readonly elements: readonly Value[];
}

/**
 * An ordered map from Values to Values.
 *
 * The `type` tag `"map"` lets `isMap()` discriminate this from a plain Object
 * or other Map-like structures.
 */
export interface VMap {
  readonly type: "map";
  readonly keys: readonly Value[];
  readonly values: readonly Value[];
}

/**
 * A reference to a named function (#m.foo).
 *
 * FunctionRef is a Value so it can be stored, passed, and returned — but per
 * goal.txt §11.2 it may NOT enter runtime state or the save-file in MVP.
 */
export interface VFunctionRef {
  readonly type: "function_ref";
  /** Module prefix, e.g. `"Game"` for `#Game.foo`. */
  readonly module: string;
  /** Function name within the module, e.g. `"foo"`. */
  readonly name: string;
}

/**
 * A reference to a named script (@m.s1).
 *
 * ScriptRef is a Value so it can be stored, passed, and returned — but per
 * goal.txt §11.2 it may NOT enter runtime state or the save-file in MVP.
 */
export interface VScriptRef {
  readonly type: "script_ref";
  /** Module prefix, e.g. `"Game"` for `@Game.enter`. */
  readonly module: string;
  /** Script name within the module, e.g. `"enter"`. */
  readonly name: string;
}

/**
 * A QAST node as a first-class Value.
 *
 * Ast is a Value so that:
 *   - macros can receive and return AST fragments
 *   - the evaluator can construct and transform AST at runtime
 *   - quote/unquote operate on Values that are ASTs
 *
 * Per goal.txt §19.4, runtime can hold AST but NOT automatically re-enter
 * macro expansion.
 */
export type VAst = QAst;

// ─────────────────────────────────────────────────────────────────────────────
// Value union
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The single canonical Value type used across compile, macro, and runtime.
 *
 * Exhaustive pattern-matching on this union must cover all ten cases.
 */
export type Value =
  | VNull
  | VBool
  | VInt
  | VFloat
  | VString
  | VList
  | VMap
  | VFunctionRef
  | VScriptRef
  | VAst;

// ─────────────────────────────────────────────────────────────────────────────
// Type-tag constants
// ─────────────────────────────────────────────────────────────────────────────

export const VALUE_TYPE = {
  NULL: "null",
  BOOL: "bool",
  INT: "int",
  FLOAT: "float",
  STRING: "string",
  LIST: "list",
  MAP: "map",
  FUNCTION_REF: "function_ref",
  SCRIPT_REF: "script_ref",
  AST: "ast",
} as const;

/** Narrow string form of a value's runtime type. */
export type ValueTypeTag = (typeof VALUE_TYPE)[keyof typeof VALUE_TYPE];

// ─────────────────────────────────────────────────────────────────────────────
// Constructors (all return frozen objects)
// ─────────────────────────────────────────────────────────────────────────────

/** Returns the canonical null Value. */
export function vNull(): VNull {
  return null;
}

/** Returns a Boolean Value. */
export function vBool(value: boolean): VBool {
  return value;
}

/** Returns an Int Value (value is coerced to integer). */
export function vInt(value: number): VInt {
  return value | 0;
}

/** Returns a Float Value. */
export function vFloat(value: number): VFloat {
  return value;
}

/** Returns a String Value. */
export function vString(value: string): VString {
  return value;
}

/**
 * Returns a List Value.
 * @param elements  Values in order.
 */
export function vList(elements: readonly Value[] = []): VList {
  return Object.freeze({
    type: VALUE_TYPE.LIST,
    elements: Object.freeze([...elements]),
  }) as VList;
}

/**
 * Returns a Map Value.
 * @param entries  Key-value pairs; later entries with duplicate keys overwrite earlier ones.
 */
export function vMap(entries: readonly (readonly [Value, Value])[] = []): VMap {
  const keys: Value[] = [];
  const values: Value[] = [];
  const seen = new Map<string, number>();
  for (const [k, v] of entries) {
    const ek = eqKey(k);
    if (seen.has(ek)) {
      const idx = seen.get(ek)!;
      values[idx] = v;
    } else {
      seen.set(ek, keys.length);
      keys.push(k);
      values.push(v);
    }
  }
  return Object.freeze({
    type: VALUE_TYPE.MAP,
    keys: Object.freeze([...keys]),
    values: Object.freeze([...values]),
  }) as VMap;
}

/** Returns a FunctionRef Value (#m.foo). */
export function vFunctionRef(module: string, name: string): VFunctionRef {
  return Object.freeze({
    type: VALUE_TYPE.FUNCTION_REF,
    module,
    name,
  }) as VFunctionRef;
}

/** Returns a ScriptRef Value (@m.s1). */
export function vScriptRef(module: string, name: string): VScriptRef {
  return Object.freeze({
    type: VALUE_TYPE.SCRIPT_REF,
    module,
    name,
  }) as VScriptRef;
}

/** Returns an Ast Value (wraps a QAST node). */
export function vAst(node: QAst): VAst {
  return node;
}

// ─────────────────────────────────────────────────────────────────────────────
// Deep equality
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true when two Values are structurally equal.
 *
 * This is used for Map key lookup, for macro hygiene identity comparison,
 * and for any runtime equality check the evaluator needs.
 */
export function valueEq(a: Value, b: Value): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;

  const ta = getValueType(a);
  const tb = getValueType(b);
  if (ta !== tb) return false;

  switch (ta) {
    case VALUE_TYPE.NULL:
      return true;
    case VALUE_TYPE.BOOL:
    case VALUE_TYPE.INT:
    case VALUE_TYPE.FLOAT:
    case VALUE_TYPE.STRING:
      return a === b;
    case VALUE_TYPE.LIST: {
      const al = a as VList;
      const bl = b as VList;
      if (al.elements.length !== bl.elements.length) return false;
      for (let i = 0; i < al.elements.length; i++) {
        if (!valueEq(al.elements[i], bl.elements[i])) return false;
      }
      return true;
    }
    case VALUE_TYPE.MAP: {
      const am = a as VMap;
      const bm = b as VMap;
      if (am.keys.length !== bm.keys.length) return false;
      for (let i = 0; i < am.keys.length; i++) {
        if (
          !valueEq(am.keys[i], bm.keys[i]) ||
          !valueEq(am.values[i], bm.values[i])
        )
          return false;
      }
      return true;
    }
    case VALUE_TYPE.FUNCTION_REF: {
      const af = a as VFunctionRef;
      const bf = b as VFunctionRef;
      return af.module === bf.module && af.name === bf.name;
    }
    case VALUE_TYPE.SCRIPT_REF: {
      const ar = a as VScriptRef;
      const br = b as VScriptRef;
      return ar.module === br.module && ar.name === br.name;
    }
    case VALUE_TYPE.AST:
      // Two QAST nodes are equal when they have the same id.
      return (a as VAst).id === (b as VAst).id;
    default:
      return false;
  }
}

/**
 * Stable string key for use in Map<Value, T> / Set<Value> where
 * we need a hashable representation for deduplication and ordering.
 */
export function eqKey(v: Value): string {
  switch (getValueType(v)) {
    case VALUE_TYPE.NULL:
      return "null";
    case VALUE_TYPE.BOOL:
      return `b:${v}`;
    case VALUE_TYPE.INT:
      return `i:${v}`;
    case VALUE_TYPE.FLOAT:
      return `f:${v}`;
    case VALUE_TYPE.STRING:
      return `s:${v}`;
    case VALUE_TYPE.LIST: {
      const lst = v as VList;
      return "l:[" + lst.elements.map(eqKey).join(",") + "]";
    }
    case VALUE_TYPE.MAP: {
      const mp = v as VMap;
      return (
        "m:{" +
        mp.keys.map((k, i) => `${eqKey(k)}=>${eqKey(mp.values[i])}`).join(",") +
        "}"
      );
    }
    case VALUE_TYPE.FUNCTION_REF: {
      const f = v as VFunctionRef;
      return `fn:${f.module}.${f.name}`;
    }
    case VALUE_TYPE.SCRIPT_REF: {
      const r = v as VScriptRef;
      return `sr:${r.module}.${r.name}`;
    }
    case VALUE_TYPE.AST:
      return `a:${(v as VAst).id}`;
    default:
      return `unknown:${String(v)}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Type guards
// ─────────────────────────────────────────────────────────────────────────────

/** True when v is the null Value. */
export function isNull(v: unknown): v is VNull {
  return v === null;
}

/** True when v is a Boolean Value. */
export function isBool(v: unknown): v is VBool {
  return typeof v === "boolean";
}

/** True when v is an Int Value (finite integer number). */
export function isInt(v: unknown): v is VInt {
  return typeof v === "number" && Number.isInteger(v);
}

/** True when v is a Float Value (non-integer finite number). */
export function isFloat(v: unknown): v is VFloat {
  return typeof v === "number" && !Number.isInteger(v);
}

/** True when v is an Int or a Float. */
export function isNumber(v: unknown): v is VInt | VFloat {
  return typeof v === "number" && Number.isFinite(v);
}

/** True when v is a String Value. */
export function isString(v: unknown): v is VString {
  return typeof v === "string";
}

/** True when v is a List Value. */
export function isList(v: unknown): v is VList {
  const obj = v as VList | null;
  return obj?.type === VALUE_TYPE.LIST && Array.isArray(obj.elements);
}

/** True when v is a Map Value. */
export function isMap(v: unknown): v is VMap {
  return (v as VMap | null)?.type === VALUE_TYPE.MAP;
}

/** True when v is a FunctionRef Value. */
export function isFunctionRef(v: unknown): v is VFunctionRef {
  return (v as VFunctionRef | null)?.type === VALUE_TYPE.FUNCTION_REF;
}

/** True when v is a ScriptRef Value. */
export function isScriptRef(v: unknown): v is VScriptRef {
  return (v as VScriptRef | null)?.type === VALUE_TYPE.SCRIPT_REF;
}

/** True when v is an Ast Value (a QAST node). */
export function isAst(v: unknown): v is VAst {
  // A QAST node has 'id', 'kind', 'head', 'attrs', 'children', 'meta' properties.
  return (
    typeof v === "object" &&
    v !== null &&
    "id" in v &&
    "kind" in v &&
    "head" in v &&
    "attrs" in v &&
    "children" in v &&
    "meta" in v
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Save-safe value check
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true when `v` is a "save-safe" value — one that may enter the
 * runtime state and be written to a save file per goal.txt §11.2.
 *
 * Save-safe types: null, bool, int, float, string, list, map.
 *
 * NOT save-safe (may NOT enter runtime state or save file per goal.txt §11.2):
 *   function_ref, script_ref, ast.
 *
 * This guard is used by setRuntimePersistableTemp() to enforce that only
 * save-safe values are tracked as persistable runtime temps.
 */
export function isSaveSafeValue(v: Value): boolean {
  if (v === null) return true;
  if (typeof v === "boolean") return true;
  if (typeof v === "number") return true;
  if (typeof v === "string") return true;
  if (typeof v === "object" && v !== null && "type" in v) {
    const obj = v as { type: string };
    return obj.type === VALUE_TYPE.LIST || obj.type === VALUE_TYPE.MAP;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Type-name helper
// ─────────────────────────────────────────────────────────────────────────────

/** Returns the narrow type tag for any Value. */
export function getValueType(v: unknown): ValueTypeTag {
  if (v === null) return VALUE_TYPE.NULL;
  if (typeof v === "boolean") return VALUE_TYPE.BOOL;
  if (typeof v === "number") {
    if (Number.isInteger(v)) return VALUE_TYPE.INT;
    return VALUE_TYPE.FLOAT;
  }
  if (typeof v === "string") return VALUE_TYPE.STRING;
  const obj = v as { type?: string } | null;
  if (obj?.type === VALUE_TYPE.LIST) return VALUE_TYPE.LIST;
  if (obj?.type === VALUE_TYPE.MAP) return VALUE_TYPE.MAP;
  if (obj?.type === VALUE_TYPE.FUNCTION_REF) return VALUE_TYPE.FUNCTION_REF;
  if (obj?.type === VALUE_TYPE.SCRIPT_REF) return VALUE_TYPE.SCRIPT_REF;
  // Remaining objects are treated as AST (they have id/kind/head/attrs/children/meta)
  if (typeof v === "object" && v !== null && "id" in v && "kind" in v) {
    return VALUE_TYPE.AST;
  }
  // Fallback — should never reach here for well-typed Values
  return VALUE_TYPE.NULL;
}
