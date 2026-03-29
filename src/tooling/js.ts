import { getValue, type Env } from "../env/index.js";
import {
  makeCallableAwareHandlers,
  makeCompileCtx,
  makeMacroCtx,
  makeRuntimeCtx,
} from "../eval/index.js";
import type { EvalHandlers } from "../eval/types.js";
import type { Value } from "../value/types.js";
import {
  isAst as isAstValue,
  isFunctionRef as isFunctionRefValue,
  isList as isListValue,
  isMap as isMapValue,
  isScriptRef as isScriptRefValue,
  vList,
  vMap,
  vNull,
} from "../value/types.js";

function valueToJs(value: Value): unknown {
  if (value === null) return null;
  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (isListValue(value)) {
    return value.elements.map((item) => valueToJs(item));
  }
  if (isMapValue(value)) {
    return new Map(
      value.keys.map((key, index) => [
        valueToJs(key),
        valueToJs(value.values[index]!),
      ]),
    );
  }
  return value;
}

function jsToValue(value: unknown): Value {
  if (value === undefined || value === null) return vNull();
  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return vList(value.map((item) => jsToValue(item)));
  }
  if (value instanceof Map) {
    return vMap(
      [...value.entries()].map(([key, entryValue]) => [
        jsToValue(key),
        jsToValue(entryValue),
      ]),
    );
  }
  if (
    isFunctionRefValue(value) ||
    isScriptRefValue(value) ||
    isAstValue(value)
  ) {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    return vMap(
      Object.entries(value).map(([key, entryValue]) => [
        key,
        jsToValue(entryValue),
      ]),
    );
  }
  return vNull();
}

function normalizeToolingCodeSurface(code: string): string {
  return code
    .replace(/\bLTE\b/g, "<=")
    .replace(/\bLT\b/g, "<")
    .replace(/\bAND\b/g, "&&");
}

function makeToolingJsScope(env: Env) {
  const locals = new Map<string, unknown>();

  return new Proxy(Object.create(null) as Record<string, unknown>, {
    has(_target, prop) {
      if (typeof prop !== "string") return false;
      if (locals.has(prop)) return true;
      if (prop === "undefined") return true;
      if (getValue(env, prop) !== undefined) return true;
      return prop in globalThis;
    },
    get(_target, prop) {
      if (prop === Symbol.unscopables) return undefined;
      if (typeof prop !== "string") return undefined;
      if (locals.has(prop)) return locals.get(prop);
      if (prop === "undefined") return undefined;
      const bound = getValue(env, prop);
      if (bound !== undefined) return valueToJs(bound);
      return (globalThis as Record<string, unknown>)[prop];
    },
    set(_target, prop, value) {
      if (typeof prop === "string") {
        locals.set(prop, value);
        return true;
      }
      return false;
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== "string") return undefined;
      return {
        configurable: true,
        enumerable: true,
        writable: true,
        value: locals.get(prop),
      };
    },
  });
}

const TOOLING_JS_EVAL = new Function(
  "__scope",
  "__code",
  "const source = __code; with (__scope) { return eval(source); }",
) as (scope: object, code: string) => unknown;

export function evalToolingJsCode(code: string, env: Env): Value {
  const normalized = normalizeToolingCodeSurface(code).trim();
  if (normalized.length === 0) return vNull();
  const scope = makeToolingJsScope(env);
  return jsToValue(TOOLING_JS_EVAL(scope, normalized));
}

export function makeToolingJsHandlers(
  env: Env,
  phase: "compile" | "macro" | "runtime",
  extraHandlers: Partial<Omit<EvalHandlers, "evalCode">> = {},
): EvalHandlers {
  const seedHandlers = Object.freeze({
    evalCode: evalToolingJsCode,
    lookupCallable: () => undefined,
    resolveModule: () => undefined,
  });
  const seedCtx =
    phase === "compile"
      ? makeCompileCtx(env, seedHandlers)
      : phase === "macro"
        ? makeMacroCtx(env, seedHandlers)
        : makeRuntimeCtx(env, seedHandlers);
  return makeCallableAwareHandlers(seedCtx, evalToolingJsCode, extraHandlers);
}
