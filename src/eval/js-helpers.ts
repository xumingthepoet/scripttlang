import type { QAst } from "../qast/types.js";
import { QAST_KIND } from "../qast/types.js";
import {
  enterFunction,
  getCallableDefiningModule,
  getFunctionLikeCallable,
  getValue,
  setModuleContext,
} from "../env/index.js";
import type { Env } from "../env/types.js";
import type { Value } from "../value/types.js";
import { vNull } from "../value/types.js";
import type { EvalCtx, EvalHandlers, EvalSignal } from "./types.js";
import { isSignal } from "./types.js";

const _jsHelpers: Map<string, (args: Value[], ctx: EvalCtx) => Value> =
  new Map();

let _evalSeqModule: Promise<{
  evalSeq: (
    nodes: readonly QAst[],
    ctx: EvalCtx,
  ) => Promise<{ value: Value | EvalSignal; ctx: EvalCtx }>;
}> | null = null;

async function loadEvalSeq() {
  if (_evalSeqModule === null) {
    _evalSeqModule = import("./evaluator.js").then((mod) => ({
      evalSeq: mod.evalSeq,
    }));
  }
  return _evalSeqModule;
}

export function registerJsHelper(
  name: string,
  fn: (args: Value[], ctx: EvalCtx) => Value,
): void {
  _jsHelpers.set(name, fn);
}

export function hasRegisteredJsHelperCall(code: string): boolean {
  const openParen = code.indexOf("(");
  if (openParen <= 0) return false;
  const fnName = code.slice(0, openParen).trim();
  return _jsHelpers.has(fnName);
}

export async function invokeJsHelper(
  code: string,
  ctx: EvalCtx,
  nodeMeta: QAst["meta"],
  evalCodeWithSpan: (code: string, ctx: EvalCtx, node: QAst) => Promise<Value>,
): Promise<Value> {
  const openParen = code.indexOf("(");
  if (openParen < 0) return vNull();
  const fnName = code.slice(0, openParen);
  const helper = _jsHelpers.get(fnName);
  if (!helper) {
    return vNull();
  }

  let depth = 1;
  let i = openParen + 1;
  while (i < code.length && depth > 0) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")") depth--;
    i++;
  }
  const inner = code.slice(openParen + 1, i - 1).trim();
  if (!inner) return helper([], ctx);

  const args: Value[] = [];
  let depth2 = 0;
  let start = 0;
  for (let j = 0; j <= inner.length; j++) {
    const ch = inner[j];
    if ((ch === "," || j === inner.length) && depth2 === 0) {
      const argCode = inner.slice(start, j).trim();
      start = j + 1;
      if (argCode) {
        const argMatch = argCode.match(/^__arg_(\d+)__$/);
        if (argMatch !== null) {
          const bound = getValue(ctx.env, argCode);
          args.push(bound !== undefined ? bound : vNull());
        } else {
          try {
            const result = await evalCodeWithSpan(argCode, ctx, {
              meta: nodeMeta,
            } as QAst);
            args.push(result);
          } catch {
            args.push(vNull());
          }
        }
      }
    }
    if (ch === "(") depth2++;
    else if (ch === ")") depth2--;
  }

  return helper(args, ctx);
}

export function extractFirstCallableName(code: string): string | undefined {
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < code.length && code[i] !== "`") {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i++;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i++;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let j = i;
      while (j < code.length && /[a-zA-Z0-9_]/.test(code[j]!)) j++;
      const name = code.slice(i, j);
      let k = j;
      while (k < code.length && /\s/.test(code[k]!)) k++;
      if (code[k] === "(") {
        return name;
      }
      if (code[k] === ".") {
        let dotK = k + 1;
        while (dotK < code.length && /[a-zA-Z0-9_]/.test(code[dotK]!)) dotK++;
        i = dotK;
        continue;
      }
      i = j;
      continue;
    }
    i++;
  }
  return undefined;
}

export function makeCallableAwareHandlers(
  ctx: EvalCtx,
  baseEvalCode: (code: string, env: Env) => Value,
  extraHandlers: Partial<Omit<EvalHandlers, "evalCode">> = {},
): EvalHandlers {
  const lookupCallable = extraHandlers.lookupCallable ?? (() => undefined);
  const resolveModule = extraHandlers.resolveModule ?? (() => undefined);

  const evalCodeFn = async (code: string, env: Env): Promise<Value> => {
    const callableName = extractFirstCallableName(code);
    if (callableName !== undefined) {
      const entry = getFunctionLikeCallable(
        env,
        callableName,
        ctx._definingModuleRef?.absoluteName,
      );
      if (entry !== undefined) {
        const callableNode = entry.node;
        const definingModuleRef = getCallableDefiningModule(env, entry);
        const bodyChildren =
          callableNode.children.length > 0 &&
          callableNode.children[0]!.kind === QAST_KIND.CODE
            ? [callableNode.children[0]!]
            : [];
        const callEnv = enterFunction(
          setModuleContext(env, definingModuleRef),
          callableName,
        );
        const callableAware: EvalHandlers = Object.freeze({
          evalCode: evalCodeFn,
          lookupCallable,
          resolveModule,
          ...(extraHandlers.emitText !== undefined
            ? { emitText: extraHandlers.emitText }
            : {}),
          ...(extraHandlers.emitInput !== undefined
            ? { emitInput: extraHandlers.emitInput }
            : {}),
          ...(extraHandlers.emitRuntimeEvent !== undefined
            ? { emitRuntimeEvent: extraHandlers.emitRuntimeEvent }
            : {}),
          ...(extraHandlers.traceRuntime !== undefined
            ? { traceRuntime: extraHandlers.traceRuntime }
            : {}),
          ...(extraHandlers.emitAutosave !== undefined
            ? { emitAutosave: extraHandlers.emitAutosave }
            : {}),
          ...(extraHandlers.captureRngState !== undefined
            ? { captureRngState: extraHandlers.captureRngState }
            : {}),
          ...(extraHandlers.astOp !== undefined
            ? { astOp: extraHandlers.astOp }
            : {}),
        });
        const callCtx: EvalCtx = {
          ...ctx,
          env: callEnv,
          handlers: callableAware,
          _definingModuleRef: undefined,
        };
        const { evalSeq } = await loadEvalSeq();
        const { value: callResult } = await evalSeq(bodyChildren, callCtx);
        if (isSignal(callResult)) {
          if (callResult.type === "return") return callResult.value;
          return vNull();
        }
        return callResult;
      }
    }

    return baseEvalCode(code, env);
  };

  return Object.freeze({
    evalCode: evalCodeFn,
    lookupCallable,
    resolveModule,
    ...(extraHandlers.emitText !== undefined
      ? { emitText: extraHandlers.emitText }
      : {}),
    ...(extraHandlers.emitInput !== undefined
      ? { emitInput: extraHandlers.emitInput }
      : {}),
    ...(extraHandlers.emitRuntimeEvent !== undefined
      ? { emitRuntimeEvent: extraHandlers.emitRuntimeEvent }
      : {}),
    ...(extraHandlers.traceRuntime !== undefined
      ? { traceRuntime: extraHandlers.traceRuntime }
      : {}),
    ...(extraHandlers.emitAutosave !== undefined
      ? { emitAutosave: extraHandlers.emitAutosave }
      : {}),
    ...(extraHandlers.captureRngState !== undefined
      ? { captureRngState: extraHandlers.captureRngState }
      : {}),
    ...(extraHandlers.astOp !== undefined
      ? { astOp: extraHandlers.astOp }
      : {}),
  });
}
