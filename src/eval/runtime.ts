import type { QAst } from "../qast/types.js";
import { isCompileBlock } from "../qast/types.js";
import type { Env } from "../env/types.js";
import {
  FRAME_TYPE,
  PHASE,
  currentFrame,
  enterScript,
  getScriptDefinition,
  moduleRefName,
  popFrame,
  setModuleContext,
  setTemp,
} from "../env/index.js";
import { serializeSaveState } from "../ir/save.js";
import type { Value } from "../value/types.js";
import { vNull, vString } from "../value/types.js";
import type {
  EvalCtx,
  EvalHandlers,
  EvalSignal,
  RuntimeTraceEvent,
} from "./types.js";
import { isSignal, RUNTIME_CAPABILITIES } from "./types.js";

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

export interface CallStackEntry {
  readonly type: string;
  readonly name: string | undefined;
}

export interface ScriptStackEntry {
  readonly scriptId: string;
  readonly pc: number;
}

export class EvalCodeError extends Error {
  readonly _tag = "EvalCodeError";
  constructor(
    message: string,
    readonly span: {
      readonly line: number;
      readonly col: number;
      readonly offset: number;
    },
    readonly sourceFile?: string,
    readonly scriptId?: string,
    readonly callStack: readonly CallStackEntry[] = [],
    readonly scriptStack: readonly ScriptStackEntry[] = [],
  ) {
    super(message);
    this.name = "EvalCodeError";
  }
}

export function buildCallStack(env: Env): readonly CallStackEntry[] {
  const entries: CallStackEntry[] = [];
  for (const frame of env.frames) {
    if (frame.name !== undefined) {
      entries.push({ type: frame.frameType, name: frame.name });
    }
  }
  return entries;
}

export function buildScriptStack(ctx: EvalCtx): readonly ScriptStackEntry[] {
  return Object.freeze(
    (ctx._runtimeFrames ?? []).map((frame) =>
      Object.freeze({
        scriptId: frame.scriptId,
        pc: frame.pc,
      }),
    ),
  );
}

export function currentScriptId(env: Env): string | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.frameType === "script" && frame.name !== undefined) {
      return frame.name;
    }
  }
  return undefined;
}

function runtimeFailureLocation(ctx: EvalCtx): {
  span: {
    line: number;
    col: number;
    offset: number;
  };
  sourceFile?: string;
  scriptId?: string;
} {
  const active = ctx._runtimeFrames?.at(-1);
  if (active === undefined) {
    return {
      span: { line: 1, col: 1, offset: 0 },
      scriptId: currentScriptId(ctx.env),
    };
  }

  const scriptDef = getScriptDefinition(ctx.env, active.scriptId);
  if (!scriptDef) {
    return {
      span: { line: 1, col: 1, offset: 0 },
      scriptId: active.scriptId,
    };
  }

  const activeNode =
    runtimeScriptBodyNodes(scriptDef.node)[active.pc] ?? scriptDef.node;
  const offset =
    (activeNode.meta.span as { offsets?: { start: number } }).offsets?.start ??
    0;
  return {
    span: {
      line: activeNode.meta.span.start.line,
      col: activeNode.meta.span.start.col,
      offset,
    },
    sourceFile: activeNode.meta.sourceFile,
    scriptId: active.scriptId,
  };
}

function wrapRuntimeError(err: unknown, ctx: EvalCtx): EvalCodeError {
  const scriptStack = buildScriptStack(ctx);
  if (err instanceof EvalCodeError) {
    if (err.scriptStack.length > 0 || scriptStack.length === 0) {
      return err;
    }
    return new EvalCodeError(
      err.message,
      err.span,
      err.sourceFile,
      err.scriptId ?? currentScriptId(ctx.env),
      err.callStack.length > 0 ? err.callStack : buildCallStack(ctx.env),
      scriptStack,
    );
  }

  const { span, sourceFile, scriptId } = runtimeFailureLocation(ctx);
  return new EvalCodeError(
    err instanceof Error ? err.message : String(err),
    span,
    sourceFile,
    scriptId,
    buildCallStack(ctx.env),
    scriptStack,
  );
}

export function advanceRuntimePc(ctx: EvalCtx, nextPc: number): EvalCtx {
  if (ctx.phase !== PHASE.RUNTIME || ctx._runtimeFrames === undefined) {
    return ctx;
  }
  if (ctx._runtimeFrames.length === 0) {
    return ctx;
  }
  const frames = [...ctx._runtimeFrames];
  const top = frames[frames.length - 1]!;
  frames[frames.length - 1] = Object.freeze({
    ...top,
    pc: nextPc,
  });
  return {
    ...ctx,
    _runtimeFrames: Object.freeze(frames),
  };
}

export function pushRuntimeFrame(ctx: EvalCtx, scriptId: string): EvalCtx {
  const existing = ctx._runtimeFrames ?? [];
  const nextFrames = [...existing, Object.freeze({ scriptId, pc: 0 })];
  return {
    ...ctx,
    _runtimeFrames: Object.freeze(nextFrames),
  };
}

function popRuntimeFrame(ctx: EvalCtx): EvalCtx {
  if (ctx._runtimeFrames === undefined || ctx._runtimeFrames.length === 0) {
    return ctx;
  }
  return {
    ...ctx,
    _runtimeFrames: Object.freeze(ctx._runtimeFrames.slice(0, -1)),
  };
}

function collectCurrentGlobals(env: Env): ReadonlyMap<string, Value> {
  if (env.currentModule !== null) {
    for (let i = env.frames.length - 1; i >= 0; i--) {
      const frame = env.frames[i]!;
      if (
        frame.frameType === FRAME_TYPE.MODULE &&
        frame.name !== undefined &&
        frame.name === env.currentModule.name
      ) {
        const entry = frame.modules.get(frame.name);
        if (
          entry !== undefined &&
          "absoluteName" in entry &&
          entry.absoluteName === env.currentModule.absoluteName
        ) {
          return frame.vars;
        }
      }
    }
  }
  return env.frames[0]!.vars;
}

function collectActiveScriptTemps(
  env: Env,
): readonly ReadonlyMap<string, Value>[] {
  return Object.freeze(
    env.frames
      .filter(
        (frame) =>
          frame.frameType === FRAME_TYPE.SCRIPT && frame.name !== undefined,
      )
      .map((frame) => frame.temps),
  );
}

export function buildAutosaveSnapshot(ctx: EvalCtx) {
  if (ctx._runtimeFrames === undefined || ctx._runtimeFrames.length === 0) {
    return undefined;
  }
  const activeTemps = collectActiveScriptTemps(ctx.env);
  const currentIndex = ctx._runtimeFrames.length - 1;
  const currentFrame = ctx._runtimeFrames[currentIndex]!;
  return serializeSaveState({
    scriptId: currentFrame.scriptId,
    pc: currentFrame.pc,
    stack: Object.freeze(
      ctx._runtimeFrames.slice(0, -1).map((frame, index) =>
        Object.freeze({
          scriptId: frame.scriptId,
          pc: frame.pc,
          temps: activeTemps[index] ?? Object.freeze(new Map<string, Value>()),
        }),
      ),
    ),
    globals: collectCurrentGlobals(ctx.env),
    temps: activeTemps[currentIndex] ?? Object.freeze(new Map<string, Value>()),
    rngState: ctx.handlers.captureRngState?.(ctx.env) ?? null,
  });
}

export function runtimeScriptBodyNodes(scriptNode: QAst): readonly QAst[] {
  if (
    scriptNode.children.length === 1 &&
    isCompileBlock(scriptNode.children[0]!)
  ) {
    return scriptNode.children[0]!.children;
  }
  return scriptNode.children;
}

export async function emitRuntimeEvent(
  ctx: EvalCtx,
  event:
    | { readonly type: "text"; readonly text: string; readonly tag?: string }
    | { readonly type: "input"; readonly prompt: string }
    | { readonly type: "end" },
): Promise<void | string> {
  const result = ctx.handlers.emitRuntimeEvent?.(event, ctx.env);
  return result instanceof Promise ? await result : result;
}

export async function emitRuntimeTrace(
  ctx: EvalCtx,
  event: RuntimeTraceEvent,
): Promise<void> {
  const result = ctx.handlers.traceRuntime?.(event, ctx.env);
  if (result instanceof Promise) {
    await result;
  }
}

export async function applyInputTransform(
  rawInput: string,
  transform: string | null,
  ctx: EvalCtx,
): Promise<Value> {
  if (transform === null) {
    return vString(rawInput);
  }
  const inputEnv = setTemp(ctx.env, "input", vString(rawInput));
  const transformed = ctx.handlers.evalCode(transform, inputEnv);
  return transformed instanceof Promise ? await transformed : transformed;
}

export function withPendingInput(
  ctx: EvalCtx,
  prompt: string,
  bind: string,
  transform: string | null,
): EvalCtx {
  return {
    ...ctx,
    _pendingInput: Object.freeze({
      prompt,
      bind,
      transform,
    }),
  };
}

function clearPendingInput(ctx: EvalCtx): EvalCtx {
  if (ctx._pendingInput === undefined) return ctx;
  return {
    ...ctx,
    _pendingInput: undefined,
  };
}

export function exitCurrentRuntimeScript(ctx: EvalCtx): EvalCtx {
  let env = ctx.env;
  while (env.frames.length > 1) {
    const top = currentFrame(env);
    env = popFrame(env);
    if (top.frameType === FRAME_TYPE.SCRIPT) {
      break;
    }
  }
  const withoutFrame = popRuntimeFrame({
    ...ctx,
    env,
  });
  const nextScriptId = withoutFrame._runtimeFrames?.at(-1)?.scriptId;
  const nextScriptDef =
    nextScriptId !== undefined
      ? getScriptDefinition(withoutFrame.env, nextScriptId)
      : undefined;
  return {
    ...withoutFrame,
    env: setModuleContext(withoutFrame.env, nextScriptDef?.moduleRef ?? null),
  };
}

export function drainRuntimeScripts(ctx: EvalCtx): EvalCtx {
  let next = ctx;
  while ((next._runtimeFrames?.length ?? 0) > 0) {
    next = exitCurrentRuntimeScript(next);
  }
  return next;
}

export async function continueRuntime(ctx: EvalCtx): Promise<{
  value: Value | EvalSignal;
  ctx: EvalCtx;
}> {
  let nextCtx = clearPendingInput(ctx);
  while ((nextCtx._runtimeFrames?.length ?? 0) > 0) {
    const active = nextCtx._runtimeFrames!.at(-1)!;
    const scriptDef = getScriptDefinition(nextCtx.env, active.scriptId);
    if (!scriptDef) {
      throw wrapRuntimeError(
        new Error(
          `[runtime] cannot resume script "${active.scriptId}"; no script with this name is registered`,
        ),
        nextCtx,
      );
    }
    const runCtx: EvalCtx = {
      ...nextCtx,
      env: setModuleContext(nextCtx.env, scriptDef.moduleRef),
    };
    let failureCtx = runCtx;
    try {
      const { evalSeq } = await loadEvalSeq();
      const result = await evalSeq(
        runtimeScriptBodyNodes(scriptDef.node).slice(active.pc),
        runCtx,
      );
      nextCtx = result.ctx;
      failureCtx = nextCtx;
      if (isSignal(result.value)) {
        if (result.value.type === "input_waiting") {
          await emitRuntimeTrace(nextCtx, {
            type: "input_waiting",
            scriptId: active.scriptId,
            pc: nextCtx._runtimeFrames?.at(-1)?.pc ?? active.pc,
            prompt: result.value.prompt,
          });
          return { value: result.value, ctx: nextCtx };
        }
        if (result.value.type === "end") {
          await emitRuntimeTrace(nextCtx, {
            type: "script_exit",
            scriptId: active.scriptId,
            depth: nextCtx._runtimeFrames?.length ?? 1,
            outcome: "end",
          });
          await emitRuntimeEvent(nextCtx, { type: "end" });
        } else if (result.value.type === "return") {
          await emitRuntimeTrace(nextCtx, {
            type: "script_exit",
            scriptId: active.scriptId,
            depth: nextCtx._runtimeFrames?.length ?? 1,
            outcome: "return",
          });
        }
        return {
          value: result.value,
          ctx: drainRuntimeScripts(nextCtx),
        };
      }
      await emitRuntimeTrace(nextCtx, {
        type: "script_exit",
        scriptId: active.scriptId,
        depth: nextCtx._runtimeFrames?.length ?? 1,
        outcome: "value",
      });
      nextCtx = exitCurrentRuntimeScript(nextCtx);
      if ((nextCtx._runtimeFrames?.length ?? 0) === 0) {
        return { value: result.value, ctx: nextCtx };
      }
    } catch (err) {
      throw wrapRuntimeError(err, failureCtx);
    }
  }
  return { value: vNull(), ctx: nextCtx };
}

function lookupContextDetail(env: Env, namespace: "script"): string {
  const moduleName = moduleRefName(env.currentModule);
  return moduleName === undefined
    ? `looked in the current ${namespace} scope`
    : `looked in the current ${namespace} scope of module "${moduleName}"`;
}

export function unresolvedScriptLookupMessage(
  scriptName: string,
  action: "call" | "goto" | "execute",
  env: Env,
): string {
  if (action === "execute") {
    return `unresolved script "${scriptName}" for runtime execution; looked in the registered script scope`;
  }
  return `unresolved script "${scriptName}" for <${action}>; ${lookupContextDetail(env, "script")}`;
}

export function makeRuntimeCtx(env: Env, handlers: EvalHandlers): EvalCtx {
  return {
    phase: PHASE.RUNTIME,
    capabilities: RUNTIME_CAPABILITIES,
    handlers,
    env,
  };
}

export async function executeScript(
  env: Env,
  scriptName: string,
  handlers: EvalHandlers,
): Promise<{ value: Value | EvalSignal; ctx: EvalCtx }> {
  const scriptDef = getScriptDefinition(env, scriptName);
  if (!scriptDef) {
    throw new EvalCodeError(
      unresolvedScriptLookupMessage(scriptName, "execute", env),
      { line: 1, col: 1, offset: 0 },
      undefined,
      undefined,
      buildCallStack(env),
      Object.freeze([]),
    );
  }
  const runtimeEnv = enterScript(
    setModuleContext(env, scriptDef.moduleRef),
    scriptName,
  );
  const runtimeCtx: EvalCtx = {
    phase: PHASE.RUNTIME,
    capabilities: RUNTIME_CAPABILITIES,
    handlers,
    env: runtimeEnv,
    _runtimeFrames: Object.freeze([{ scriptId: scriptName, pc: 0 }]),
  };

  try {
    await emitRuntimeTrace(runtimeCtx, {
      type: "script_enter",
      scriptId: scriptName,
      depth: runtimeCtx._runtimeFrames?.length ?? 0,
    });
    return await continueRuntime(runtimeCtx);
  } catch (err) {
    throw wrapRuntimeError(err, runtimeCtx);
  }
}

export async function resumeRuntimeInput(
  ctx: EvalCtx,
  hostText: string,
): Promise<{ value: Value | EvalSignal; ctx: EvalCtx }> {
  if (ctx.phase !== PHASE.RUNTIME) {
    throw new Error("[runtime] cannot resume input outside runtime phase");
  }
  if (ctx._pendingInput === undefined) {
    throw new Error("[runtime] cannot resume input; no pending input context");
  }
  if (ctx._runtimeFrames === undefined || ctx._runtimeFrames.length === 0) {
    throw new Error("[runtime] cannot resume input; no active runtime frame");
  }
  try {
    const inputValue = await applyInputTransform(
      hostText,
      ctx._pendingInput.transform,
      ctx,
    );
    let nextCtx = clearPendingInput(ctx);
    if (ctx._pendingInput.bind.length > 0) {
      nextCtx = {
        ...nextCtx,
        env: setTemp(nextCtx.env, ctx._pendingInput.bind, inputValue),
      };
    }
    const currentPc = nextCtx._runtimeFrames.at(-1)!.pc;
    nextCtx = advanceRuntimePc(nextCtx, currentPc + 1);
    return await continueRuntime(nextCtx);
  } catch (err) {
    throw wrapRuntimeError(err, ctx);
  }
}
