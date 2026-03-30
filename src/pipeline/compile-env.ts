import { STDLIB_SOURCE } from "../stdlib/index.js";
import { parseXml } from "../parser/index.js";
import { lowerFile } from "../qast/lower.js";
import {
  emptyEnv,
  getModuleEntry,
  getValue,
  setCallerContext,
  setModuleContext,
  type Env,
} from "../env/index.js";
import {
  evaluate,
  makeCallableAwareHandlers,
  makeCompileCtx,
  makeMacroCtx,
} from "../eval/index.js";
import type { EvalCtx } from "../eval/types.js";
import type { QAst } from "../qast/types.js";
import type { Value } from "../value/types.js";
import { vNull } from "../value/types.js";
import { createAstApi } from "../ast/index.js";
import {
  handlePipelineAstOp,
  jsToValue,
  moduleReflectionQuery,
  normalizePipelineCodeSurface,
  resolveCallableReference,
  resolveModuleName,
  valueToJs,
} from "./ast-op.js";

interface BuiltinModuleSource {
  readonly source: string;
  readonly sourceFile: string;
}

const BUILTIN_MODULE_SOURCES: ReadonlyMap<string, BuiltinModuleSource> =
  Object.freeze(
    new Map([
      [
        "stdlib",
        Object.freeze({
          source: STDLIB_SOURCE,
          sourceFile: "/stdlib/stdlib.xml",
        }),
      ],
    ]),
  );

export function hasBuiltinModuleSource(moduleName: string): boolean {
  return BUILTIN_MODULE_SOURCES.has(moduleName);
}

function makePipelineJsScope(env: Env) {
  const locals = new Map<string, unknown>();
  const astOp = (op: string, ...args: unknown[]) =>
    valueToJs(handlePipelineAstOp(op, args, env));
  const moduleReflect = (query: string, ...args: unknown[]) =>
    moduleReflectionQuery(env, query, args);
  const Ast = createAstApi(astOp);

  return new Proxy(Object.create(null) as Record<string, unknown>, {
    has(_target, prop) {
      if (typeof prop !== "string") return false;
      if (locals.has(prop)) return true;
      if (
        prop === "__ast_op__" ||
        prop === "__module_reflect__" ||
        prop === "Ast" ||
        prop === "undefined"
      ) {
        return true;
      }
      if (getValue(env, prop) !== undefined) return true;
      return prop in globalThis;
    },
    get(_target, prop) {
      if (prop === Symbol.unscopables) return undefined;
      if (typeof prop !== "string") return undefined;
      if (locals.has(prop)) return locals.get(prop);
      if (prop === "__ast_op__") return astOp;
      if (prop === "__module_reflect__") return moduleReflect;
      if (prop === "Ast") return Ast;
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

const PIPELINE_JS_EVAL = new Function(
  "__scope",
  "__code",
  "const source = __code; with (__scope) { return eval(source); }",
) as (scope: object, code: string) => unknown;

export function evalPipelineCode(code: string, env: Env): Value {
  const normalized = normalizePipelineCodeSurface(code).trim();
  if (normalized.length === 0) return vNull();
  const scope = makePipelineJsScope(env);
  const result = PIPELINE_JS_EVAL(scope, normalized);
  return jsToValue(result);
}

export function makePipelineCtx(env: Env, phase: "compile" | "macro"): EvalCtx {
  const extraHandlers = Object.freeze({
    lookupCallable: (name: string, currentEnv: Env) =>
      resolveCallableReference(currentEnv, name),
    resolveModule: (name: string, currentEnv: Env) =>
      resolveModuleName(currentEnv, name),
    astOp: (op: string, args: unknown[], currentEnv: Env) =>
      handlePipelineAstOp(op, args, currentEnv),
  });
  const seedHandlers = Object.freeze({
    evalCode: evalPipelineCode,
    ...extraHandlers,
  });
  const seedCtx =
    phase === "macro"
      ? makeMacroCtx(env, seedHandlers)
      : makeCompileCtx(env, seedHandlers);
  const handlers = makeCallableAwareHandlers(
    seedCtx,
    evalPipelineCode,
    extraHandlers,
  );
  return {
    ...seedCtx,
    handlers,
  };
}

export async function ensureBuiltinModuleLoaded(
  env: Env,
  moduleName: string,
): Promise<Env> {
  const builtinModule = BUILTIN_MODULE_SOURCES.get(moduleName);
  if (
    builtinModule === undefined ||
    getModuleEntry(env, moduleName) !== undefined
  ) {
    return env;
  }
  const builtinCst = parseXml(builtinModule.source);
  const builtinQast = lowerFile(builtinCst, builtinModule.sourceFile);
  const builtinBaseEnv = setCallerContext(setModuleContext(env, null), null);
  const ctx = makePipelineCtx(builtinBaseEnv, "compile");
  const { ctx: finalCtx } = await evaluate(builtinQast, ctx);
  return {
    ...finalCtx.env,
    currentModule: env.currentModule,
    caller: env.caller,
  };
}

export function makeExpandCtx(compileEnv: Env): EvalCtx {
  return makePipelineCtx(compileEnv, "compile");
}

export async function runCompileEvaluation(parsedAst: QAst): Promise<Env> {
  const env = emptyEnv();
  const ctx = makePipelineCtx(env, "compile");
  const { ctx: finalCtx } = await evaluate(parsedAst, ctx);
  return finalCtx.env;
}
