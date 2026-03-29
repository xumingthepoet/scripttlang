/**
 * Stable JSON serializer for QAST nodes and Value types.
 *
 * This module provides `serializeQast()` and `serializeValue()`, which convert
 * the internal QAST/Value representations (which use Map, frozen objects, and
 * TypeScript-specific tagged unions) into plain JSON-serializable objects.
 *
 * The serializer is:
 *   - **Stable**: Map keys are sorted alphabetically so output is deterministic
 *                 regardless of insertion order.
 *   - **Explicit**: Every serialized node carries its `kind` discriminator so
 *                   JSON consumers don't need type-guessing heuristics.
 *   - **Recursive**: Handles nested QAST nodes in attrs/children and nested
 *                    Values in attr arrays.
 *   - **JSON-safe**: The output contains only plain objects, arrays, and
 *                    JSON-primitives — `JSON.stringify()` can be called directly
 *                    on the result.
 *
 * Use cases:
 *   - Golden tests: stable snapshots that are easy to diff
 *   - Macro inspection: view expanded AST structures in the REPL
 *   - REPL views: `serializeQast` powers the `:qast` REPL command
 *   - Debug logging: capture the AST state at any pipeline stage
 */

import type { QAst } from "./types.js";
import { isFRef, isScriptRef } from "./types.js";
import type { AttrValue } from "./types.js";
import type { Value } from "../value/types.js";
import {
  isList,
  isMap,
  isFunctionRef,
  isScriptRef as isScriptRefValue,
} from "../value/types.js";
import type { SourceSpan } from "../utils/span.js";

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Convert a QAST node (or array of nodes) to a plain JSON-serializable object.
 *
 * - `Map` attrs are converted to plain objects with sorted keys for stability.
 * - Children arrays are recursively serialized.
 * - Nested `QAst` nodes appearing inside attr arrays are serialized recursively.
 * - Span objects (`{ line, col, offset, endLine, endCol, endOffset }`) are
 *   preserved as-is.
 * - Origin metadata (`source` | `macro` | `compiler`) is preserved as a string tag.
 *
 * @param node  A QAST node or array of nodes to serialize.
 * @returns A plain JSON-compatible object (or array of them).
 */
export function serializeQast(
  node: QAst | readonly QAst[],
): JsonNode | readonly JsonNode[] {
  if (Array.isArray(node)) {
    return node.map((n) => serializeQastSingle(n));
  }
  return serializeQastSingle(node as QAst);
}

/** Pretty-print a QAST node (or node array) as stable JSON for diffs/debugging. */
export function printSerializedQast(node: QAst | readonly QAst[]): string {
  return `${JSON.stringify(serializeQast(node), null, 2)}\n`;
}

/**
 * Convert a Value to a plain JSON-serializable object.
 *
 * Scalar values (null, bool, number, string) are returned as-is.
 * Container values (List, Map) are returned with an explicit `__type` tag.
 * FunctionRef / ScriptRef are returned with their `__type`, `module`, and `name`.
 * Ast values (a QAST node as a Value) are recursively serialized via `serializeQast`.
 *
 * @param value A canonical Value.
 * @returns A plain JSON-compatible object.
 */
/** Serialize a single QAST node (not an array). */
function serializeQastSingle(node: QAst): JsonNode {
  // Handle reference nodes specially — they have a 'name' attr but no children.
  if (isFRef(node) || isScriptRef(node)) {
    return {
      id: node.id,
      kind: node.kind,
      attrs: serializeAttrs(node.attrs),
      children: [],
      meta: serializeMeta(node.meta),
    };
  }

  return {
    id: node.id,
    kind: node.kind,
    attrs: serializeAttrs(node.attrs),
    children: node.children.map((c) => serializeQastSingle(c)),
    meta: serializeMeta(node.meta),
  };
}

/**
 * Convert a QAST attrs Map to a plain sorted object.
 * Keys are sorted alphabetically for stable output.
 */
function serializeAttrs(
  attrs: ReadonlyMap<string | symbol, AttrValue>,
): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = {};
  // Sort keys for deterministic output regardless of Map insertion order.
  const sortedKeys = [...attrs.keys()].sort((a, b) =>
    String(a).localeCompare(String(b)),
  );
  for (const key of sortedKeys) {
    result[String(key)] = serializeAttrValue(attrs.get(key)!);
  }
  return result;
}

/** Serialize a single AttrValue (primitive | QAst | array of AttrValue). */
function serializeAttrValue(value: AttrValue): JsonValue {
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((item) => serializeAttrValue(item));
  }
  if (
    typeof value === "object" &&
    value !== null &&
    !("kind" in value) &&
    !Array.isArray(value)
  ) {
    const orderedKeys = Object.keys(value).sort((left, right) =>
      left.localeCompare(right),
    );
    const out: Record<string, JsonValue> = {};
    for (const key of orderedKeys) {
      out[key] = serializeAttrValue(
        (value as Record<string, AttrValue | Record<string, AttrValue>>)[
          key
        ] as AttrValue,
      );
    }
    return out;
  }
  // QAst node (recursive)
  return serializeQastSingle(value as QAst) as unknown as JsonValue;
}

/** Serialize QMeta to a plain object preserving span and origin. */
function serializeMeta(meta: {
  span: SourceSpan;
  sourceFile?: string;
  origin?: { readonly _tag: string };
}): JsonMeta {
  const { span, sourceFile, origin } = meta;
  const result: JsonMeta = {
    span: {
      offset: span.offsets.start,
      endOffset: span.offsets.end,
      line: span.start.line,
      col: span.start.col,
      endLine: span.end.line,
      endCol: span.end.col,
    },
  };
  if (sourceFile !== undefined) Object.assign(result, { sourceFile });
  if (origin !== undefined) Object.assign(result, { origin: origin._tag });
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Value serialization
// ─────────────────────────────────────────────────────────────────────────────

/** Serialize a canonical Value to a JSON-compatible plain object. */
function serializeValueInner(value: Value): JsonValue {
  // Scalar values pass through as-is.
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value;
  if (typeof value === "string") return value;

  // Check for QAst by structural property BEFORE the tagged-type checks.
  // VAst = QAst (type alias); vAst(node) returns the node directly.
  // The `isAst` type guard in value/types.ts checks `v.ast?.kind` which throws
  // on a raw QAst (no `ast` property), so we use a structural check instead.
  if (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    typeof (value as QAst).kind === "string"
  ) {
    return { __type: "Ast", ast: serializeQastSingle(value as QAst) };
  }

  // Container types get an explicit __type tag.
  if (isList(value)) {
    return {
      __type: "list",
      elements: (value.elements as readonly Value[]).map(serializeValueInner),
    };
  }
  if (isMap(value)) {
    return {
      __type: "map",
      entries: (value.keys as readonly Value[]).map((k, i) => ({
        key: serializeValueInner(k),
        value: serializeValueInner((value.values as readonly Value[])[i]!),
      })),
    };
  }
  if (isFunctionRef(value)) {
    return { __type: "FunctionRef", module: value.module, name: value.name };
  }
  if (isScriptRefValue(value)) {
    return { __type: "ScriptRef", module: value.module, name: value.name };
  }

  // Fallback for any unknown Value variant.
  return { __type: "unknown", value: String(value) };
}

/** Public export — serialize a Value. */
export function serializeValue(value: Value): JsonValue {
  return serializeValueInner(value);
}

// ─────────────────────────────────────────────────────────────────────────────
// JSON type descriptions (for documentation and TypeScript inference)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A JSON-compatible object produced by `serializeQast()`.
 *
 * Every serialized node carries:
 *   - `id`       — integer node ID
 *   - `kind`     — string node kind (e.g. "module", "if", "text")
 *   - `attrs`    — plain object with sorted string keys
 *   - `children` — array of child JsonNode objects
 *   - `meta`     — source location and origin metadata
 */
export interface JsonNode {
  readonly id: number;
  readonly kind: string;
  readonly attrs: Record<string, JsonValue>;
  readonly children: readonly JsonNode[];
  readonly meta: JsonMeta;
}

/** Source location and origin metadata. */
export interface JsonMeta {
  readonly span: {
    readonly offset: number;
    readonly endOffset: number;
    readonly line: number;
    readonly col: number;
    readonly endLine: number;
    readonly endCol: number;
  };
  readonly sourceFile?: string;
  /** "source" | "macro" | "compiler" */
  readonly origin?: string;
}

/**
 * A JSON-compatible value produced by `serializeValue()`.
 * Covers all Value variants plus any AttrValue primitive.
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { readonly __type: "list"; readonly elements: JsonValue[] }
  | {
      readonly __type: "map";
      readonly entries: readonly {
        readonly key: JsonValue;
        readonly value: JsonValue;
      }[];
    }
  | {
      readonly __type: "FunctionRef";
      readonly module: string;
      readonly name: string;
    }
  | {
      readonly __type: "ScriptRef";
      readonly module: string;
      readonly name: string;
    }
  | { readonly __type: "Ast"; readonly ast: JsonNode }
  | { readonly __type: "unknown"; readonly value: string };
